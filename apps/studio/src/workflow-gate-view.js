import { userTaskStatus, userTaskStatusKeyFromRaw } from "./task-status-vocabulary.js";

export function workflowRunStatus(status) { return userTaskStatus(userTaskStatusKeyFromRaw(status)); }

export function gateCanRequestRevision(gate, dag) {
  return !gate.category && (dag?.nodes || []).some(node => node.node_id === gate.node_id && node.kind === "human_gate" && node.rework);
}

export function captureWorkflowGateDraft(target, drafts) {
  if (!target?.dataset?.gateField && !target?.dataset?.agentGateResponse && !target?.dataset?.gateJson) return false;
  const id = target?.dataset?.gateId || target?.dataset?.agentGateResponse;
  if (!id) return false;
  const draft = drafts[id] ||= {};
  if (target.dataset.gateField) (draft.fields ||= Object.create(null))[target.dataset.gateField] = target.type === "checkbox" ? target.checked : target.value;
  else draft[target.dataset.gateJson ? "$json" : "$feedback"] = target.value;
  return true;
}

export function readWorkflowGateResponse(gate, drafts, approved, decision = "") {
  if (decision === "abandon") return { decision };
  const draft = drafts[gate.gate_id] || {};
  if (!approved || gate.gate_type !== "input") return { feedback: draft.$feedback || "", decision: approved ? "approved" : "rejected" };
  const schema = gate.input_schema || {};
  const fields = Object.entries(schema.properties || {});
  if (!fields.length || draft.$json?.trim()) {
    const raw = String(draft.$json || draft.$feedback || "").trim();
    if (!raw) return {};
    if (!fields.length && schema.type !== "object") { try { return JSON.parse(raw); } catch { return { value: raw }; } }
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Enter a JSON object.");
    return value;
  }
  const result = Object.create(null);
  for (const [key, field] of fields) {
    const raw = draft.fields?.[key] ?? field.default;
    if (raw === undefined || raw === "") {
      if ((schema.required || []).includes(key)) throw new Error(`${field.title || key} is required.`);
      continue;
    }
    let value = raw;
    if (field.enum) { value = draft.fields?.[key] === undefined ? raw : JSON.parse(String(raw)); if (!field.enum.some(option => JSON.stringify(option) === JSON.stringify(value))) throw new Error(`Choose ${field.title || key}.`); }
    else if (["number", "integer"].includes(field.type)) {
      value = Number(raw);
      if (!Number.isFinite(value) || field.type === "integer" && !Number.isInteger(value) || field.minimum !== undefined && value < field.minimum || field.maximum !== undefined && value > field.maximum) throw new Error(`Enter a valid ${field.title || key}.`);
    } else if (["array", "object"].includes(field.type)) {
      value = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (field.type === "array" ? !Array.isArray(value) : !value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Enter a valid ${field.title || key}.`);
    } else if (field.type === "string") {
      if (field.minLength !== undefined && String(raw).length < field.minLength || field.maxLength !== undefined && String(raw).length > field.maxLength) throw new Error(`Check the length of ${field.title || key}.`);
      if (field.pattern && !new RegExp(field.pattern, "u").test(String(raw))) throw new Error(`Check ${field.title || key}.`);
    }
    result[key] = value;
  }
  return result;
}

export function renderWorkflowGate(gate, dag, { escapeHtml: e, saving = false, drafts = {}, taskControls = false }) {
  const id = e(gate.gate_id), draft = drafts[gate.gate_id] || {};
  const receipt = gate.category === "dispatch_receipt", revision = gateCanRequestRevision(gate, dag);
  const node = dag.nodes?.find(item => item.node_id === gate.node_id);
  const disabled = saving ? "disabled" : "";
  const action = taskControls ? "resolve-task-agent-dag-gate" : "resolve-agent-dag-gate";
  const approveAttrs = taskControls ? 'data-decision="continue"' : 'data-approved="true"';
  const rejectAttrs = taskControls ? 'data-decision="stop"' : 'data-approved="false"';
  const schema = gate.input_schema || {};
  const fields = gate.gate_type === "input" && !receipt ? Object.entries(schema.properties || {}) : [];
  const form = fields.map(([key, field]) => {
    const name = e(key), label = e(field.title || key), initial = field.default;
    const value = draft.fields?.[key] ?? (initial === undefined ? "" : field.enum || ["array", "object"].includes(field.type) ? JSON.stringify(initial) : initial);
    const attrs = `data-gate-id="${id}" data-gate-field="${name}" ${disabled}`;
    const required = (schema.required || []).includes(key);
    const control = field.enum ? `<select ${attrs}><option value="">Choose an option</option>${field.enum.map(option => `<option value="${e(JSON.stringify(option))}" ${String(value) === JSON.stringify(option) ? "selected" : ""}>${e(String(option))}</option>`).join("")}</select>`
      : field.type === "boolean" ? `<input type="checkbox" ${attrs} ${value === true ? "checked" : ""} />`
        : ["object", "array"].includes(field.type) ? `<textarea rows="3" ${attrs} placeholder="${e(field.type === "array" ? "[]" : "{}")}">${e(value)}</textarea>`
          : `<input ${attrs} type="${["number", "integer"].includes(field.type) ? "number" : "text"}" ${field.type === "integer" ? 'step="1"' : field.type === "number" ? 'step="any"' : ""} value="${e(value)}" />`;
    return `<label class="workflow-gate-field"><span>${label}${required ? " (required)" : ""}</span>${field.description ? `<small>${e(field.description)}</small>` : ""}${control}</label>`;
  }).join("");
  const feedback = `<label>${gate.gate_type === "input" ? "Your response" : "Feedback (optional)"}<textarea rows="2" data-agent-gate-response="${id}" ${disabled} placeholder="${gate.gate_type === "input" ? "Enter the requested information" : "Explain any changes you would like"}">${e(draft.$feedback || "")}</textarea></label>`;
  const inputs = receipt ? "" : fields.length ? `<div class="workflow-gate-fields">${form}</div><details ${draft.$json ? "open" : ""}><summary>Advanced: JSON response</summary><label>Response object<textarea rows="3" data-gate-id="${id}" data-gate-json="true" ${disabled}>${e(draft.$json || "")}</textarea></label></details>`
    : gate.gate_type === "input" ? feedback : `<details ${draft.$feedback ? "open" : ""}><summary>Add feedback</summary>${feedback}</details>`;
  const consequence = receipt ? "The outcome is unknown. Check what happened before abandoning this attempt; do not repeat an external action blindly."
    : revision ? "Request changes sends your feedback for review. Only the affected steps will be revised; approval continues the workflow."
      : `${gate.gate_type === "input" ? "Submitting this information" : "Approval"} continues this step. Rejecting stops this step without requesting a revision; completed work is kept.`;
  return `<article class="agent-gate-row" data-workflow-gate="${id}"><div><strong>${e(receipt ? "Previous attempt needs review" : gate.prompt)}</strong><small>${e(node?.name || "Workflow step")}</small><p>${e(consequence)}</p></div>${inputs}
    <div class="agent-gate-actions">${receipt ? `<button type="button" class="secondary danger-action" data-action="${action}" data-dag-id="${e(dag.dag_id)}" data-gate-id="${id}" data-approved="true" data-decision="abandon" ${disabled}>Abandon previous attempt</button>`
      : `<button type="button" class="secondary danger-action" data-action="${action}" data-dag-id="${e(dag.dag_id)}" data-gate-id="${id}" ${rejectAttrs} ${disabled}>${revision ? "Request changes" : "Reject step"}</button><button type="button" class="primary" data-action="${action}" data-dag-id="${e(dag.dag_id)}" data-gate-id="${id}" ${approveAttrs} ${disabled}>${saving ? "Submitting..." : gate.gate_type === "input" ? "Submit & continue" : "Approve & continue"}</button>`}</div>
    <details class="agent-dag-node-technical"><summary>Technical details</summary><small>${e(`${gate.gate_type} / ${gate.node_id}`)}</small></details></article>`;
}
