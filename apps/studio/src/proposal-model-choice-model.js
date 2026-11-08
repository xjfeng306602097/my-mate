// Review plan: choose which model a single step runs on.
//
// A step's model is only sent to the server when the person actually picked one.
// Echoing every step's current route back on each save would make the server
// treat inherited steps as pinned to whatever they happened to resolve to.

function escapeHtml(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

const SEPARATOR = "|";

/** One value for a connection + model pair. encodeURIComponent never emits "|", so it cannot clash with a model name. */
export function encodeModelRoute(connectionId, model) {
  return `${encodeURIComponent(connectionId)}${SEPARATOR}${encodeURIComponent(model)}`;
}

export function decodeModelRoute(value) {
  const text = String(value ?? "");
  const at = text.indexOf(SEPARATOR);
  if (at < 0) return null;
  try {
    const provider = decodeURIComponent(text.slice(0, at));
    const model = decodeURIComponent(text.slice(at + 1));
    return provider && model ? { provider, model } : null;
  } catch {
    return null;
  }
}

/** The step's override after the select changes. An empty value means "keep what the plan has". */
export function applyModelRouteSelection(override = {}, value) {
  const route = decodeModelRoute(value);
  if (!route) return { ...override, modelChosen: false };
  return { ...override, provider: route.provider, model: route.model, modelChosen: true };
}

/** What a save sends for this step: the picked model, or nothing so the plan keeps its own. */
export function assignmentModelRoute(draft) {
  return draft?.modelChosen === true && draft.model
    ? { provider: draft.provider || null, model: draft.model }
    : { provider: null, model: null };
}

function currentLabel(draft, connections) {
  if (!draft.model) return "Task model (inherited)";
  const connection = draft.provider ? connections.find((item) => item.connection_id === draft.provider) : null;
  return `${draft.model}${draft.provider ? ` · ${connection?.name || draft.provider}` : ""}`;
}

/**
 * Whether a step's model may be changed. An Agent whose model is pinned only
 * accepts that exact model, so offering a different one just fails when the
 * plan is confirmed. A step whose Agent cannot be found, or that runs on an
 * Agent made for this task, is treated as fixed too: nothing says it is free.
 */
export function stepModelChange({ agentOption = null, taskScoped = false } = {}) {
  if (taskScoped) return { allowed: false, reason: "This step uses an Agent made for this task, which keeps its own model." };
  const policy = agentOption?.version?.model_policy;
  if (!agentOption || !policy) return { allowed: false, reason: "This step's Agent could not be checked, so its model is left as planned." };
  const pinned = policy.routing_mode === "pinned"
    || (!policy.routing_mode && (policy.provider_connection_id || policy.model) && policy.allow_runtime_override === false);
  return pinned
    ? { allowed: false, reason: "This Agent is set to always use its own model. Choose a different Agent to use another model." }
    : { allowed: true, reason: "" };
}

/** "Change model" for one step. `targets` are the verified { connection, model } pairs the person can use. */
export function renderModelChoice({ draft, targets = [], connections = [], change = { allowed: true, reason: "" } }) {
  if (!change.allowed) return change.reason ? `<p class="proposal-model-fixed"><small>${escapeHtml(change.reason)}</small></p>` : "";
  if (!Array.isArray(targets) || !targets.length) return "";
  const chosen = draft.modelChosen === true && draft.model ? encodeModelRoute(draft.provider || "", draft.model) : "";
  const keep = `<option value="" ${chosen ? "" : "selected"}>${escapeHtml(chosen ? "Keep the plan's model" : `Keep current (${currentLabel(draft, connections)})`)}</option>`;
  const options = targets.map((target) => {
    const value = encodeModelRoute(target.connection.connection_id, target.model);
    return `<option value="${escapeHtml(value)}" ${value === chosen ? "selected" : ""}>${escapeHtml(`${target.model} · ${target.connection.name || target.connection.connection_id}`)}</option>`;
  }).join("");
  return `<details class="proposal-model-choice"><summary>Change model</summary><label class="proposal-agent-assignment"><span class="visually-hidden">Model for ${escapeHtml(draft.name || draft.key)}</span><select data-field="proposal.model_route" data-key="${escapeHtml(draft.key)}">${keep}${options}</select></label></details>`;
}
