// Live phase + timers for a running sub-agent. Pure functions: callers pass
// `now` (ms) so the drawer ticker and tests share one implementation.

const TOOL_TYPES = new Set(["tool.started", "tool.waiting_approval", "tool.completed", "tool.failed"]);

export function formatClock(totalSeconds) {
  const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(rest).padStart(2, "0");
  return hours ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

function parseTime(value) {
  const time = Date.parse(value || "");
  return Number.isFinite(time) ? time : null;
}

export function agentRunLivePhase(events = [], { running = false } = {}) {
  const ordered = [...(Array.isArray(events) ? events : [])]
    .sort((left, right) => Number(left?.sequence || 0) - Number(right?.sequence || 0));
  const open = new Map(); // action key -> { name, waiting }
  let lastKind = "";
  let lastToolAt = null;
  let lastEventAt = null;
  let openCounter = 0;
  let progress = null; // latest agent.progress payload carrying a phase
  for (const event of ordered) {
    const at = parseTime(event.created_at);
    if (at !== null) lastEventAt = at;
    const type = String(event.type || "");
    const name = typeof event.payload?.tool_name === "string" ? event.payload.tool_name : "";
    const key = String(event.payload?.action_id || name || `anon-${openCounter}`);
    if (TOOL_TYPES.has(type)) {
      if (at !== null) lastToolAt = at;
      if (type === "tool.started") { open.set(key, { name, waiting: false }); openCounter += 1; lastKind = "tool"; }
      else if (type === "tool.waiting_approval") { open.set(key, { name, waiting: true }); lastKind = "tool"; }
      else { open.delete(key); lastKind = "tool_done"; }
    } else if (type === "agent.progress" && typeof event.payload?.phase === "string") {
      progress = event.payload;
    } else if (type === "agent.reasoning.delta") lastKind = "thinking";
    else if (type === "agent.message.delta") lastKind = "writing";
  }
  // A pause event is stale once the run is running again (budget extended).
  if (progress?.phase === "runtime_budget_paused" && !running) return { phase: "paused", tool_name: "", lastToolAt, lastEventAt };
  if (progress?.phase === "finalizing") {
    return { phase: "finalizing", tool_name: "", reason: String(progress.reason || ""), trigger: String(progress.trigger || ""), lastToolAt, lastEventAt };
  }
  const pending = [...open.values()];
  const waiting = pending.filter((entry) => entry.waiting).at(-1);
  if (waiting) return { phase: "waiting_approval", tool_name: waiting.name, lastToolAt, lastEventAt };
  if (pending.length) return { phase: "tool", tool_name: pending.at(-1).name, lastToolAt, lastEventAt };
  if (lastKind === "writing") return { phase: "writing", tool_name: "", lastToolAt, lastEventAt };
  if (lastKind === "thinking" || lastKind === "tool_done") return { phase: "thinking", tool_name: "", lastToolAt, lastEventAt };
  return { phase: "starting", tool_name: "", lastToolAt, lastEventAt };
}

const PHASE_LABELS = {
  tool: (name) => `调用工具 ${name || ""}…`.replace(/\s+…/, "…"),
  thinking: () => "思考中…",
  writing: () => "正在撰写结果…",
  waiting_approval: (name) => `等待审批${name ? ` ${name}` : ""}`,
  starting: () => "启动中…",
  finalizing: () => "收尾中…",
  paused: () => "运行预算已用完，等待你的决定",
};
const FINALIZING_REASON = "接近运行预算，正在基于已收集证据收尾";

export function agentRunLiveStatus(item = {}, now = Date.now()) {
  const phase = agentRunLivePhase(item.events, { running: String(item.status || "").toLowerCase() === "running" });
  const startedAt = parseTime(item.run_started_at);
  const elapsed = startedAt === null ? null : Math.max(0, Math.round((now - startedAt) / 1000));
  const budget = Number(item.runtime_budget_seconds) > 0 ? Number(item.runtime_budget_seconds) : null;
  const ratio = elapsed !== null && budget ? elapsed / budget : null;
  const budgetTone = ratio === null ? "neutral" : ratio >= 0.95 ? "danger" : ratio >= 0.8 ? "warn" : "info";
  const sinceTool = phase.lastToolAt === null ? null : Math.max(0, Math.round((now - phase.lastToolAt) / 1000));
  return {
    phase: phase.phase,
    phaseReason: phase.phase === "finalizing" ? FINALIZING_REASON : "",
    phaseLabel: PHASE_LABELS[phase.phase](phase.tool_name),
    toolName: phase.tool_name,
    elapsedSeconds: elapsed,
    elapsedLabel: elapsed === null ? "" : formatClock(elapsed),
    sinceToolSeconds: sinceTool,
    sinceToolLabel: sinceTool === null ? "" : formatClock(sinceTool),
    budgetSeconds: budget,
    budgetLabel: elapsed !== null && budget ? `${formatClock(elapsed)} / ${formatClock(budget)}` : "",
    budgetRatio: ratio,
    budgetTone,
  };
}

export function renderAgentRunLiveStatus(item, { now = Date.now(), escapeHtml = String } = {}) {
  const raw = String(item?.status || "").toLowerCase();
  let status = raw === "running" || (raw && !["completed", "failed", "cancelled", "skipped"].includes(raw)) ? agentRunLiveStatus(item, now) : null;
  // Outside "running" only a budget pause shows the strip.
  if (status && raw !== "running" && status.phase !== "paused") status = null;
  if (!status) return '<div class="agent-live-status" data-agent-live-status hidden></div>';
  if (status.phase === "paused") {
    const used = status.elapsedLabel ? `<span>已运行 <b>${escapeHtml(status.elapsedLabel)}</b></span>` : "";
    return `<div class="agent-live-status is-paused" data-agent-live-status role="status"><span class="agent-live-phase" data-phase="paused"><span class="status-dot warn" aria-hidden="true"></span>${escapeHtml(status.phaseLabel)}</span>${used}</div>`;
  }
  const parts = [`<span class="agent-live-phase" data-phase="${escapeHtml(status.phase)}"><span class="status-dot info agent-running-indicator" aria-hidden="true"></span>${escapeHtml(status.phaseLabel)}</span>`];
  if (status.phaseReason) parts.push(`<span class="agent-live-reason" data-agent-live-reason>${escapeHtml(status.phaseReason)}</span>`);
  if (status.elapsedLabel) parts.push(`<span>已运行 <b>${escapeHtml(status.elapsedLabel)}</b></span>`);
  if (status.sinceToolLabel) parts.push(`<span>距上次工具活动 <b>${escapeHtml(status.sinceToolLabel)}</b></span>`);
  if (status.budgetLabel) parts.push(`<span class="badge ${status.budgetTone}" data-agent-budget-tone="${status.budgetTone}" title="运行时间预算">预算 ${escapeHtml(status.budgetLabel)}</span>`);
  return `<div class="agent-live-status" data-agent-live-status role="status">${parts.join("")}</div>`;
}
