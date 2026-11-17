// Task page layout (docs/146 U-03 follow-up): the conversation owns the main
// column; "Next step" details and activity live in the right-hand Task panel
// as collapsible sections. Progress and the action the Task is waiting for
// float over the conversation (task-progress-float.js).

const ACTION_PHASES = new Set(["decision", "recovery", "verification", "paused"]);

/** True when the Task is waiting on the user (not just reporting progress). */
export function taskNeedsUserAction(guidance, detail = {}, experience = {}) {
  if (!guidance || guidance.hidden) return false;
  if (ACTION_PHASES.has(guidance.phase)) return true;
  if ((detail?.pending_approvals || []).length) return true;
  return experience?.autopilot?.pending_gate === "workspace_authorization" ||
    detail?.session?.metadata?.pending_gate === "workspace_authorization";
}

/** The "Next step" section at the top of the Task panel. */
export function renderNextStepSection({ guidance, body, open, defaultOpen = open, label = "Next step", showStatus = true }, escapeHtml) {
  if (!body) return "";
  const badge = showStatus && guidance?.statusLabel
    ? `<span class="badge ${escapeHtml(guidance.tone || "neutral")}">${escapeHtml(guidance.statusLabel)}</span>`
    : "";
  return `<details class="task-panel-section task-next-step-section" data-task-panel-section="next" data-default-open="${defaultOpen ? "true" : "false"}" ${open ? "open" : ""}><summary><span class="task-panel-section-title">${escapeHtml(label)}</span>${badge}</summary><div class="task-panel-section-body">${body}</div></details>`;
}

/**
 * The user's choice for the Next step section, from a toggle event. A details
 * element rendered open fires "toggle" by itself, so a state equal to the
 * default is not a choice and returns null (follow the Task again).
 */
export function nextStepToggleChoice(element) {
  const defaultOpen = element?.dataset?.defaultOpen === "true";
  return element?.open === defaultOpen ? null : Boolean(element?.open);
}

/**
 * One-line plain text for an Agent's result preview in the conversation. The
 * raw result is Markdown; showing "## 对比结论 | 维度 | ..." as text was noise.
 */
export function markdownPreviewText(value) {
  return String(value || "")
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|?)+[ \t]*$/gmu, "")
    .replace(/^[ \t]*#{1,6}[ \t]+/gmu, "")
    .replace(/^[ \t]*>[ \t]?/gmu, "")
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gmu, "")
    .replace(/\*\*|__|`/gu, "")
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gmu, (_, cells) => cells.split("|").map((cell) => cell.trim()).filter(Boolean).join(" · "))
    .replace(/\s+/gu, " ")
    .trim();
}
