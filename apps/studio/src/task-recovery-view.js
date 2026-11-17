// Plain-language recovery surfaces for workflow steps and plans (docs/146
// U-04, U-05, U-23). Pure HTML-string builders; app.js supplies escapeHtml.
import { pendingAgentDagGateForStep } from "./task-workspace-model.js";

const UNREAD_TOPOLOGY_PREFIX = "Unsupported explicit topology statement: ";

export function conversationEvidenceWarningPresentation(contract) {
  const warnings = [...new Set((contract?.evidence_warnings || []).filter(warning => typeof warning === "string" && warning.trim()))];
  if (contract?.status !== "satisfied" || !warnings.length) return null;
  // Receipt warnings describe failed attempts; the provider records missing
  // final evidence separately. Tool success counts cannot establish verification.
  const attemptsOnly = warnings.every(warning => /^\w+: [\w.-]+\. The failed receipt is retained; it does not verify the requested facts\.$/u.test(warning));
  return {
    status: "completed", tone: attemptsOnly ? "info" : "warn",
    title: attemptsOnly ? "回复已生成，部分工具尝试失败" : "部分信息尚未核实",
    detail: attemptsOnly ? "具体失败原因可展开工具记录查看。" : "现有来源不足以核实部分信息，请结合回复中的说明和来源确认，或稍后重试。",
    successful: (contract.successful_action_ids || []).length,
    failed: (contract.failed_action_ids || []).length,
    warnings,
  };
}

export function renderConversationCompletionMarkup(presentation, escapeHtml, isActionLoading) {
  if (!presentation) return "";
  const evidence = [
    presentation.successful ? `${presentation.successful} completed step${presentation.successful === 1 ? "" : "s"}` : "",
    presentation.failed ? `${presentation.failed} failed step${presentation.failed === 1 ? "" : "s"}` : "",
  ].filter(Boolean).join(" / ");
  const diagnostics = presentation.warnings
    ? `<details class="conversation-completion-diagnostics"><summary>查看执行详情</summary><small>${escapeHtml(`工具调用：${presentation.successful} 次成功，${presentation.failed} 次失败`)}</small>${presentation.warnings.map(warning => `<small>${escapeHtml(warning)}</small>`).join("")}</details>`
    : evidence ? `<small class="conversation-completion-evidence">${escapeHtml(evidence)}; progress is saved</small>` : "";
  return `<aside class="conversation-completion-notice ${escapeHtml(presentation.tone)}" role="status">
    <span class="status-dot ${escapeHtml(presentation.tone)}"></span>
    <span><strong>${escapeHtml(presentation.title)}</strong><small>${escapeHtml(presentation.detail)}</small>${diagnostics}${presentation.resumeDagId ? `<button type="button" class="secondary conversation-completion-action" data-action="resume-task-agents" data-dag-id="${escapeHtml(presentation.resumeDagId)}" ${isActionLoading("task-agent-dag-resume", presentation.resumeDagId) ? "disabled" : ""}>Resume Agents</button>` : ""}${presentation.summaryDagId ? `<button type="button" class="secondary conversation-completion-action" data-action="retry-task-summary" data-dag-id="${escapeHtml(presentation.summaryDagId)}" ${isActionLoading("task-agent-dag-summary", presentation.summaryDagId) ? "disabled" : ""}>Retry final summary</button>` : ""}</span>
  </aside>`;
}

export function renderTaskDagControl(dag, saving, escapeHtml) {
  if (!["running", "paused"].includes(dag?.status)) return "";
  const paused = dag.status === "paused";
  return `<button type="button" class="secondary compact-button" data-action="${paused ? "resume" : "pause"}-agent-dag" data-dag-id="${escapeHtml(dag.dag_id)}" ${saving ? "disabled" : ""}>${paused ? "Resume Agents" : "Pause Agents"}</button>`;
}

/** Buttons for a recovery gate, from the choices the gate itself offers. */
export function renderRecoveryGateMarkup(step, dagId, escapeHtml) {
  const choices = Array.isArray(step?.gate_choices) ? step.gate_choices : [];
  if (step?.status !== "waiting_human" || !step.gate_id || !choices.length) return "";
  return `<div class="task-guide-gate-actions is-recovery" data-task-gate="${escapeHtml(step.gate_id)}"><small>${escapeHtml(step.gate_prompt || "This step needs your decision.")}</small>${retryFeedbackField(step.gate_id, choices, escapeHtml)}<div>${choices.map((choice) => `<button type="button" class="${buttonClass(choice.tone)} compact-button" data-action="resolve-task-agent-dag-gate" data-dag-id="${escapeHtml(dagId)}" data-gate-id="${escapeHtml(step.gate_id)}" data-decision="${escapeHtml(choice.decision)}">${escapeHtml(choice.label)}</button>`).join("")}</div></div>`;
}

/** A short status note while a step waits for its automatic retry. */
export function renderAutomaticRetryNote(step, escapeHtml) {
  const retry = step?.automatic_retry;
  if (!retry || step.status === "waiting_human") return "";
  const when = retry.seconds > 0 ? ` in about ${retry.seconds}s` : "";
  const text = retry.reason === "provider_interrupted"
    ? `The model service did not respond. Retrying automatically${when} (try ${retry.attempt + 1}).`
    : `Retrying automatically${when}.`;
  return `<div class="task-guide-retry-note" role="status"><small>${escapeHtml(text)}</small></div>`;
}

/**
 * Plan warnings. Sentences the topology parser could not read are a note for
 * the reviewer ("check these"), not a defect of the plan.
 */
export function renderProposalWarningsMarkup(warnings, escapeHtml) {
  const all = (Array.isArray(warnings) ? warnings : []).map(String);
  const unread = all.filter((warning) => warning.startsWith(UNREAD_TOPOLOGY_PREFIX))
    .map((warning) => warning.slice(UNREAD_TOPOLOGY_PREFIX.length));
  const defects = all.filter((warning) => !warning.startsWith(UNREAD_TOPOLOGY_PREFIX));
  const list = (items) => `<ul>${items.slice(0, 6).map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`;
  return [
    defects.length ? `<div class="alert warn inline-alert proposal-integrity-warning" role="alert"><strong>Plan needs attention</strong>${list(defects)}</div>` : "",
    unread.length ? `<div class="alert info inline-alert proposal-unread-statements"><strong>Check these parts of your request</strong><p>My Mate could not map these sentences to steps automatically. Make sure the plan covers them before you approve.</p>${list(unread)}</div>` : "",
  ].join("");
}

const GROUP_LABELS = { continue: "Retry all", stop: "Stop all" };
const recoveryChoices = (step) => (Array.isArray(step?.gate_choices) ? step.gate_choices : []);
const buttonClass = (tone) => tone === "primary" ? "primary" : tone === "danger" ? "secondary danger-action" : "secondary";

function retryFeedbackField(gateIds, choices, escapeHtml) {
  return choices.some(choice => choice.decision === "continue")
    ? `<label><span>Additional context for retry (optional)</span><textarea rows="3" data-task-gate-response="${escapeHtml(gateIds)}" placeholder="Add new sources, missing evidence, or corrected input"></textarea></label>` : "";
}

/**
 * Recovery gates of the same workflow that wait at the same time with the same
 * choices. Two or more of them get one decision box instead of one per step
 * (docs/146 U-23).
 */
export function recoveryGateGroups(steps = []) {
  const groups = new Map();
  for (const step of steps) {
    if (step?.status !== "waiting_human" || !step.gate_id || !recoveryChoices(step).length) continue;
    const key = `${step.dag_id || ""}|${recoveryChoices(step).map((choice) => choice.decision).join(",")}`;
    groups.set(key, [...(groups.get(key) || []), step]);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

/** One decision for several stopped steps; the buttons resolve every gate in the group. */
export function renderRecoveryGateGroupMarkup(group, dagId, escapeHtml) {
  if (!Array.isArray(group) || group.length < 2) return "";
  const gateIds = group.map((step) => step.gate_id).join(",");
  const prompts = [...new Set(group.map((step) => String(step.gate_prompt || "")).filter(Boolean))];
  // One shared reason reads for each step; mixed reasons get a general line.
  const prompt = prompts.length === 1
    ? prompts[0].replace(/^This step\b/u, "Each of these steps")
    : "These steps stopped before they finished. Retry them, keep what they have so far, or stop them.";
  const workflowId = group[0].dag_id || dagId;
  return `<div class="task-guide-gate-actions is-recovery is-group" data-task-gate="${escapeHtml(group[0].gate_id)}"><strong>${escapeHtml(`${group.length} steps need your decision`)}</strong><small>${escapeHtml(prompt)}</small><ul>${group.map((step) => `<li>${escapeHtml(step.title || step.step_id || "Step")}</li>`).join("")}</ul>${retryFeedbackField(gateIds, recoveryChoices(group[0]), escapeHtml)}<div>${recoveryChoices(group[0]).map((choice) => `<button type="button" class="${buttonClass(choice.tone)} compact-button" data-action="resolve-task-agent-dag-gate" data-dag-id="${escapeHtml(workflowId)}" data-gate-id="${escapeHtml(gateIds)}" data-decision="${escapeHtml(choice.decision)}">${escapeHtml(GROUP_LABELS[choice.decision] || choice.label)}</button>`).join("")}</div></div>`;
}

/**
 * A stopped Agent's conversation card: the plain reason as its line, the
 * Agent's own last output kept for "show more" (docs/146 U-23).
 */
export function agentActivityStopNote(detail, content = {}) {
  const prompt = String(pendingAgentDagGateForStep(detail, content.node_id || "", content.agent_dag_id || "")?.prompt || "");
  if (!prompt) return null;
  const output = String(content.summary || content.text || "").trim();
  return { summary: prompt, output: output && output !== prompt ? output : "" };
}
