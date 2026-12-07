import type {
  AgentDagGateRecord,
  AgentDagRecord,
  TaskAttentionCategory,
  TaskAttentionProjection,
  TaskCheckpointRecord,
} from "./types.js";

const ARTIFACT_WORKER_UNAVAILABLE_CODES = new Set([
  "artifact_worker_image_unavailable",
  "artifact_worker_docker_unavailable",
  "artifact_worker_registry_unavailable",
]);

function isArtifactWorkerCode(value: unknown): value is string {
  return typeof value === "string" && ARTIFACT_WORKER_UNAVAILABLE_CODES.has(value);
}

/** Extracts an active Artifact Worker runtime blocker code from a DAG's blocking state or blocked nodes. */
export function artifactWorkerErrorCodeForDag(dag: Pick<AgentDagRecord, "blocking_reason" | "nodes"> | null | undefined): string | null {
  if (!dag) return null;
  if (isArtifactWorkerCode(dag.blocking_reason?.code)) return dag.blocking_reason!.code;
  const details = dag.blocking_reason?.details;
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const code = (details as Record<string, unknown>).artifact_worker_error_code;
    if (isArtifactWorkerCode(code)) return code;
  }
  for (const node of dag.nodes || []) {
    if (node.status !== "blocked") continue;
    const meta = node.metadata;
    if (meta && typeof meta === "object" && !Array.isArray(meta)) {
      if (isArtifactWorkerCode(meta.error_code)) return meta.error_code;
      const block = meta.workspace_runtime_block;
      if (block && typeof block === "object" && !Array.isArray(block)) {
        const failed = (block as Record<string, unknown>).failed_action;
        if (failed && typeof failed === "object" && !Array.isArray(failed) && isArtifactWorkerCode((failed as Record<string, unknown>).error_code)) {
          return String((failed as Record<string, unknown>).error_code);
        }
      }
    }
  }
  return null;
}

type AttentionInput = {
  sessionStatus?: string | null;
  dagStatus?: string | null;
  dagBlockingReason?: AgentDagRecord["blocking_reason"];
  checkpoint?: Pick<
    TaskCheckpointRecord,
    "status" | "reason" | "next_action" | "last_error_code" | "last_error_message" | "provider_state"
  > | null;
  gates?: AgentDagGateRecord[];
  pendingApprovals?: Array<{ summary?: string | null }>;
  pendingHumanInputs?: Array<{ summary?: string | null }>;
  pendingWorkspaceChange?: { status?: string | null; blocked_reason?: string | null } | null;
  /** Current mission contract, not historical checkpoint state. */
  executionContractStatus?: string | null;
  fallbackNextAction?: string | null;
  artifactWorkerErrorCode?: string | null;
};

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\s+/gu, " ").trim();
  return normalized || null;
}

function state(
  status: TaskAttentionProjection["state"],
  category: TaskAttentionCategory,
  reason: string | null,
  actionable: boolean,
  nextAction: string | null,
  source: TaskAttentionProjection["source"],
): TaskAttentionProjection {
  return { state: status, category, reason, actionable, next_action: nextAction, source };
}

function gateCategory(gate: AgentDagGateRecord): TaskAttentionCategory {
  const category = text(gate.category);
  if (
    category === "provider_configuration" ||
    category === "workspace_runtime" ||
    category === "workspace_authorization" ||
    category === "completion_contract" ||
    category === "loop_limit"
  ) return category;
  return gate.gate_type === "input" ? "user_input" : "approval";
}

function checkpointCategory(checkpoint: NonNullable<AttentionInput["checkpoint"]>): TaskAttentionCategory {
  const reason = checkpoint.reason;
  const errorCode = text(checkpoint.last_error_code)?.toLowerCase() || "";
  if ([
    "conversation_required_tool_unsatisfied",
    "conversation_required_tool_not_allowed",
    "conversation_dag_proposal_required",
  ].includes(errorCode)) return "approval";
  if (reason === "workspace_interrupted" || errorCode.includes("workspace_runtime")) return "workspace_runtime";
  if (
    reason === "completion_contract_incomplete" ||
    checkpoint.provider_state?.completion_contract.status === "blocked"
  ) return "completion_contract";
  if (["budget_limit", "resume_limit", "continuation_limit", "tool_round_limit"].includes(reason)) return "loop_limit";
  if (reason === "waiting_approval") return "approval";
  if (reason === "waiting_input") return "user_input";
  if (reason === "unrecoverable_error" || errorCode.includes("failed")) return "task_failure";
  if (reason === "provider_interrupted" || errorCode.includes("provider")) return "provider_configuration";
  return "recovery";
}

export function projectTaskAttention(input: AttentionInput): TaskAttentionProjection {
  if (input.dagStatus === "waiting_human" && input.dagBlockingReason?.code === "budget_exhausted") {
    return state("waiting", "loop_limit", "budget_exhausted", true,
      text(input.dagBlockingReason.required_action) || "Increase the DAG budget, then resume from saved results.",
      "execution");
  }
  const pendingGate = (input.gates || []).find((gate) => gate.status === "pending");
  if (pendingGate) {
    const category = gateCategory(pendingGate);
    const gateWorkerError = text(input.artifactWorkerErrorCode);
    const workerUnavailable = gateWorkerError && isArtifactWorkerCode(gateWorkerError) &&
      (category === "workspace_runtime" || category === "completion_contract");
    if (workerUnavailable) {
      const promptText = text(pendingGate.prompt);
      const nextAction = promptText && /(?:Docker Desktop|Artifact Worker)/iu.test(promptText)
        ? promptText
        : gateWorkerError === "artifact_worker_docker_unavailable"
          ? "Start Docker Desktop, then approve the Gate to render the missing files."
          : "Build or install the configured Artifact Worker image, then approve the Gate to render the missing files.";
      return state("waiting", "workspace_runtime", gateWorkerError, true, nextAction, "gate");
    }
    const workspaceRuntimePrompt = category === "workspace_runtime" ? text(pendingGate.prompt) : null;
    return state(
      "waiting",
      category,
      category,
      true,
      category === "user_input"
        ? "Submit the requested input."
        : category === "approval"
          ? "Review and resolve the pending approval."
          : category === "provider_configuration"
            ? "Configure or enable the selected Provider, then approve the Gate."
            : category === "workspace_runtime"
              ? (workspaceRuntimePrompt && /(?:Docker Desktop|Artifact Worker)/iu.test(workspaceRuntimePrompt)
                  ? workspaceRuntimePrompt
                  : "Restore the Workspace runtime, then approve the Gate.")
              : category === "workspace_authorization"
                ? "Authorize the Workspace capability in Desktop, then approve the Gate."
                : category === "completion_contract" || category === "loop_limit"
                  // These gate prompts are written for the user and name the
                  // choices the gate offers (docs/146 U-05).
                  ? text(pendingGate.prompt) || "Choose how this step should continue."
                  : text(pendingGate.prompt) || "Resolve the pending task gate.",
      "gate",
    );
  }

  const pendingHumanInput = (input.pendingHumanInputs || [])[0];
  if (pendingHumanInput) {
    return state("waiting", "user_input", "waiting_input", true, text(pendingHumanInput.summary) || "Submit the requested input.", "human_input");
  }
  const pendingApproval = (input.pendingApprovals || [])[0];
  if (pendingApproval) {
    return state("waiting", "approval", "waiting_approval", true, text(pendingApproval.summary) || "Review and resolve the pending approval.", "approval");
  }
  if (input.pendingWorkspaceChange?.status === "pending") {
    return state("waiting", "completion_contract", "workspace_change_review", true, "Review and apply or reject the Workspace Change Set.", "workspace_change");
  }

  // A completed current DAG can still require explicit acceptance of one or
  // more Agent results. This must outrank an old conversation checkpoint that
  // happened before the current DAG existed, but only for this terminal DAG.
  if (
    String(input.executionContractStatus || "").toLowerCase() === "awaiting_acceptance" &&
    String(input.dagStatus || "").toLowerCase() === "completed"
  ) {
    return state(
      "waiting",
      "completion_contract",
      "agent_dag_acceptance_pending",
      true,
      "Inspect the completed workflow evidence and verify the outstanding Agent results.",
      "execution",
    );
  }

  const checkpoint = input.checkpoint;
  const workerError = text(input.artifactWorkerErrorCode);
  if (input.sessionStatus === "waiting_human" && workerError && [
    "artifact_worker_image_unavailable",
    "artifact_worker_docker_unavailable",
    "artifact_worker_registry_unavailable",
  ].includes(workerError)) {
    return state("waiting", "workspace_runtime", workerError, true,
      workerError === "artifact_worker_docker_unavailable"
        ? "Start Docker Desktop, then retry generating the missing files."
        : "Build or install the configured Artifact Worker image, then retry generating the missing files.",
      "execution");
  }
  if (checkpoint && ["waiting_human", "resumable"].includes(checkpoint.status)) {
    const category = checkpointCategory(checkpoint);
    const nextAction = text(checkpoint.next_action) ||
      (checkpoint.status === "resumable" ? "Continue from the saved checkpoint." : "Review the saved task state.");
    return state("waiting", category, checkpoint.reason, true, nextAction, "checkpoint");
  }

  // Compatibility projection for checkpoints written by builds that treated
  // a missing planning tool/DAG proposal as terminal failure. The workflow
  // never started, so the user needs a review decision rather than a retry of
  // a Provider execution.
  if (checkpoint?.status === "failed" && [
    "conversation_required_tool_unsatisfied",
    "conversation_required_tool_not_allowed",
    "conversation_dag_proposal_required",
  ].includes(text(checkpoint.last_error_code)?.toLowerCase() || "")) {
    return state(
      "waiting",
      "approval",
      "planning_contract",
      true,
      text(checkpoint.next_action) || "Review the planning blocker and retry or switch the selected model.",
      "checkpoint",
    );
  }

  const failed = [input.sessionStatus, input.dagStatus].some((status) => ["failed", "cancelled"].includes(String(status || "").toLowerCase()));
  if (failed) {
    return state("failed", "task_failure", "task_failed", true, text(input.fallbackNextAction) || "Review the failure and choose a recovery action.", "execution");
  }

  if ([input.sessionStatus, input.dagStatus].some((status) => String(status || "").toLowerCase() === "paused")) {
    return state("waiting", "recovery", "paused", true, text(input.fallbackNextAction) || "Resume the paused task when you are ready.", "execution");
  }

  const active = [input.sessionStatus, input.dagStatus].some((status) => ["planning", "ready_to_run", "queued", "running"].includes(String(status || "").toLowerCase()));
  if (active) return state("running", "none", null, false, text(input.fallbackNextAction), "execution");

  const completed = [input.sessionStatus, input.dagStatus].some((status) => ["completed", "succeeded"].includes(String(status || "").toLowerCase()));
  if (completed) return state("completed", "none", null, false, text(input.fallbackNextAction), "execution");

  return state("idle", "none", null, false, text(input.fallbackNextAction), "none");
}
