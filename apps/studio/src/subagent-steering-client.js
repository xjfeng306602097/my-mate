/** Mid-flight Sub-Agent steering client helpers & target selection. */

const TERMINAL_TASK_STATUSES = new Set(["completed", "cancelled", "skipped"]);
const CONTROL_NODE_KINDS = new Set([
  "end",
  "condition",
  "branch",
  "join",
  "combine",
  "wait",
  "human_gate",
  "approval",
  "human_input",
  "fanout",
  "foreach",
]);

function normalizeLineList(raw, maxItems = 12) {
  if (typeof raw !== "string") return [];
  const seen = new Set();
  const out = [];
  for (const part of raw.split(/\r?\n/u)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeUrlList(raw, maxItems = 12) {
  if (typeof raw !== "string") return [];
  const seen = new Set();
  const out = [];
  for (const part of raw.split(/[\r\n,\s]+/u)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    } catch {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeWorkspacePathList(paths, maxItems = 16) {
  const source = Array.isArray(paths)
    ? paths
    : typeof paths === "string"
      ? paths.split(/[\r\n,]+/u)
      : [];
  const seen = new Set();
  const out = [];
  for (const raw of source) {
    if (typeof raw !== "string") continue;
    const normalized = raw.trim().replace(/\\/gu, "/").replace(/^\/+/u, "");
    if (!normalized || normalized.split("/").includes("..") || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function buildSteeringContextPayload({
  focusOverride = "",
  notesText = "",
  urlsText = "",
  workspacePaths = [],
} = {}) {
  const focus = typeof focusOverride === "string" ? focusOverride.trim().slice(0, 2000) : "";
  const notes = normalizeLineList(notesText, 12);
  const referenceUrls = normalizeUrlList(urlsText, 12);
  const paths = normalizeWorkspacePathList(workspacePaths, 16);
  if (!focus && !notes.length && !referenceUrls.length && !paths.length) return null;
  return {
    ...(focus ? { focus_override: focus } : {}),
    ...(notes.length ? { notes } : {}),
    ...(referenceUrls.length ? { reference_urls: referenceUrls } : {}),
    ...(paths.length ? { workspace_paths: paths } : {}),
  };
}

export function isSteerableDelegation(item, detail = {}) {
  if (!item || !item.dag_id || !item.task_id) return false;
  if (item.steering && typeof item.steering.can_steer === "boolean") {
    return item.steering.can_steer;
  }
  const dagStatus = String(detail?.agent_dag?.status || "").toLowerCase();
  if (dagStatus === "completed" || dagStatus === "cancelled") return false;
  const status = String(item.status || "").toLowerCase();
  if (TERMINAL_TASK_STATUSES.has(status)) return false;
  const node = (detail?.agent_dag?.nodes || []).find((candidate) => candidate.node_id === item.node_id);
  const kind = String(node?.kind || "").toLowerCase();
  if (kind && CONTROL_NODE_KINDS.has(kind)) return false;
  const hasPendingGate = (detail?.agent_dag_gates || []).some(
    (gate) => gate?.dag_id === item.dag_id && gate?.node_id === item.node_id && gate?.status === "pending",
  );
  return !hasPendingGate;
}

export function unfinishedSteerableDelegations(detail = {}) {
  const delegations = Array.isArray(detail?.agent_delegations) ? detail.agent_delegations : [];
  return delegations.filter((item) => isSteerableDelegation(item, detail));
}

export function canInterruptDelegation(item) {
  if (!item) return false;
  if (item.steering && typeof item.steering.can_interrupt === "boolean") {
    return item.steering.can_interrupt;
  }
  const status = String(item.status || "").toLowerCase();
  return status === "running" || status === "accepted" || status === "working";
}

export function canPauseDelegation(item) {
  if (!item) return false;
  if (item.steering && typeof item.steering.can_pause === "boolean") {
    return item.steering.can_pause;
  }
  const status = String(item.status || "").toLowerCase();
  return status === "queued" || status === "accepted" || status === "running" || status === "working";
}

export async function steerSubagentTask({
  request,
  dagId,
  taskId,
  instruction,
  mode = "next_round",
  context = null,
  reason = "",
}) {
  const trimmed = String(instruction || "").trim();
  if (!trimmed) throw new Error("请输入引导内容（Steering prompt）。");
  return request(
    `/api/agent-dags/${encodeURIComponent(dagId)}/tasks/${encodeURIComponent(taskId)}/steer`,
    {
      method: "POST",
      headers: { "x-request-id": crypto.randomUUID() },
      body: JSON.stringify({
        instruction: trimmed,
        mode: mode === "interrupt_now" ? "interrupt_now" : "next_round",
        ...(context ? { context } : {}),
        ...(reason ? { reason } : {}),
      }),
    },
  );
}

export async function interruptSubagentTask({
  request,
  dagId,
  taskId,
  mode = "pause",
  reason = "",
}) {
  return request(
    `/api/agent-dags/${encodeURIComponent(dagId)}/tasks/${encodeURIComponent(taskId)}/interrupt`,
    {
      method: "POST",
      headers: { "x-request-id": crypto.randomUUID() },
      body: JSON.stringify({
        mode: mode === "cancel" ? "cancel" : "pause",
        ...(reason ? { reason } : {}),
      }),
    },
  );
}
