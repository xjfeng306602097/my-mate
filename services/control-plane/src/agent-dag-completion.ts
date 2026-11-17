// Node completion assessment, output parsing and artifact contracts.
import { assessResearchAcceptance, scopedResearchRequest } from "./agent-research-acceptance.js";
import { recoverableCompletionObservations, OBSERVATION_RECOVERY_INSTRUCTION, type RecoverableObservation } from "./agent-completion-recovery.js";
import path from "node:path";
import type { ConversationStreamTurnResult } from "./app.js";
import { getAgentTask, listAgentResults } from "./agent-orchestration-store.js";
import { getAgentRun, listWorkflowAgentRuns } from "./agent-runtime-store.js";
import { listConversationActions } from "./conversation-action-store.js";
import { listWebSources, rootSessionFor } from "./web-source-store.js";
import { getSession } from "./session-store.js";
import { getLatestTaskCheckpoint } from "./task-checkpoint-store.js";
import { listSessionMessages } from "./session-message-store.js";
import type { AgentArtifactReference, AgentDagNode, AgentDagRecord, AgentReviewerVerdict, AgentTaskRecord } from "./types.js";
import { isPlainObject } from "./utils.js";
import { assertContractValue, compileContractSchema, expectedContractArtifacts, normalizeContractSchema } from "./dag-state-contract.js";
import { explicitContractArtifactFiles, hasWorkspaceFileDestination, inferExplicitWorkspaceFileDeliverables, requiredTextDownloadExtension } from "./agent-task-file-contract.js";
import { requiresTaskWebEvidence, userResearchNodeRequiresWeb, WEB_EVIDENCE_TOOLS } from "./agent-task-web-contract.js";
import { completionContractForReply, isNonBlockingObservationFailure, isWebInfrastructureFailure, isWebRecoveryBoundaryFailure } from "./conversation-provider.js";
import { reportedResearchGap, missingSalaryEvidence } from "./web-research-evidence.js";
import { projectConversationCompletionContext } from "./conversation-capability-projection.js";
import { getConversationTurnLease, isConversationTurnLeaseActive } from "./conversation-turn-lease-store.js";
import { validateDependencyResultBinding } from "./dependency-result-content.js";
import { isConsumableAgentResult } from "./agent-result-contract.js";
import { isUpstreamSynthesis, isUpstreamResultConsumer, requiresUpstreamEvidence as taskRequiresUpstreamEvidence } from "./agent-task-execution-policy.js";
import { sourceArtifactContractIssues } from "./agent-dependency-processing.js";
import { resolvedToolResultPageFailureActionIds } from "./conversation-tool-result-reader.js";
import { preparedArtifactAction } from "./conversation-artifact-recovery.js";
import { WRITE_TOOLS, RECOVERABLE_WORKSPACE_RUNTIME_ERROR_CODES, usableWebEvidence } from "./agent-dag-runtime-shared.js";
import { allowedTools, onlyCitationCompletionIssues } from "./agent-dag-tool-policy.js";
import { valueAtPath } from "./agent-dag-paths.js";
import { dependencyBindingMigrationEnabled, jsonByteLength, dependencyFieldDigest } from "./agent-dag-binding-util.js";
import type { AgentEvidenceMode } from "./agent-dag-acceptance.js";
import { controlledLoopConfig } from "./agent-dag-usage-loop.js";

export const CHILD_TURN_RELEASE_WAIT_MS = 30_000;

/**
 * An aborted child turn is reported to the Runner at once, but it keeps its
 * Conversation turn lease until it has actually stopped. A resume a few
 * seconds after a pause dispatched into that window, got
 * conversation_turn_in_progress and failed the node and the DAG
 * (agent_dag_35eaabed). Give the old turn a bounded time to let go first; if
 * it still holds the lease the dispatch reports the conflict as before.
 */
export async function waitForChildTurnRelease(workspaceId: string, sessionId: string, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + CHILD_TURN_RELEASE_WAIT_MS;
  while (Date.now() < deadline && isConversationTurnLeaseActive(getConversationTurnLease(workspaceId, sessionId))) {
    await waitForRetryWindow(100, signal);
  }
}

export async function waitForRetryWindow(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason || new Error("Agent DAG was cancelled."));
      return;
    }
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timeout);
      reject(signal.reason || new Error("Agent DAG was cancelled."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([^]*?)```$/iu)?.[1];
  const candidates = [trimmed, ...(fenced !== undefined ? [fenced.trim()] : [])];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Continue to the next structured candidate.
    }
  }
  return null;
}

export function parseStrictJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text.trim()) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function parseTerminalJsonObject(text: string): Record<string, unknown> | null {
  const candidate = text.trim().replace(/\s*```$/u, "").trimEnd();
  if (!candidate.endsWith("}")) return null;
  let depth = 0;
  let quoted = false;
  for (let index = candidate.length - 1; index >= 0; index -= 1) {
    const character = candidate[index];
    if (character === '"') {
      let escapes = 0;
      for (let previous = index - 1; previous >= 0 && candidate[previous] === "\\"; previous -= 1) escapes += 1;
      if (escapes % 2 === 0) quoted = !quoted;
    }
    if (quoted) continue;
    if (character === "}") depth += 1;
    if (character === "{") {
      depth -= 1;
      if (depth === 0) return parseStrictJsonObject(candidate.slice(index));
    }
  }
  return null;
}

export function parseExpectedOutput(text: string, expectedOutput: Record<string, unknown>): Record<string, unknown> | null {
  const keys = Object.keys(expectedOutput);
  if (keys.length !== 1) return null;
  const key = keys[0]!;
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const candidates = [
    ...(text.match(/```(?:json)?\s*([\s\S]*?)```/giu) || []).map((block) => block.replace(/^```(?:json)?\s*/iu, "").replace(/```$/u, "").trim()),
    text.trim(),
  ];
  const pattern = new RegExp(`"${escapedKey}"\\s*:\\s*"([\\s\\S]*)"\\s*\\}\\s*$`, "u");
  for (const candidate of candidates) {
    const match = candidate.match(pattern);
    if (!match) continue;
    const value = match[1]!
      .replace(/\\n/gu, "\n")
      .replace(/\\r/gu, "\r")
      .replace(/\\t/gu, "\t")
      .replace(/\\"/gu, '"')
      .replace(/\\\\/gu, "\\");
    if (value.trim()) return { [key]: value };
  }
  return null;
}

export function parseReviewerOutput(summary: string, allowTerminalArrayRepair = false, contract?: Record<string, unknown> | null): { output: Record<string, unknown>; verdict: AgentReviewerVerdict; repaired: boolean; extracted: boolean; extractionKind: string | null } | null {
  const trimmed = summary.trim();
  const wholeFence = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu)?.[1]?.trim() || null;
  const blocks = [...trimmed.matchAll(/^[ \t]*```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*(?=\r?\n|$)/gimu)];
  const outside = blocks.length === 1 ? trimmed.replace(blocks[0]![0], "").trim() : trimmed;
  const fenced = wholeFence || (allowTerminalArrayRepair && blocks.length === 1 && (trimmed.match(/```/gu) || []).length === 2
    && !/```|[{}]|["']?verdict["']?\s*[:=]|\b(?:accepted|rejected)\b/iu.test(outside) ? blocks[0]![1]!.trim() : null);
  const raw = parseStrictJsonObject(trimmed);
  // Streaming progress may precede the final raw JSON. Extract only one whole
  // schema-valid object, with no competing verdict or object in the prefix.
  // Replanning merely to remove progress prose can lose the original receipts.
  const objectStart = trimmed.indexOf("{");
  const prefixed = allowTerminalArrayRepair && objectStart > 0
    && !/```|[{}]|["']?verdict["']?\s*[:=]|\b(?:accepted|rejected)\b/iu.test(trimmed.slice(0, objectStart))
    ? parseStrictJsonObject(trimmed.slice(objectStart)) : null;
  const strict = raw || (fenced ? parseStrictJsonObject(fenced) : null) || prefixed;
  const candidate = fenced || trimmed;
  const parsed = strict || (allowTerminalArrayRepair && candidate.endsWith("}")
    ? parseStrictJsonObject(`${candidate.slice(0, -1)}]}`) : null);
  if (!parsed || (parsed.verdict !== "accepted" && parsed.verdict !== "rejected")) return null;
  if (!Array.isArray(parsed.criteria) || !Array.isArray(parsed.issues) || !Array.isArray(parsed.required_revisions)) return null;
  const criteria = parsed.criteria.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    if (typeof row.name !== "string" || typeof row.passed !== "boolean" || typeof row.detail !== "string") return [];
    return [{ name: row.name, passed: row.passed, detail: row.detail }];
  });
  if (criteria.length !== parsed.criteria.length || parsed.issues.some((item) => typeof item !== "string") || parsed.required_revisions.some((item) => typeof item !== "string")) return null;
  try {
    assertContractValue(parsed, contract, "Reviewer output");
  } catch {
    return null;
  }
  return {
    output: parsed,
    repaired: !strict,
    extracted: !raw && (fenced !== null || prefixed !== null),
    extractionKind: !raw && fenced !== null ? "single_json_fence" : prefixed ? "terminal_json_object" : null,
    verdict: {
      verdict: parsed.verdict,
      criteria,
      issues: parsed.issues as string[],
      required_revisions: parsed.required_revisions as string[],
    },
  };
}

export function successfulDependencyStatus(status: AgentDagNode["status"]): boolean {
  return status === "completed";
}

export function conversationActionsAcross(sessionIds: string[]): ReturnType<typeof listConversationActions> {
  const seen = new Set<string>();
  const actions: ReturnType<typeof listConversationActions> = [];
  for (const sessionId of sessionIds) {
    for (const action of listConversationActions(sessionId)) {
      if (seen.has(action.action_id)) continue;
      seen.add(action.action_id);
      actions.push(action);
    }
  }
  return actions.sort((left, right) => left.created_at.localeCompare(right.created_at));
}

export function evidenceSessionIdsForNode(dag: AgentDagRecord, node: AgentDagNode): string[] {
  const seen = new Set<string>();
  const sessionIds: string[] = [];
  const add = (value: string | null | undefined): void => {
    if (typeof value === "string" && value.trim() && !seen.has(value)) {
      seen.add(value);
      sessionIds.push(value);
    }
  };
  for (const sessionId of nodeExecutionSessionIds(dag, node)) add(sessionId);
  // Join nodes consume immutable upstream results. Their Web evidence is part
  // of the input contract too, so completion must inspect the producer turns
  // instead of requiring the synthesizer to repeat the same search.
  for (const action of pinnedUpstreamActions(dag, node)) add(action.session_id);
  return sessionIds;
}

// A node can be revised across multiple bounded AgentRuns, each with its own
// child Session. Durable evidence (workspace writes, command runs) from an
// earlier attempt must still satisfy a later attempt's evidence contract,
// otherwise a revision turn that only verifies existing files fails.
export function nodeExecutionSessionIds(dag: AgentDagRecord, node: AgentDagNode): string[] {
  const seen = new Set<string>();
  const sessionIds: string[] = [];
  const add = (value: string | null | undefined): void => {
    if (typeof value === "string" && value.trim() && !seen.has(value)) {
      seen.add(value);
      sessionIds.push(value);
    }
  };
  for (const run of listWorkflowAgentRuns(dag.workspace_id, dag.dag_id)) {
    if (run.node_run_id !== node.node_id) continue;
    add(run.session_id);
    add(typeof run.metadata?.child_session_id === "string" ? run.metadata.child_session_id : null);
  }
  return sessionIds;
}

export function nodeEvidenceRefs(dag: AgentDagRecord, node: AgentDagNode): string[] {
  const sessionIds = evidenceSessionIdsForNode(dag, node);
  const actions = [...conversationActionsAcross(nodeExecutionSessionIds(dag, node)), ...pinnedUpstreamActions(dag, node)]
    .filter((action) => action.status === "succeeded")
    .map((action) => action.action_id);
  const sourceRefs = new Set<string>();
  for (const sessionId of sessionIds) {
    const session = getSession(sessionId);
    if (!session) continue;
    const actionIds = new Set(actions);
    for (const source of listWebSources(rootSessionFor(session))) {
      if (actionIds.has(source.action_id) && source.usability === "usable") sourceRefs.add(`web-source:${source.source_id}`);
    }
  }
  return [...actions, ...sourceRefs];
}

export function pinnedUpstreamActions(dag: AgentDagRecord, node: AgentDagNode, resolved = new Map<string, ReturnType<typeof listConversationActions>>()): ReturnType<typeof listConversationActions> {
  const cached = resolved.get(node.node_id);
  if (cached) return cached;
  resolved.set(node.node_id, []);
  const bindings = isPlainObject(node.metadata.dependency_result_bindings) ? node.metadata.dependency_result_bindings : {};
  const actions = new Map<string, ReturnType<typeof listConversationActions>[number]>();
  for (const dependencyId of node.depends_on) {
    const dependency = dag.nodes.find(candidate => candidate.node_id === dependencyId);
    const binding = isPlainObject(bindings[dependencyId]) ? bindings[dependencyId] as Record<string, unknown> : null;
    if (!dependency || !binding || typeof binding.result_id !== "string" || typeof binding.result_digest !== "string") continue;
    const result = listAgentResults(dependency.task_id).find(candidate => candidate.result_id === binding.result_id);
    if (!result) continue;
    validateDependencyResultBinding({ binding, result, expectedNode: dependency, expectedTaskId: dependency.task_id, context: "dependency" });
    const refs = new Set(result.evidence_refs || []);
    const producer = getAgentRun(result.agent_run_id);
    if (!producer || producer.workspace_id !== dag.workspace_id || producer.workflow_run_id !== dag.dag_id || producer.node_run_id !== dependencyId) continue;
    const selected = [...conversationActionsAcross(nodeExecutionSessionIds(dag, dependency)), ...pinnedUpstreamActions(dag, dependency, resolved)]
      .filter(action => refs.has(action.action_id));
    for (const action of selected) {
      if (action.workspace_id === dag.workspace_id && action.status === "succeeded") actions.set(action.action_id, action);
    }
  }
  const selectedActions = [...actions.values()];
  resolved.set(node.node_id, selectedActions);
  return selectedActions;
}

export function assertExecutionEvidence(task: AgentTaskRecord, sessionIds: string[], output: Record<string, unknown>): void {
  const allowed = new Set(task.permission_ceiling.allowed_tools);
  const actions = conversationActionsAcross(sessionIds);
  const fail = (message: string): never => {
    throw Object.assign(new Error(message), { code: "agent_execution_evidence_missing" });
  };

  if (allowed.has("workspace_apply_operations") && Array.isArray(output.files)) {
    if (!output.files.length) {
      fail(`Node ${task.title} declared file output but returned no files.`);
    }
    const wroteWorkspace = actions.some((action) => action.tool_name === "workspace_apply_operations" && action.status === "succeeded");
    if (!wroteWorkspace) {
      fail(`Node ${task.title} reported files without a successful workspace_apply_operations action.`);
    }
  }

  const requiresCommandEvidence = allowed.has("workspace_run_command")
    && [...(task.acceptance_criteria || []), ...(task.verification_steps || [])].some((item) => /\b(?:run|command|execute)\b/iu.test(item));
  if (requiresCommandEvidence) {
    const ranCommand = actions.some((action) =>
      action.tool_name === "workspace_run_command" &&
      action.status === "succeeded" &&
      action.result?.ok === true &&
      action.result?.exit_code === 0,
    );
    if (!ranCommand) {
      fail(`Node ${task.title} requires command evidence but no workspace_run_command action succeeded.`);
    }
  }
}

export interface NodeCompletionAssessment {
  satisfied: boolean;
  blocked: boolean;
  failed: boolean;
  issues: string[];
  /** Quality findings are handed to the Reviewer without blocking delivery. */
  quality_issues: string[];
  expected_artifacts: string[];
  missing_artifacts: string[];
  /** The step needs web evidence but was given no web tool: retrying the same way cannot work. */
  web_tools_unavailable?: boolean;
  /** Web actions completed, but none contained readable source material. */
  web_evidence_unusable?: boolean;
  /** A strict Web-evidence gap can use another authorized scheduling slice. */
  recoverable_web_evidence_gap?: boolean;
  web_evidence_reason?: string;
  artifact_authorization?: { action_id: string; tool_name: string; error_code: string };
  recoverable_observations?: RecoverableObservation[];
  checkpoint_resume_required?: boolean;
  acceptance?: ReturnType<typeof assessResearchAcceptance>;
  recovery_strategy?: "change_source";
}

/**
 * One plain sentence for the human gate saying why a step did not count as
 * finished and whether it still left a usable result. The raw completion
 * issues stay on the event for audit; an unrecognised issue adds no reason
 * rather than leaking internal wording.
 */
export function completionGateExplanation(issues: string[], summary: string): string {
  const text = issues.join(" ");
  const failures = /returned (\d+) unresolved tool action failure/iu.exec(text);
  const reason = failures
    ? `${failures[1] === "1" ? "One tool call" : `${failures[1]} tool calls`} failed and ${failures[1] === "1" ? "was" : "were"} not recovered.`
    : /acceptance criteria are unmet/iu.test(text)
      ? "The report says required acceptance criteria are still unmet."
    : /^Web lookup is unavailable|missing required Web evidence|no sufficient Web evidence/iu.test(text)
      ? "Web search or page reads were unavailable, so some evidence is missing."
      : /只返回了准备或正在生成的说明|only returned a preparation or in-progress message/iu.test(text)
        ? "The Agent said it was still working, then ended its turn."
        : /allocated tool budget|tool budget was exhausted/iu.test(text)
          ? "It ran out of tool rounds."
          : "";
  const wroteResult = summary.trim().length >= 400 ? "It saved a written result you can inspect or keep as partial progress; this does not mean it passed acceptance." : "";
  return [reason, wroteResult].filter(Boolean).map((part) => ` ${part}`).join("");
}

/**
 * Keep recovery language tied to the actual failure class. A blocked result
 * is not the same thing as a transient Provider interruption: retrying the
 * former without changing its inputs just repeats the same failure.
 */
export function completionRecoveryReason(assessment: NodeCompletionAssessment): "evidence_incomplete" | "missing_web_tools" | "web_evidence_unusable" | "workspace_authorization" | "artifact_authorization" | "checkpoint_resume_required" | "agent_failure" {
  if (assessment.checkpoint_resume_required) return "checkpoint_resume_required";
  if (assessment.artifact_authorization) return "artifact_authorization";
  if (assessment.web_tools_unavailable) return "missing_web_tools";
  if (assessment.web_evidence_unusable) return "web_evidence_unusable";
  if (assessment.failed) return "agent_failure";
  if (assessment.blocked && assessment.issues.some((issue) => /Workspace write permission|authorization/iu.test(issue))) return "workspace_authorization";
  return "evidence_incomplete";
}

export function citationOnlyCompletionIssue(assessment: NodeCompletionAssessment): boolean {
  return onlyCitationCompletionIssues(assessment.issues)
    && assessment.quality_issues.length === 0
    && assessment.missing_artifacts.length === 0
    && !assessment.blocked
    && !assessment.failed;
}

export function completionRecoveryPrompt(assessment: NodeCompletionAssessment, attempt: number): string {
  if (assessment.checkpoint_resume_required) {
    return `This step's saved checkpoint requires your decision before it can continue. Verified progress and tool receipts are preserved; no further automatic attempt was dispatched. Retry to authorize continuing this step, keep the partial result, or stop. Remaining gaps: ${assessment.issues.join(" ").slice(0, 800)}`;
  }
  if (assessment.recovery_strategy === "change_source") return `${OBSERVATION_RECOVERY_INSTRUCTION} Remaining criteria: ${assessment.issues.join(" ")}`;
  if (citationOnlyCompletionIssue(assessment)) {
    return `Usable Web evidence is already recorded, and citation integrity is the only remaining issue (attempt ${attempt}). Rewrite the affected references using the exact complete URL copied from the successful Web receipts, including the full query string and all parameters. Do not shorten, normalize, reconstruct, or change those URLs. Do not repeat completed searches or invent citations.`;
  }
  const reason = completionRecoveryReason(assessment);
  const details = assessment.issues.join(" ").slice(0, 800);
  if (reason === "artifact_authorization") {
    return "File generation is waiting for Task Workspace or Desktop approval. The prepared report is saved. Review the authorization in My Mate Desktop, then continue to render the saved report without repeating research or synthesis.";
  }
  if (reason === "missing_web_tools") {
    return `This step was not completed because it needs Web tools that were not available (attempt ${attempt}). Retry only after the Agent has web_search/web_fetch, or keep the partial result and stop.`;
  }
  if (reason === "web_evidence_unusable") {
    if (assessment.web_evidence_reason === "unverified_upstream_research") {
      return "The report is saved, but upstream research has no verified Web sources. Enable Web tools for the research nodes and verify their findings before requesting final acceptance. Re-rendering the same PDF cannot repair missing research evidence.";
    }
    return `This step was not completed because the Web evidence was not usable (attempt ${attempt}). Retry after changing the search or source, or keep the partial result and stop. Details: ${details}`;
  }
  if (reason === "workspace_authorization") {
    return `This step was not completed because Workspace write authorization is missing (attempt ${attempt}). Grant write access before retrying, or keep the partial result and stop.`;
  }
  if (reason === "agent_failure") {
    return `This step reported a failed execution (attempt ${attempt}). Retry after correcting the failure, or keep the partial result and stop. Details: ${details}`;
  }
  return `This step was not marked complete because its required evidence or validation is incomplete (attempt ${attempt}). Retry only after supplying the missing evidence or changing the input; retrying the same input will repeat the block. You can also keep the recorded partial result or stop. Details: ${details}`;
}

/** Web tools this step's Agent is allowed, whatever its task was later narrowed to. */
export function agentWebTools(task: AgentTaskRecord): string[] {
  const denied = new Set(task.binding_snapshot.tool_policy.denied_tools);
  return task.binding_snapshot.tool_policy.allowed_tools.filter((tool) => WEB_EVIDENCE_TOOLS.has(tool) && !denied.has(tool));
}

/** A step that must bring back web evidence but can call no web tool. */
export function webEvidenceStepWithoutWebTools(dag: AgentDagRecord, task: AgentTaskRecord, node: AgentDagNode): boolean {
  const issues = Array.isArray(node.metadata.completion_contract_issues) ? node.metadata.completion_contract_issues.map(String) : [];
  const needsWeb = node.metadata.evidence_mode === "live_verified"
    || node.metadata.requires_live_verification === true
    || node.metadata.completion_limit_reason === "missing_web_tools"
    || issues.some((issue) => /requires Web evidence|needs web evidence/iu.test(issue));
  return needsWeb && !allowedTools(dag, task, node).some((tool) => WEB_EVIDENCE_TOOLS.has(tool));
}

export function semanticResultFailure(value: unknown, summary: string): { status: "blocked" | "failed" | "incomplete"; reason: string } | null {
  const records: Record<string, unknown>[] = [];
  const visit = (candidate: unknown, depth = 0): void => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate) || depth > 3) return;
    const record = candidate as Record<string, unknown>;
    records.push(record);
    for (const key of ["outcome", "completion"]) {
      visit(record[key], depth + 1);
    }
    const keys = Object.keys(record);
    if (keys.length === 1 && ["result", "findings", "properties"].includes(keys[0]!)) visit(record[keys[0]!], depth + 1);
  };
  visit(value);
  const failures: Array<{ status: "blocked" | "failed" | "incomplete"; reason: string }> = [];
  for (const record of records) {
    if (record.blocked === true) failures.push({ status: "blocked", reason: "Worker returned blocked=true." });
    for (const key of ["status", "outcome", "result_status"]) {
      const rawStatus = record[key];
      const explicitStatus = typeof rawStatus === "string" ? rawStatus.trim().toLowerCase().split(/\s*(?:[—–]|\/)\s*/u)[0] : null;
      if (explicitStatus && ["blocked", "waiting", "waiting_human", "cannot_complete"].includes(explicitStatus)) {
        failures.push({ status: "blocked", reason: `Worker returned ${key}=${explicitStatus}.` });
      } else if (explicitStatus && ["failed", "failure", "error", "rejected"].includes(explicitStatus)) {
        failures.push({ status: "failed", reason: `Worker returned ${key}=${explicitStatus}.` });
      } else if (explicitStatus && ["unfinished", "incomplete", "in_progress", "partial", "partial_evidence_gap", "not_live_verified"].includes(explicitStatus)) {
        failures.push({ status: "incomplete", reason: `Worker returned ${key}=${explicitStatus}.` });
      }
    }
    if (record.success === false || record.ok === false) {
      failures.push({ status: "failed", reason: "Worker returned an explicit unsuccessful result." });
    }
  }
  for (const status of ["failed", "blocked", "incomplete"] as const) {
    const failure = failures.find((candidate) => candidate.status === status);
    if (failure) return failure;
  }
  const fallbackTextEnvelope = records.length === 1 && Object.keys(records[0]!).every((key) => key === "text") && records[0]!.text === summary;
  if (records.length > 0 && !fallbackTextEnvelope) return null;
  const status = summary.trim().match(/^(?:task\s+)?(?:status|outcome)\s*[:=]\s*(failed|blocked|incomplete)[.!。]?$/iu)?.[1]?.toLowerCase();
  if (status === "failed" || status === "blocked" || status === "incomplete") return { status, reason: `Worker returned status=${status}.` };
  if (/^(?:本轮|本次任务|本任务|当前任务|该报告|本交付)(?:未完成|无法完成)[^\n`“”「」]{0,120}$/u.test(summary.trim())) {
    return { status: "blocked", reason: "Worker returned a standalone unmet task outcome." };
  }
  return null;
}

export function normalizedDeliverableName(value: string): string {
  return value
    .toLocaleLowerCase()
    .replace(/\.(?:pdf|docx?|xlsx?|pptx?|csv|md|txt|json|zip)$/u, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

export function artifactMatchesDeliverable(artifact: AgentArtifactReference, expected: string): boolean {
  const expectedName = normalizedDeliverableName(expected);
  const artifactName = normalizedDeliverableName(artifact.name || "");
  if (expectedName && artifactName && (artifactName.includes(expectedName) || expectedName.includes(artifactName))) return true;
  const lowered = expected.toLocaleLowerCase();
  const extension = String(artifact.name || "").toLocaleLowerCase().match(/\.([a-z0-9]+)$/u)?.[1] || "";
  const mimeType = String(artifact.mime_type || "").toLocaleLowerCase();
  if (/\bpdf\b/u.test(lowered)) return extension === "pdf" || mimeType.includes("pdf");
  if (/\b(?:excel|xlsx?|spreadsheet)\b/u.test(lowered)) return ["xls", "xlsx", "csv"].includes(extension) || mimeType.includes("spreadsheet") || mimeType.includes("excel") || mimeType.includes("csv");
  if (/\b(?:word|docx?|document)\b/u.test(lowered)) return ["doc", "docx"].includes(extension) || mimeType.includes("wordprocessingml") || mimeType.includes("msword");
  if (/\b(?:powerpoint|pptx?|slides?)\b/u.test(lowered)) return ["ppt", "pptx"].includes(extension) || mimeType.includes("presentation");
  return false;
}

export function missingExpectedArtifacts(expected: string[], artifacts: AgentArtifactReference[]): string[] {
  const available = [...artifacts];
  const missing: string[] = [];
  for (const deliverable of expected) {
    const index = available.findIndex((artifact) => artifactMatchesDeliverable(artifact, deliverable));
    if (index >= 0) available.splice(index, 1);
    else missing.push(deliverable);
  }
  return missing;
}

export function taskFileInstructions(task: AgentTaskRecord): string[] {
  return [
    task.title, task.objective, ...(task.acceptance_criteria || []), ...(task.verification_steps || []),
  ];
}

export function requiredWorkspaceFiles(task: AgentTaskRecord): string[] {
  return inferExplicitWorkspaceFileDeliverables(taskFileInstructions(task)
    .flatMap((value) => value.split(/[。！？;；\n]/u))
    .filter(hasWorkspaceFileDestination));
}

export function explicitTaskFiles(task: AgentTaskRecord): string[] {
  return [...new Set([...explicitContractArtifactFiles(task.expected_output),
    ...inferExplicitWorkspaceFileDeliverables(taskFileInstructions(task))])];
}

export function expectedTaskArtifacts(task: AgentTaskRecord): string[] {
  // Re-derive explicit file requirements for persisted tasks created before
  // dispatch began recording them in the output contract.
  return [...new Set([
    ...expectedContractArtifacts(task.expected_output),
    ...explicitTaskFiles(task),
  ])];
}

export function requiresValidatedDocumentArtifact(task: AgentTaskRecord): boolean {
  const contextSkills = Array.isArray(task.context.allowed_skills)
    ? task.context.allowed_skills.filter((value): value is string => typeof value === "string")
    : [];
  const lockedSkills = task.binding_snapshot.skill_policy.locked_skills.map((skill) => skill.skill_id);
  const instructions = taskFileInstructions(task).join("\n")
    // Format names inside a prohibition are not additional deliverables. Stop
    // at another creation verb so a later affirmative DOCX request survives.
    .replace(/(?:\b(?:do\s+not|don['’]t|never|without|no)\b|不要|无需|禁止|不得|不必|不需要|不)\s*(?:(?:create|generate|write|export|produce|attach)\b|创建|生成|写入|导出|交付)?(?:(?!\b(?:create|generate|write|export|produce|attach)\b|创建|生成|写入|导出|交付)[^。！？;；\n]){0,160}?(?:\bdocx\b|\bword\s+document\b|word文档)/giu, " ");
  if ([...contextSkills, ...lockedSkills].some((skill) => skill.toLocaleLowerCase() === "artifact-document")) return true;
  const hasDocxRequirement = /\bdocx\b|\bword document\b|word文档/iu.test(instructions);
  if (!hasDocxRequirement) return false;
  // "DOCX 或 PDF" is an alternative output contract, not a request for a
  // DOCX specifically. Keep the Artifact Document skill as the explicit
  // opt-in for strict DOCX validation.
  return !/(?:docx|word\s+document|word文档)[^\n]{0,80}(?:或|或者|or|\/|二选一|任选)[^\n]{0,80}(?:pdf|docx|word\s+document|word文档)|(?:pdf)[^\n]{0,80}(?:或|或者|or|\/|二选一|任选)[^\n]{0,80}(?:docx|word\s+document|word文档)/iu.test(instructions);
}

export type CompletionContract = NonNullable<ReturnType<typeof completionContractForReply>>;

export function durableArtifactSatisfiesInterruptedCompletion(input: {
  completionContract: CompletionContract;
  missingArtifacts: string[];
  artifacts: AgentArtifactReference[];
}): boolean {
  if (input.completionContract.status === "satisfied" || input.completionContract.status === "blocked") return false;
  if (input.missingArtifacts.length > 0) return false;
  if (!/provider interrupted after 0 completed tool rounds/iu.test(input.completionContract.reason)) return false;
  return input.artifacts.some((artifact) =>
    artifact.kind === "generated_output" &&
    typeof artifact.uri === "string" &&
    artifact.uri.trim().length > 0,
  );
}

export function completionContextForAgentTask(
  task: AgentTaskRecord,
  dag: AgentDagRecord,
  node: AgentDagNode,
): import("./conversation-capability-projection.js").ConversationCompletionContext {
  const taskTools = allowedTools(dag, task, node);
  const context = projectConversationCompletionContext({
    message: task.objective,
    mode: "delegated",
    requiresDag: false,
    callerAllowedToolNames: taskTools,
  });
  const synthesis = isUpstreamSynthesis(node);
  return {
    ...context,
    source_user_request: dag.research_acceptance && !synthesis ? scopedResearchRequest(dag.research_acceptance, task.objective) : task.objective,
    requires_web_evidence: userResearchNodeRequiresWeb(dag.research_acceptance?.source_request || dag.objective, node) || requiresTaskWebEvidence({
      objective: [task.title, task.objective, ...(task.acceptance_criteria || []), ...(task.verification_steps || [])].join("\n"),
      evidenceMode: node.metadata.evidence_mode,
      requiresLiveVerification: node.metadata.requires_live_verification === true,
      requestedTools: Array.isArray(task.context.requested_allowed_tools)
        ? task.context.requested_allowed_tools.filter((tool): tool is string => typeof tool === "string") : [],
      isJoinAggregator: isUpstreamResultConsumer(node),
    }),
    capability_projection: synthesis
      ? {
          profile: "synthesis",
          confidence: "high",
          allowed_tool_names: taskTools,
          finalization_mode: "agent_loop",
          reason: "This join node receives durable upstream results and only needs one bounded synthesis pass.",
        }
      : context.capability_projection,
  };
}

export function isValidatedDocumentArtifact(artifact: AgentArtifactReference): boolean {
  const name = String(artifact.name || "").toLocaleLowerCase();
  const mime = String(artifact.mime_type || "").toLocaleLowerCase();
  const metadata = artifact.metadata || {};
  return (name.endsWith(".docx") || mime.includes("wordprocessingml"))
    && Boolean(artifact.artifact_id.trim())
    && typeof artifact.uri === "string"
    && artifact.uri.trim().length > 0
    && isPlainObject(metadata.artifact_worker_validation)
    && typeof metadata.artifact_worker_action_id === "string"
    && metadata.artifact_worker_action_id.trim().length > 0;
}

export function documentArtifactContractIssues(task: AgentTaskRecord, artifacts: AgentArtifactReference[]): string[] {
  if (!requiresValidatedDocumentArtifact(task)) return [];
  const documentArtifacts = artifacts.filter((artifact) => {
    const name = String(artifact.name || "").toLocaleLowerCase();
    const mime = String(artifact.mime_type || "").toLocaleLowerCase();
    return name.endsWith(".docx") || mime.includes("wordprocessingml");
  });
  if (!documentArtifacts.length) return ["The task requires a real validated DOCX Artifact Worker output."];
  if (!documentArtifacts.some(isValidatedDocumentArtifact)) {
    return ["The DOCX artifact is missing a persisted download URI or Artifact Worker validation evidence."];
  }
  return [];
}

export function artifactValidationContractIssues(task: AgentTaskRecord, artifacts: AgentArtifactReference[]): string[] {
  const requirements = task.expected_output.artifact_validations;
  if (!isPlainObject(requirements)) return [];
  return Object.entries(requirements).flatMap(([name, schema]) => {
    const validate = compileContractSchema(schema, `Artifact ${name}`);
    const artifact = artifacts.find(item => artifactMatchesDeliverable(item, name));
    const facts = artifact?.metadata?.artifact_worker_validation;
    const digest = artifact?.sha256 || artifact?.metadata?.generated_artifact_sha256;
    if (typeof digest !== "string" || !digest || !artifact?.metadata.artifact_worker_action_id || !isPlainObject(facts)) {
      return [`Artifact ${name} has no persisted Worker validation evidence.`];
    }
    return validate && !validate(facts) ? [`Artifact ${name} does not satisfy its declared validation contract: ${JSON.stringify(validate.errors)}.`] : [];
  });
}

export function missingExplicitTaskFiles(task: AgentTaskRecord, artifacts: AgentArtifactReference[]): string[] {
  const normalize = (value: string) => value.replaceAll("\\", "/").replace(/^\.\//u, "").toLocaleLowerCase();
  const workspaceFiles = new Set(requiredWorkspaceFiles(task));
  return explicitTaskFiles(task).filter((file) => !artifacts.some((artifact) => {
    if (workspaceFiles.has(file) && artifact.kind !== "workspace_file") return false;
    const actual = normalize(String(artifact.metadata?.workspace_relative_path || artifact.name || ""));
    const expected = normalize(file);
    return actual === expected || (!expected.includes("/") && actual.endsWith(`/${expected}`));
  }));
}

export function missingTaskArtifacts(task: AgentTaskRecord, artifacts: AgentArtifactReference[]): string[] {
  return [...new Set([
    ...missingExpectedArtifacts(expectedTaskArtifacts(task), artifacts),
    ...missingExplicitTaskFiles(task, artifacts),
  ])];
}

export function textArtifactContractIssues(task: AgentTaskRecord, artifacts: AgentArtifactReference[]): string[] {
  const extension = requiredTextDownloadExtension(task.expected_output, taskFileInstructions(task));
  if (!extension) return [];
  const extensions = extension === "md" || extension === "markdown" ? ["md", "markdown"] : [extension];
  const found = artifacts.some((artifact) => artifact.kind === "generated_output"
    && extensions.includes(path.extname(artifact.name).slice(1).toLowerCase())
    && typeof artifact.uri === "string" && artifact.uri.startsWith("/api/sessions/")
    && typeof artifact.metadata?.generated_text_content === "string" && artifact.metadata.generated_text_content.trim().length > 0);
  return found ? [] : [`Missing required downloadable .${extension} artifact. Call text_file_create with complete content; inline Markdown or JSON report_file is not a persisted file.`];
}

export function completionAttemptLimit(dag: AgentDagRecord, node: AgentDagNode, task: AgentTaskRecord, canCorrectOutput: boolean): number {
  const configured = Number(node.metadata.max_completion_attempts ?? task.context.max_completion_attempts);
  if (Number.isInteger(configured) && configured > 0) return Math.max(1, Math.min(12, configured));
  // One automatic correction for ordinary incomplete output. Explicit limits
  // and controlled-loop policies keep their existing retry boundary.
  return controlledLoopConfig(node) || !canCorrectOutput ? 1 : 2;
}

// Number of consecutive no-progress completion attempts tolerated before an
// ordinary node escalates to a human gate. A "no-progress" attempt repeats the
// exact same declared output and the exact same missing deliverables as the
// attempt before it. Default 2 means the third identical attempt stops (the
// first attempt establishes the baseline, the next two repeats are the signal).
export function completionNoProgressLimit(dag: AgentDagRecord, node: AgentDagNode, task: AgentTaskRecord): number {
  const configured = Number(node.metadata.completion_no_progress_limit ?? task.context.completion_no_progress_limit);
  if (Number.isInteger(configured) && configured > 0) return Math.max(1, Math.min(8, configured));
  return 2;
}

export function normalizeObservationOnlyCompletionContract(
  contract: ReturnType<typeof completionContractForReply>,
  sessionIds: string[],
  summary: string,
  objective: string,
  requiresWebEvidence = false,
  allowUpstreamWebEvidence = false,
  upstreamWebActions: ReturnType<typeof listConversationActions> = [],
  providerEvidence?: ConversationStreamTurnResult["providerEvidence"],
): { contract: ReturnType<typeof completionContractForReply>; normalized: boolean } {
  const unresolvedToolFailures = /unresolved tool action failure\(s\)/iu.test(contract.reason)
    || contract.reason.startsWith("Web lookup is unavailable (");
  const upstreamWebGap = allowUpstreamWebEvidence
    && contract.reason === "The lookup has no sufficient Web evidence; the response must not be treated as a completed answer.";
  if (contract.status !== "incomplete" || (!unresolvedToolFailures && !upstreamWebGap)) {
    return { contract, normalized: false };
  }
  if ((allowUpstreamWebEvidence && providerEvidence?.finish_reason !== "stop")
    || (providerEvidence?.finish_reason && providerEvidence.finish_reason !== "stop") || providerEvidence?.continuation_limit_reached
    || providerEvidence?.tool_round_limit_reached || providerEvidence?.budget_limit_reached || providerEvidence?.budget_limit_reason) {
    return { contract, normalized: false };
  }
  const failedActionIds = [...new Set(contract.failed_action_ids.filter(Boolean))];
  if (unresolvedToolFailures && !failedActionIds.length) return { contract, normalized: false };
  const failedActionIdSet = new Set(failedActionIds);
  const actions = [...conversationActionsAcross(sessionIds), ...upstreamWebActions];
  const failedActions = actions.filter((action) => failedActionIdSet.has(action.action_id));
  const resolvedReadFailureIds = resolvedToolResultPageFailureActionIds(actions);
  if (failedActions.some((action) => action.tool_name === "web_fetch" && typeof action.arguments.url === "string"
    && action.arguments.url.length > 0 && objective.includes(action.arguments.url))) return { contract, normalized: false };
  if (failedActions.length !== failedActionIdSet.size || !failedActions.every((action) =>
    resolvedReadFailureIds.has(action.action_id) || isNonBlockingObservationFailure(action.tool_name, action.error_code, action.result || undefined) ||
    isWebRecoveryBoundaryFailure({ tool_name: action.tool_name, is_error: action.status === "failed",
      content: { ...action.result, ...(action.error_code ? { code: action.error_code } : {}) } }))) {
    return { contract, normalized: false };
  }
  const reassessed = completionContractForReply({
    text: summary,
    userRequest: objective,
    requiresWebEvidence,
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: false,
    toolResults: actions.filter((action) => !resolvedReadFailureIds.has(action.action_id)
      && (action.status === "succeeded" || failedActionIdSet.has(action.action_id))).map((action) => ({
      tool_call_id: action.tool_call_id,
      tool_name: action.tool_name,
      action_id: action.action_id,
      is_error: action.status === "failed",
      content: { ...action.result, ...(action.error_code ? { code: action.error_code } : {}) },
    })),
  });
  if (reassessed.status !== "satisfied") return {
    contract: { ...contract, ...(reassessed.auto_resume_eligible === false ? { auto_resume_eligible: false } : {}) },
    normalized: false,
  };
  return {
    contract: {
      ...contract,
      status: "satisfied",
      reason: "Durable execution evidence satisfies the terminal response; observation-only tool failures remain in the audit.",
    },
    normalized: true,
  };
}

export function assessNodeCompletion(input: {
  result: ConversationStreamTurnResult;
  task: AgentTaskRecord;
  summary: string;
  structuredOutput: unknown;
  artifacts: AgentArtifactReference[];
  sessionIds: string[];
  evidenceMode?: AgentEvidenceMode;
  node?: AgentDagNode;
  dag?: AgentDagRecord;
}): NodeCompletionAssessment {
  const rawCompletionContract = input.result.providerEvidence?.completion_contract || completionContractForReply({
    text: input.summary,
    finishReason: "stop",
    continuationLimitReached: false,
    toolRoundLimitReached: false,
    toolResults: [],
    durableOrchestrationContext: false,
  });
  const consumesUpstreamEvidence = Boolean(input.dag && input.node && (input.node.role === "reviewer" || isUpstreamResultConsumer(input.node)));
  const upstreamWebActions = consumesUpstreamEvidence ? pinnedUpstreamActions(input.dag!, input.node!).filter(action => WEB_EVIDENCE_TOOLS.has(action.tool_name)) : [];
  const normalizedCompletion = normalizeObservationOnlyCompletionContract(rawCompletionContract, input.sessionIds, input.summary, input.task.objective,
    input.dag && input.node ? completionContextForAgentTask(input.task, input.dag, input.node).requires_web_evidence === true : false,
    consumesUpstreamEvidence, upstreamWebActions, input.result.providerEvidence);
  const completionContract = normalizedCompletion.contract;
  const expectedArtifacts = expectedTaskArtifacts(input.task);
  const missingArtifacts = missingTaskArtifacts(input.task, input.artifacts);
  const artifactAuthorization = completionContract?.status === "blocked" ||
    getLatestTaskCheckpoint(input.result.session.session_id)?.reason === "waiting_approval"
    ? preparedArtifactAction(input.result.session.session_id) : null;
  const effectiveTools = input.dag && input.node ? allowedTools(input.dag, input.task, input.node)
    : input.task.permission_ceiling.allowed_tools.filter((tool) => !input.task.binding_snapshot.tool_policy.denied_tools.includes(tool));
  const missingWorkspaceFiles = missingExplicitTaskFiles(input.task, input.artifacts)
    .filter((file) => requiredWorkspaceFiles(input.task).includes(file));
  const workspaceFilesUnavailable = missingWorkspaceFiles.length > 0
    && (!input.task.permission_ceiling.workspace_write || !effectiveTools.some((tool) => WRITE_TOOLS.has(tool)));
  const requiresDocumentArtifact = requiresValidatedDocumentArtifact(input.task);
  const artifactActions = conversationActionsAcross(input.sessionIds)
    .filter((action) => action.tool_name === "document_create");
  const artifactCapabilityUnavailable = requiresDocumentArtifact && !effectiveTools.includes("document_create");
  const artifactWorkerFailed = requiresDocumentArtifact && artifactActions.some((action) => action.status === "failed");
  const issues: string[] = [];
  const qualityIssues: string[] = [];
  if (artifactAuthorization) issues.push(`Artifact generation is waiting for Desktop authorization (${artifactAuthorization.error_code}); its prepared content is saved.`);
  qualityIssues.push(...(completionContract.evidence_warnings || []));
  if (normalizedCompletion.normalized) {
    qualityIssues.push("Durable evidence reconciled the per-turn completion contract; original tool failures remain in the audit.");
  }
  const semanticFailure = normalizeContractSchema(input.task.expected_output)
    ? semanticResultFailure(input.structuredOutput, input.summary) : null;
  let invalidBusinessDecision = false;
  if (input.node?.rework) {
    try {
      assertContractValue(input.structuredOutput, input.task.expected_output, "Business revision decision");
      const decisionContext = { ...(input.dag?.state || {}), ...(isPlainObject(input.structuredOutput) ? input.structuredOutput : {}), output: input.structuredOutput };
      if (valueAtPath(decisionContext, input.node.rework.when.path) === undefined) {
        throw new Error(`Business revision decision is missing ${input.node.rework.when.path}.`);
      }
    } catch (error) {
      invalidBusinessDecision = true;
      issues.push(error instanceof Error ? error.message : "Business revision decision is invalid.");
    }
  }
  if (semanticFailure) issues.push(semanticFailure.reason);
  const completionSupersededByArtifact = Boolean(completionContract && durableArtifactSatisfiesInterruptedCompletion({
    completionContract,
    missingArtifacts,
    artifacts: input.artifacts,
  }));
  if (missingArtifacts.length) issues.push(`Missing required deliverables: ${missingArtifacts.join(", ")}.`);
  if (workspaceFilesUnavailable) issues.push("The task explicitly requires Workspace files, but this Agent has no Workspace write permission.");
  if (artifactCapabilityUnavailable) issues.push("The task requires a DOCX Artifact Worker output, but document_create is not available in this execution boundary.");
  if (artifactWorkerFailed) issues.push("The DOCX Artifact Worker failed; retry only after the Artifact Worker is available and healthy.");

  const objective = `${input.task.title}\n${input.task.objective}\n${(input.task.acceptance_criteria || []).join("\n")}`;
  const nodeMetadata = input.node?.metadata || {};
  const requiresUpstreamEvidence = input.node ? taskRequiresUpstreamEvidence(input.node) : false;
  const isJoinAggregator = input.node ? isUpstreamResultConsumer(input.node) : false;
  const sourceUserRequest = input.dag ? input.dag.research_acceptance?.source_request || input.dag.objective : "";
  const sourceRequiresLive = Boolean(input.node && userResearchNodeRequiresWeb(sourceUserRequest, input.node));
  const unverifiedUpstream: string[] = [];
  const explicitLiveVerification = nodeMetadata.requires_live_verification === true
    || nodeMetadata.evidence_mode === "live_verified"
    || input.evidenceMode === "live_verified" || sourceRequiresLive;
  const requiresWebEvidence = sourceRequiresLive || requiresTaskWebEvidence({ objective, evidenceMode: input.evidenceMode,
    requiresLiveVerification: explicitLiveVerification, isJoinAggregator,
    requestedTools: Array.isArray(input.task.context.requested_allowed_tools)
      ? input.task.context.requested_allowed_tools.filter((tool): tool is string => typeof tool === "string") : [] });
  const researchGap = requiresWebEvidence ? reportedResearchGap(input.summary) : null;
  if (researchGap) issues.push(researchGap);
  const evidenceSessionIds = input.dag && input.node ? evidenceSessionIdsForNode(input.dag, input.node) : input.sessionIds;
  const evidenceActions = input.dag && input.node
    ? [...conversationActionsAcross(input.sessionIds), ...pinnedUpstreamActions(input.dag, input.node)]
    : conversationActionsAcross(evidenceSessionIds);
  const webActions = requiresWebEvidence
    ? evidenceActions.filter((action) => WEB_EVIDENCE_TOOLS.has(action.tool_name) && action.status === "succeeded")
    : [];
  const webEvidenceAssessment = requiresWebEvidence ? usableWebEvidence(webActions) : null;
  const acceptance = requiresWebEvidence && !consumesUpstreamEvidence && input.dag?.research_acceptance
    ? assessResearchAcceptance(input.dag.research_acceptance, objective, input.summary,
      webActions.map(action => ({ tool_name: action.tool_name, is_error: false, content: action.result || {} }))) : undefined;
  if (acceptance && !acceptance.satisfied) issues.push(...acceptance.issues);
  const salaryGap = requiresWebEvidence && effectiveTools.some(tool => WEB_EVIDENCE_TOOLS.has(tool)) ? missingSalaryEvidence(objective, webActions.map(action => ({
    tool_name: action.tool_name, is_error: false, content: action.result || {},
  })), input.summary) : null;
  if (salaryGap) issues.push(salaryGap);
  if (completionContract.status !== "satisfied" && !completionSupersededByArtifact) {
    issues.push(completionContract.reason);
  }
  const webToolsUnavailable = requiresWebEvidence && !webActions.length && !effectiveTools.some((tool) => WEB_EVIDENCE_TOOLS.has(tool));
  const webInfrastructureUnavailable = requiresWebEvidence && webEvidenceAssessment?.usable !== true &&
    evidenceActions.some((action) => isWebInfrastructureFailure({
      tool_name: action.tool_name, is_error: action.status === "failed",
      content: { ...action.result, ...(action.error_code ? { code: action.error_code } : {}) },
    }));
  const recoverableWebEvidenceGap = requiresWebEvidence && completionContract.status === "incomplete" &&
    (Boolean(researchGap || salaryGap) || webEvidenceAssessment?.usable !== true) &&
    semanticFailure?.status !== "blocked" && semanticFailure?.status !== "failed" &&
    !artifactAuthorization && !workspaceFilesUnavailable && !artifactCapabilityUnavailable && !artifactWorkerFailed &&
    !invalidBusinessDecision && !webToolsUnavailable && !unverifiedUpstream.length;
  if (webToolsUnavailable) {
    issues.push("This step needs web evidence, but it runs without any web tool (web_search, web_fetch).");
  } else if (requiresWebEvidence) {
    const webEvidence = webEvidenceAssessment!;
    if (!webEvidence.usable) {
      const reason = webEvidence.reason === "login_or_challenge"
        ? "a login or challenge page was returned"
        : webEvidence.reason === "no_results"
          ? "the Web search returned no results"
          : webEvidence.reason === "search_only"
            ? "only search results were returned"
            : "no readable source content was recorded";
      issues.push(`The current node requires usable Web evidence, but ${reason}.`);
    } else {
      const citationChecks = input.sessionIds.flatMap((sessionId) => listSessionMessages(sessionId))
        .filter((message) => message.role === "orchestrator" && isPlainObject(message.content?.citation_check))
        .sort((left, right) => left.created_at.localeCompare(right.created_at))
        .map((message) => message.content.citation_check as Record<string, unknown>);
      const latestCitation = citationChecks.at(-1);
      const cited = Number(latestCitation?.cited || 0);
      const unknown = Array.isArray(latestCitation?.unknown_labels) ? latestCitation.unknown_labels.length : 0;
      const strictCitationRequired = (input.evidenceMode === "live_verified" || nodeMetadata.requires_live_verification === true)
        && evidenceSessionIds.some((sessionId) => {
          const owner = getSession(sessionId);
          return owner ? listWebSources(rootSessionFor(owner)).some((source) => source.usability === "usable") : false;
        });
      if (strictCitationRequired && (!latestCitation || cited < 1 || unknown > 0)) {
        const citationIssues = nodeMetadata.requires_verified_citations === true ? issues : qualityIssues;
        citationIssues.push(!latestCitation
          ? "The current node collected usable Web evidence but its final response contains no verified source citation."
          : "The current node contains missing or unknown Web citations.");
      }
    }
  } else if (isJoinAggregator && requiresUpstreamEvidence && input.node && input.dag) {
    const missingUpstream = input.node.depends_on.filter((dependencyId) => {
      const dependency = input.dag!.nodes.find((candidate) => candidate.node_id === dependencyId);
      if (!dependency || !successfulDependencyStatus(dependency.status)) return true;
      const bindings = isPlainObject(input.node!.metadata.dependency_result_bindings)
        ? input.node!.metadata.dependency_result_bindings as Record<string, unknown>
        : {};
      const binding = isPlainObject(bindings[dependencyId]) ? bindings[dependencyId] as Record<string, unknown> : null;
      const boundResultId = typeof binding?.result_id === "string" ? binding.result_id : null;
      const results = listAgentResults(dependency.task_id);
      const result = boundResultId
        ? results.find((candidate) => candidate.result_id === boundResultId) || null
        : dependencyBindingMigrationEnabled(input.node!)
          ? results.at(-1) || null
          : null;
      if (!result || !isConsumableAgentResult(result, input.node!)) return true;
      try {
        validateDependencyResultBinding({
          binding: binding || { result_id: result.result_id },
          result,
          expectedNode: dependency,
          expectedTaskId: dependency.task_id,
          context: "dependency",
        });
      } catch {
        return true;
      }
      const dependencyTask = getAgentTask(input.dag!.workspace_id, dependency.task_id);
      if (dependencyTask && completionContextForAgentTask(dependencyTask, input.dag!, dependency).requires_web_evidence) {
        const refs = new Set(result.evidence_refs);
        const sources = conversationActionsAcross(nodeExecutionSessionIds(input.dag!, dependency))
          .filter(action => refs.has(action.action_id) && WEB_EVIDENCE_TOOLS.has(action.tool_name));
        if (!usableWebEvidence(sources).usable) { unverifiedUpstream.push(dependencyId); return true; }
      }
      return false;
    });
    if (missingUpstream.length) {
      issues.push(`Upstream evidence is missing for dependency node(s): ${missingUpstream.join(", ")}.`);
      if (unverifiedUpstream.length) issues.push(`Research still needs verified Web sources: ${unverifiedUpstream.map(id => input.dag!.nodes.find(node => node.node_id === id)?.name || id).join(", ")}.`);
    }
  }

  issues.push(...documentArtifactContractIssues(input.task, input.artifacts));
  issues.push(...artifactValidationContractIssues(input.task, input.artifacts));
  issues.push(...textArtifactContractIssues(input.task, input.artifacts));
  if (input.task.expected_output.required_source_inclusions !== undefined) {
    const sourceSession = input.sessionIds.map(getSession).find((session) => session?.metadata.agent_task_id === input.task.task_id &&
      session.metadata.parent_agent_run_id === input.task.assigned_agent_run_id);
    try {
      issues.push(...(sourceSession ? sourceArtifactContractIssues(sourceSession, input.task, input.artifacts) : ["Full-source delivery has no authorized task session for verification."]));
    } catch (error) {
      issues.push(`Full-source delivery verification failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Reaching the dispatched tool-round ceiling is a scheduling boundary, not a
  // human block. The Provider always marks that contract non-auto-resumable for
  // the single-conversation loop; here the runner owns the decision, because
  // only it knows whether the task still has authorized rounds (a further
  // scheduling slice) or has truly spent its budget (a tool_budget Gate).
  const providerEvidence = input.result.providerEvidence;
  const toolRoundBoundary = completionContract?.status === "incomplete"
    && providerEvidence?.tool_round_limit_reached === true
    && !providerEvidence.repeated_tool_call_limit_reached
    && !providerEvidence.budget_limit_reached && !providerEvidence.budget_limit_reason;
  const recoverableObservations = completionContract.status === "incomplete" && (!semanticFailure || semanticFailure.status === "incomplete")
    && !artifactAuthorization && !workspaceFilesUnavailable && !artifactCapabilityUnavailable && !artifactWorkerFailed
    && !invalidBusinessDecision && !unverifiedUpstream.length && !webToolsUnavailable
    && providerEvidence?.finish_reason !== "content_filter" && !providerEvidence?.budget_limit_reached
    && !providerEvidence?.budget_limit_reason && !providerEvidence?.tool_round_limit_reached
    && !providerEvidence?.repeated_tool_call_limit_reached
    ? recoverableCompletionObservations(completionContract.failed_action_ids, conversationActionsAcross(input.sessionIds), effectiveTools)
    : [];
  const canChangeSource = Boolean(acceptance && !acceptance.satisfied) && !consumesUpstreamEvidence
    && !semanticFailure && !artifactAuthorization && !workspaceFilesUnavailable && !artifactCapabilityUnavailable && !artifactWorkerFailed
    && !invalidBusinessDecision && !webToolsUnavailable && !unverifiedUpstream.length
    && completionContract.status !== "blocked" && !providerEvidence?.budget_limit_reached && !providerEvidence?.budget_limit_reason
    && !providerEvidence?.repeated_tool_call_limit_reached && providerEvidence?.finish_reason !== "content_filter"
    && (!(completionContract.failed_action_ids?.length) || recoverableObservations.length > 0)
    && !conversationActionsAcross(input.sessionIds).some(action => ["running", "unknown"].includes(action.status) && action.recovery_policy?.side_effects !== "none");
  return {
    satisfied: issues.length === 0,
    blocked: !canChangeSource && !recoverableObservations.length && (Boolean(artifactAuthorization) || Boolean(researchGap || salaryGap) || unverifiedUpstream.length > 0 || invalidBusinessDecision || workspaceFilesUnavailable || artifactCapabilityUnavailable || artifactWorkerFailed || (explicitLiveVerification && webInfrastructureUnavailable) ||
      ((completionContract?.status === "blocked" || (completionContract?.status === "incomplete" && completionContract.auto_resume_eligible === false && !toolRoundBoundary)) && !completionSupersededByArtifact) || semanticFailure?.status === "blocked"),
    failed: semanticFailure?.status === "failed",
    issues,
    quality_issues: qualityIssues,
    expected_artifacts: expectedArtifacts,
    missing_artifacts: missingArtifacts,
    ...(acceptance ? { acceptance } : {}),
    ...(canChangeSource ? { recovery_strategy: "change_source" as const } : {}),
    ...(recoverableObservations.length ? { recoverable_observations: recoverableObservations } : {}),
    ...(artifactAuthorization ? { artifact_authorization: { action_id: artifactAuthorization.action_id, tool_name: artifactAuthorization.tool_name, error_code: artifactAuthorization.error_code! } } : {}),
    ...(webToolsUnavailable ? { web_tools_unavailable: true } : {}),
    ...(recoverableWebEvidenceGap ? { recoverable_web_evidence_gap: true } : {}),
    ...(unverifiedUpstream.length ? { web_evidence_unusable: true, web_evidence_reason: "unverified_upstream_research" } : {}),
    ...(requiresWebEvidence && !webToolsUnavailable
      ? (() => {
        const evidence = usableWebEvidence(webActions);
        return evidence.usable ? {} : { web_evidence_unusable: true, web_evidence_reason: evidence.reason };
      })()
      : {}),
  };
}

export function compactEvidenceValue(value: unknown, depth = 0): unknown {
  if (depth >= 6) return "[depth limit]";
  if (typeof value === "string") return value.length > 8_000 ? `${value.slice(0, 8_000)}\n...[truncated]` : value;
  if (Array.isArray(value)) return value.slice(0, 80).map((item) => compactEvidenceValue(item, depth + 1));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 100).map(([key, child]) => [key, compactEvidenceValue(child, depth + 1)]));
}

export function actionArgumentsForEvidence(action: ReturnType<typeof listConversationActions>[number]): Record<string, unknown> {
  if (action.tool_name === "workspace_apply_operations") {
    const operations = Array.isArray(action.arguments.operations) ? action.arguments.operations : [];
    return {
      idempotency_key: action.arguments.idempotency_key || null,
      operations: operations.map((operation) => {
        if (!operation || typeof operation !== "object" || Array.isArray(operation)) return operation;
        const row = operation as Record<string, unknown>;
        return {
          kind: row.kind || null,
          path: row.path || null,
          from: row.from || null,
          to: row.to || null,
          content_bytes: typeof row.content === "string" ? Buffer.byteLength(row.content, "utf8") : null,
        };
      }),
    };
  }
  if (action.tool_name === "workspace_run_command") {
    return {
      idempotency_key: action.arguments.idempotency_key || null,
      command: action.arguments.command || null,
      args: action.arguments.args || [],
      cwd: action.arguments.cwd || ".",
      timeout_seconds: action.arguments.timeout_seconds || null,
      network: action.arguments.network || null,
    };
  }
  return compactEvidenceValue(action.arguments) as Record<string, unknown>;
}

export interface WorkspaceRecoveryEvidence {
  failed_action: {
    action_id: string;
    tool_name: string;
    error_code: string;
  };
  successful_actions: Array<{
    action_id: string;
    tool_name: string;
    idempotency_key: string | null;
    arguments: Record<string, unknown>;
  }>;
}

export function workspaceFailureForSession(
  sessionId: string,
  errorCodes: ReadonlySet<string>,
): WorkspaceRecoveryEvidence | null {
  const actions = listConversationActions(sessionId);
  const failedAction = [...actions].reverse().find((action) =>
    typeof action.error_code === "string" && errorCodes.has(action.error_code)
  );
  if (!failedAction || !failedAction.error_code) return null;
  return {
    failed_action: {
      action_id: failedAction.action_id,
      tool_name: failedAction.tool_name,
      error_code: failedAction.error_code,
    },
    successful_actions: actions.filter((action) =>
      action.status === "succeeded" && WRITE_TOOLS.has(action.tool_name)
    ).map((action) => ({
      action_id: action.action_id,
      tool_name: action.tool_name,
      idempotency_key: action.idempotency_key || null,
      arguments: actionArgumentsForEvidence(action),
    })),
  };
}

export function workspaceRuntimeFailureForSession(sessionId: string): WorkspaceRecoveryEvidence | null {
  const failure = workspaceFailureForSession(sessionId, RECOVERABLE_WORKSPACE_RUNTIME_ERROR_CODES);
  if (!failure) return null;
  const actions = listConversationActions(sessionId);
  const failedIndex = actions.findIndex((action) => action.action_id === failure.failed_action.action_id);
  const runtimeRestored = actions.slice(failedIndex + 1).some((action) => action.tool_name === "workspace_run_command"
    && typeof action.result?.exit_code === "number"
    && !RECOVERABLE_WORKSPACE_RUNTIME_ERROR_CODES.has(action.error_code || ""));
  return runtimeRestored ? null : failure;
}

export function latestWorkspaceRuntimeFailureForTask(taskId: string): WorkspaceRecoveryEvidence | null {
  for (const result of [...listAgentResults(taskId)].reverse()) {
    const sessionId = typeof result.output.session_id === "string" ? result.output.session_id : null;
    if (!sessionId) continue;
    const failure = workspaceRuntimeFailureForSession(sessionId);
    if (failure) return failure;
  }
  return null;
}

export function executionEvidenceForSession(sessionId: string, maxActions = Number.POSITIVE_INFINITY, maxBytes = Number.POSITIVE_INFINITY): Record<string, unknown> {
  const actions = listConversationActions(sessionId);
  const evidence = {
    session_id: sessionId,
    action_count: actions.length,
    action_status_counts: actions.reduce<Record<string, number>>((counts, action) => {
      counts[action.status] = (counts[action.status] || 0) + 1;
      return counts;
    }, {}),
    actions: [] as Array<Record<string, unknown>>,
    omitted_action_count: actions.length,
    abbreviated_action_count: 0,
  };
  for (const action of actions) {
    if (evidence.actions.length >= maxActions) break;
    let item: Record<string, unknown> = {
      action_id: action.action_id,
      tool_name: action.tool_name,
      status: action.status,
      executor: action.executor,
      risk_level: action.risk_level,
      arguments: actionArgumentsForEvidence(action),
      result: compactEvidenceValue(action.result),
      error_code: action.error_code,
      completed_at: action.completed_at,
    };
    let abbreviated = Number.isFinite(maxBytes) && JSON.stringify(item.result) !== JSON.stringify(action.result);
    if (abbreviated) item.result = {
      preview: item.result,
      truncated: true,
      original_bytes: jsonByteLength(action.result),
      content_digest: dependencyFieldDigest(action.result),
    };
    const fits = () => jsonByteLength({
      ...evidence,
      actions: [...evidence.actions, item],
      omitted_action_count: actions.length - evidence.actions.length - 1,
      abbreviated_action_count: evidence.abbreviated_action_count + Number(abbreviated),
    }) <= maxBytes;
    if (!fits()) {
      abbreviated = true;
      const result = action.result || {};
      item = {
        ...item,
        arguments: {
          omitted: true,
          ...Object.fromEntries(["url", "path", "command"]
            .filter((key) => typeof action.arguments[key] === "string" && action.arguments[key].length <= 512)
            .map((key) => [key, action.arguments[key]])),
        },
        result: {
          truncated: true,
          original_bytes: jsonByteLength(action.result),
          content_digest: dependencyFieldDigest(action.result),
          ...Object.fromEntries(["ok", "status", "url", "evidence_kind", "error_code", "source_id"]
            .filter((key) => typeof result[key] === "boolean" || typeof result[key] === "number" || (typeof result[key] === "string" && result[key].length <= 512))
            .map((key) => [key, result[key]])),
        },
      };
      if (!fits()) break;
    }
    evidence.actions.push(item);
    evidence.omitted_action_count -= 1;
    evidence.abbreviated_action_count += Number(abbreviated);
  }
  return evidence;
}

