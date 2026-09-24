// Plain-language recovery surfaces for workflow steps and plans (docs/146
// U-04, U-05). Pure HTML-string builders; app.js supplies escapeHtml.

const UNREAD_TOPOLOGY_PREFIX = "Unsupported explicit topology statement: ";

/** Buttons for a recovery gate, from the choices the gate itself offers. */
export function renderRecoveryGateMarkup(step, dagId, escapeHtml) {
  const choices = Array.isArray(step?.gate_choices) ? step.gate_choices : [];
  if (step?.status !== "waiting_human" || !step.gate_id || !choices.length) return "";
  const buttonClass = (tone) => tone === "primary" ? "primary" : tone === "danger" ? "secondary danger-action" : "secondary";
  return `<div class="task-guide-gate-actions is-recovery" data-task-gate="${escapeHtml(step.gate_id)}"><small>${escapeHtml(step.gate_prompt || "This step needs your decision.")}</small><div>${choices.map((choice) => `<button type="button" class="${buttonClass(choice.tone)} compact-button" data-action="resolve-task-agent-dag-gate" data-dag-id="${escapeHtml(dagId)}" data-gate-id="${escapeHtml(step.gate_id)}" data-decision="${escapeHtml(choice.decision)}">${escapeHtml(choice.label)}</button>`).join("")}</div></div>`;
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
