// Pre-execution Artifact Worker availability preflight for Agent DAGs.
// Prevents multi-agent DAGs from spending minutes and tokens on upstream work
// before discovering Docker Desktop or the Artifact Worker image is missing.
import path from "node:path";
import type { AgentDagRunnerHost } from "./agent-dag-host.js";
import { createAgentDagGate, getAgentTask, listAgentDagGates, saveAgentTask } from "./agent-orchestration-store.js";
import { expectedTaskArtifacts } from "./agent-dag-completion.js";
import { WORKSPACE_RUNTIME_GATE_CATEGORY } from "./agent-dag-runtime-shared.js";
import { appendDagNodeEvent } from "./agent-dag-scheduler.js";
import { allowedTools } from "./agent-dag-task-context.js";
import { ARTIFACT_WORKER_UNAVAILABLE_ERRORS, isArtifactWorkerUnavailableErrorCode } from "./conversation-artifact-recovery.js";
export { artifactWorkerErrorCodeForDag } from "./task-attention-projection.js";
import type { AgentDagNode, AgentDagRecord, AgentTaskRecord } from "./types.js";
import { isPlainObject, nowIso } from "./utils.js";

export const ARTIFACT_WORKER_TOOL_NAMES = new Set([
  "pdf_create",
  "document_create",
  "spreadsheet_create",
  "presentation_create",
]);

export const ARTIFACT_WORKER_EXTENSIONS = new Set([".pdf", ".docx", ".xlsx", ".pptx"]);

export interface DagArtifactWorkerTarget {
  node: AgentDagNode;
  task: AgentTaskRecord;
  deliverables: string[];
  tools: string[];
}

function explicitNodeCapabilityTools(node: AgentDagNode): string[] {
  const capabilities = isPlainObject(node.metadata.capabilities) ? node.metadata.capabilities : null;
  return Array.isArray(capabilities?.tools)
    ? capabilities.tools.filter((tool): tool is string => typeof tool === "string")
    : [];
}

function nodeRequiresArtifactWorker(dag: AgentDagRecord, node: AgentDagNode, task: AgentTaskRecord): DagArtifactWorkerTarget | null {
  if (["completed", "skipped", "cancelled", "failed"].includes(node.status)) return null;
  if (["completed", "cancelled", "failed"].includes(task.status)) return null;
  const deliverables = expectedTaskArtifacts(task).filter((file) =>
    ARTIFACT_WORKER_EXTENSIONS.has(path.extname(file).toLowerCase()),
  );
  const effectiveTools = allowedTools(dag, task, node).filter((tool) => ARTIFACT_WORKER_TOOL_NAMES.has(tool));
  const explicitTools = explicitNodeCapabilityTools(node).filter((tool) => ARTIFACT_WORKER_TOOL_NAMES.has(tool));
  const requestedTools = Array.isArray(task.context.requested_allowed_tools)
    ? task.context.requested_allowed_tools.filter((tool): tool is string => typeof tool === "string" && ARTIFACT_WORKER_TOOL_NAMES.has(tool))
    : [];
  const tools = [...new Set([...explicitTools, ...requestedTools, ...(deliverables.length ? effectiveTools : [])])];
  if (!deliverables.length && !explicitTools.length && !requestedTools.length) return null;
  return { node, task, deliverables, tools };
}

export function dagNodesRequiringArtifactWorker(dag: AgentDagRecord): DagArtifactWorkerTarget[] {
  const targets: DagArtifactWorkerTarget[] = [];
  for (const node of dag.nodes) {
    const task = getAgentTask(dag.workspace_id, node.task_id);
    if (!task) continue;
    const match = nodeRequiresArtifactWorker(dag, node, task);
    if (match) targets.push(match);
  }
  return targets;
}

export function artifactWorkerRemediationPrompt(input: {
  nodeName: string;
  errorCode: string;
  deliverables?: string[];
  preparedSaved?: boolean;
  preflight?: boolean;
}): string {
  const fileNote = input.deliverables?.length ? ` (${input.deliverables.join(", ")})` : "";
  const isDockerDown = input.errorCode === "artifact_worker_docker_unavailable";
  const requirement = isDockerDown
    ? "Docker Desktop is not running"
    : "the configured Artifact Worker image is not available locally";
  const action = isDockerDown
    ? "Start Docker Desktop and wait until its engine is ready"
    : "Build or install the configured Artifact Worker image";
  if (input.preflight) {
    return `This workflow requires the sandboxed Artifact Worker for "${input.nodeName}"${fileNote}, but ${requirement} (${input.errorCode}). ${action}, then approve this Gate to start the workflow without wasting upstream work.`;
  }
  const savedNote = input.preparedSaved ? " The prepared report is saved." : "";
  const resumeNote = input.preparedSaved
    ? "render the saved report without repeating research or synthesis"
    : "retry generating the file";
  return `Node "${input.nodeName}"${fileNote} cannot render its file because ${requirement} (${input.errorCode}).${savedNote} ${action}, then approve this Gate to ${resumeNote}.`;
}

export function hasPendingArtifactWorkerPreflightBlock(dag: AgentDagRecord): boolean {
  const targets = dagNodesRequiringArtifactWorker(dag);
  if (!targets.length) return false;
  const gates = listAgentDagGates(dag.workspace_id, dag.dag_id);
  return targets.some((target) => {
    if (target.node.status !== "blocked") return false;
    const gateId = typeof target.node.metadata.workspace_runtime_gate_id === "string"
      ? target.node.metadata.workspace_runtime_gate_id
      : null;
    return Boolean(gateId && gates.some((gate) => gate.gate_id === gateId && gate.status === "pending"));
  });
}

export async function runDagArtifactWorkerPreflight(
  host: AgentDagRunnerHost,
  dag: AgentDagRecord,
): Promise<{ blocked: boolean; errorCode?: string; gateId?: string }> {
  const check = host.options.checkArtifactWorkerAvailability;
  if (!check) return { blocked: false };
  const targets = dagNodesRequiringArtifactWorker(dag);
  if (!targets.length) return { blocked: false };

  const gates = listAgentDagGates(dag.workspace_id, dag.dag_id);
  for (const target of targets) {
    const gateId = typeof target.node.metadata.workspace_runtime_gate_id === "string"
      ? target.node.metadata.workspace_runtime_gate_id
      : null;
    const pendingGate = gateId ? gates.find((gate) => gate.gate_id === gateId && gate.status === "pending") : null;
    if (pendingGate && target.node.status === "blocked") {
      const existingCode = isArtifactWorkerUnavailableErrorCode(target.node.metadata.error_code)
        ? target.node.metadata.error_code
        : undefined;
      return { blocked: true, errorCode: existingCode, gateId: pendingGate.gate_id };
    }
  }

  try {
    await check();
    return { blocked: false };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "artifact_worker_docker_unavailable";
    if (!ARTIFACT_WORKER_UNAVAILABLE_ERRORS.has(code)) {
      return { blocked: false };
    }
    const primary = targets[0]!;
    const deliverables = [...new Set(targets.flatMap((target) => target.deliverables))];
    const toolName = primary.tools[0] || "pdf_create";
    const prompt = artifactWorkerRemediationPrompt({
      nodeName: primary.node.name,
      errorCode: code,
      deliverables,
      preflight: true,
    });
    const gate = createAgentDagGate({
      dag,
      node: primary.node,
      task: primary.task,
      config: {
        gate_type: "approval",
        category: WORKSPACE_RUNTIME_GATE_CATEGORY,
        prompt,
        input_schema: { type: "object", properties: {} },
        auto_resume: true,
      },
    });
    primary.node.status = "blocked";
    primary.task.status = "blocked";
    primary.node.metadata = {
      ...primary.node.metadata,
      workspace_runtime_gate_id: gate.gate_id,
      blocked_reason: "artifact_worker_preflight_failed",
      error_code: code,
      error_message: error instanceof Error ? error.message.slice(0, 2_000) : prompt,
      workspace_runtime_block: {
        failed_action: {
          action_id: `preflight:${primary.node.node_id}`,
          tool_name: toolName,
          error_code: code,
        },
        successful_actions: [],
        blocked_at: nowIso(),
        trigger: "artifact_worker_preflight",
      },
    };
    saveAgentTask(primary.task, { recovery: true });
    appendDagNodeEvent({
      dag,
      node: primary.node,
      type: "node.workspace_runtime_required",
      payload: {
        gate_id: gate.gate_id,
        gate_type: gate.gate_type,
        prompt: gate.prompt,
        reason: "artifact_worker_preflight_failed",
        error_code: code,
        deliverables,
        trigger: "artifact_worker_preflight",
      },
      idempotencySuffix: gate.gate_id,
    });
    host.saveDag(dag, { recovery: true });
    return { blocked: true, errorCode: code, gateId: gate.gate_id };
  }
}
