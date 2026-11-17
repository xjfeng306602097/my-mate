// Live response stream for a Sub Agent's own task view.
//
// A DAG-driven child turn never produces `conversation.*` events on its child
// Session; its deltas, reasoning progress and tool activity are recorded as
// AgentRun events. This module replays that durable log and follows the
// AgentRun SSE stream so the child task view can show the running response
// instead of staying empty until the final message is persisted.

import { renderAgentRunLiveStatus } from "./agent-run-live-status.js";

const SETTLED_SESSION_STATUSES = new Set(["completed", "failed", "cancelled", "waiting_human"]);
const TERMINAL_EVENT_TYPES = new Set(["agent.completed", "agent.failed", "agent.cancelled"]);
const TOOL_EVENT_STATUS = {
  "tool.started": "running",
  "tool.waiting_approval": "waiting",
  "tool.completed": "succeeded",
  "tool.failed": "failed",
};
const TOOL_TONES = { running: "info", waiting: "warn", succeeded: "success", failed: "danger" };
const MAX_EVENTS = 4000;
const BACKLOG_PAGE_SIZE = 500;
const MAX_BACKLOG_PAGES = 40;

function orderedEvents(events) {
  return [...(Array.isArray(events) ? events : [])]
    .sort((left, right) => Number(left?.sequence || 0) - Number(right?.sequence || 0));
}

export function mergeSubAgentRunEvents(current = [], incoming = [], limit = MAX_EVENTS) {
  if (incoming.length === 1 && Number(incoming[0]?.sequence) > Number(current.at(-1)?.sequence || 0)) {
    return [...current, incoming[0]].slice(-limit);
  }
  const merged = new Map();
  for (const event of [...current, ...incoming]) {
    const key = event?.event_id || (event?.sequence ? `${event.sequence}:${event.type || ""}` : "");
    if (key) merged.set(key, event);
  }
  return orderedEvents([...merged.values()]).slice(-limit);
}

/**
 * Projects AgentRun events into the chronological pieces of a running reply:
 * streamed text, tool calls (one entry per action, updated in place) and
 * progress notes. Reasoning text never reaches Studio; only its latest
 * progress summary is kept.
 */
export function subAgentLiveSegments(events = []) {
  const segments = [];
  const tools = new Map();
  let reasoningProgress = "";
  let startedAt = "";
  for (const event of orderedEvents(events)) {
    const type = String(event?.type || "");
    const payload = event?.payload && typeof event.payload === "object" ? event.payload : {};
    if (type === "agent.started") {
      startedAt = event.created_at || startedAt;
    } else if (type === "agent.message.delta" && typeof payload.text === "string" && payload.text) {
      const last = segments.at(-1);
      if (last?.kind === "text") last.text += payload.text;
      else segments.push({ kind: "text", text: payload.text, sequence: Number(event.sequence || 0) });
    } else if (type === "agent.reasoning.delta") {
      if (typeof payload.progress === "string" && payload.progress.trim()) reasoningProgress = payload.progress.trim();
    } else if (type in TOOL_EVENT_STATUS) {
      const key = String(payload.action_id || "");
      const existing = key ? tools.get(key) : null;
      const update = {
        status: TOOL_EVENT_STATUS[type],
        summary: String(event.summary || "").trim(),
        toolName: typeof payload.tool_name === "string" ? payload.tool_name : "",
      };
      if (existing) Object.assign(existing, update, { toolName: update.toolName || existing.toolName });
      else {
        const segment = { kind: "tool", sequence: Number(event.sequence || 0), created_at: event.created_at || "", ...update };
        if (key) tools.set(key, segment);
        segments.push(segment);
      }
    } else if (type === "agent.progress" && typeof event.summary === "string" && event.summary.trim()) {
      segments.push({ kind: "progress", text: event.summary.trim(), sequence: Number(event.sequence || 0), created_at: event.created_at || "" });
    }
  }
  return { segments, reasoningProgress, startedAt };
}

const liveBlockCache = new WeakMap();

export function subAgentLiveBlocks(live, {
  escapeHtml = String,
  renderMarkdown = null,
  agentName = "Agent",
  model = "",
  reasoningOpen = true,
  now = Date.now(),
} = {}) {
  if (!live?.runId) return { statusHtml: "", reasoningText: "", noticeHtml: "", blocks: [] };
  const { segments, reasoningProgress, startedAt } = subAgentLiveSegments(live.events);
  const statusStrip = renderAgentRunLiveStatus(
    { status: "running", events: live.events, run_started_at: startedAt || null },
    { escapeHtml, now },
  );
  const renderText = renderMarkdown || escapeHtml;
  const previous = liveBlockCache.get(live);
  const cache = new Map();
  const blocks = [];
  const addBlock = (key, signature, render) => {
    const old = previous?.renderMarkdown === renderMarkdown && previous?.escapeHtml === escapeHtml ? previous.blocks.get(key) : null;
    const block = old?.signature === signature ? old : { key, signature, html: render(), revision: (previous?.blocks.get(key)?.revision || 0) + 1 };
    cache.set(key, block);
    blocks.push(block);
  };
  let activity = [];
  let activitySequence = 0;
  const flushActivity = () => {
    if (!activity.length) return;
    const html = `<div class="agent-activity-timeline" data-subagent-live-activity>${activity.join("")}</div>`;
    addBlock(`activity:${activitySequence}`, html, () => html);
    activity = [];
  };
  segments.forEach((segment, index) => {
    if (segment.kind === "text") {
      flushActivity();
      const streaming = index === segments.length - 1;
      addBlock(`text:${segment.sequence}`, JSON.stringify([segment.text, streaming]), () => `<div class="conversation-stream-body"><div class="conversation-markdown" data-conversation-search-text data-subagent-live-text>${renderText(segment.text)}</div>${streaming ? '<span class="conversation-stream-caret" aria-hidden="true"></span>' : ""}</div>`);
      return;
    }
    if (!activity.length) activitySequence = segment.sequence;
    if (segment.kind === "tool") {
      const tone = TOOL_TONES[segment.status] || "info";
      const running = segment.status === "running";
      activity.push(`<article class="agent-activity-event ${tone} ${running ? "is-running" : ""}" data-subagent-live-tool="${escapeHtml(segment.status)}">
        <span class="status-dot ${tone} ${running ? "agent-running-indicator" : ""}" aria-hidden="true"></span>
        <div><header><strong>${escapeHtml(segment.summary || segment.toolName || "Tool activity")}</strong></header>${segment.toolName ? `<small>${escapeHtml(segment.toolName)}</small>` : ""}</div>
      </article>`);
      return;
    }
    activity.push(`<article class="agent-activity-event info"><span class="status-dot info" aria-hidden="true"></span><div><p>${escapeHtml(segment.text)}</p></div></article>`);
  });
  flushActivity();
  const notice = live.status === "error"
    ? `<small class="muted" data-subagent-live-notice>${escapeHtml(live.error || "Agent activity stream is reconnecting.")}</small>`
    : live.status === "loading" && !segments.length
      ? '<small class="muted" data-subagent-live-notice>Loading the running response...</small>'
      : "";
  liveBlockCache.set(live, { renderMarkdown, escapeHtml, blocks: cache });
  return { statusHtml: statusStrip, reasoningText: reasoningProgress, noticeHtml: notice, blocks };
}

export function renderSubAgentLiveRun(live, options = {}) {
  if (!live?.runId) return "";
  const { escapeHtml = String, agentName = "Agent", model = "", reasoningOpen = true } = options;
  const { statusHtml, reasoningText, noticeHtml, blocks } = subAgentLiveBlocks(live, options);
  const reasoning = `<details class="conversation-reasoning-progress" data-subagent-live-reasoning ${reasoningOpen ? "open" : ""} ${reasoningText ? "" : "hidden"}><summary><span class="status-dot info agent-running-indicator" aria-hidden="true"></span><span>Thinking progress</span><span class="conversation-action-receipt-chevron" aria-hidden="true">&#8250;</span></summary><p>${escapeHtml(reasoningText)}</p></details>`;
  return `<article class="orchestrator-message orchestrator streaming" data-conversation-search-item data-subagent-live-run="${escapeHtml(live.runId)}" aria-busy="true"><header><span>${escapeHtml(agentName || "Agent")}</span><small class="conversation-source provider">${escapeHtml(model || "Running")}</small></header>${statusHtml}${reasoning}<div data-subagent-live-blocks>${blocks.map(block => `<div data-subagent-live-block="${escapeHtml(block.key)}" data-subagent-live-revision="${block.revision}">${block.html}</div>`).join("")}</div><div data-subagent-live-notice-container>${noticeHtml}</div></article>`;
}

/** Preserve unchanged reply blocks, selection and disclosure state. */
export function patchSubAgentLiveRun(node, live, options, hydrate = () => {}) {
  const model = subAgentLiveBlocks(live, options);
  const reasoning = node.querySelector("[data-subagent-live-reasoning]");
  const container = node.querySelector("[data-subagent-live-blocks]");
  if (!container) return false;
  model.blocks.forEach((block, index) => {
    let element = container.children[index];
    if (!element || element.dataset.subagentLiveBlock !== block.key) {
      const replacement = node.ownerDocument.createElement("div");
      replacement.dataset.subagentLiveBlock = block.key;
      if (element) element.replaceWith(replacement);
      else container.append(replacement);
      element = replacement;
    }
    if (element.dataset.subagentLiveRevision !== String(block.revision)) {
      element.innerHTML = block.html;
      element.dataset.subagentLiveRevision = String(block.revision);
      hydrate(element);
    }
  });
  while (container.children.length > model.blocks.length) container.lastElementChild.remove();
  const status = node.querySelector("[data-agent-live-status]");
  if (status) status.outerHTML = model.statusHtml;
  if (reasoning) {
    reasoning.hidden = !model.reasoningText;
    const text = reasoning.querySelector("p");
    if (text && text.textContent !== model.reasoningText) text.textContent = model.reasoningText;
  }
  const notice = node.querySelector("[data-subagent-live-notice-container]");
  if (notice && notice.innerHTML !== model.noticeHtml) notice.innerHTML = model.noticeHtml;
  return true;
}

export function createSubAgentRunStreamController(dependencies = {}) {
  const { getSession, request, onUpdate, onTerminal } = dependencies;
  const createEventSource = dependencies.createEventSource || ((url) => new EventSource(url));
  let live = null;
  let source = null;
  let generation = 0;
  let tickTimer = null;
  const setIntervalFn = dependencies.setInterval || ((fn, ms) => globalThis.setInterval(fn, ms));
  const clearIntervalFn = dependencies.clearInterval || ((id) => globalThis.clearInterval(id));
  function stopTicker() {
    if (tickTimer !== null) clearIntervalFn(tickTimer);
    tickTimer = null;
  }
  function ensureTicker() {
    if (tickTimer !== null || typeof dependencies.onTick !== "function") return;
    tickTimer = setIntervalFn(() => {
      if (!current() || target()?.sessionId !== live.sessionId || target()?.runId !== live.runId) { stopTicker(); return; }
      dependencies.onTick(live);
    }, 1000);
  }

  function notify() {
    if (typeof onUpdate === "function") onUpdate(live);
  }

  function target() {
    const session = typeof getSession === "function" ? getSession() : null;
    const metadata = session?.metadata && typeof session.metadata === "object" ? session.metadata : {};
    const runId = String(metadata.parent_agent_run_id || "");
    if (!session?.session_id || metadata.subagent !== true || !runId) return null;
    if (SETTLED_SESSION_STATUSES.has(String(session.status || "").toLowerCase())) return null;
    return { sessionId: String(session.session_id), runId };
  }

  function closeSource() {
    if (source) source.close();
    source = null;
  }

  function stop() {
    generation += 1;
    stopTicker();
    closeSource();
    live = null;
  }

  function finish(current) {
    stopTicker();
    closeSource();
    current.status = "terminal";
    // The host reloads the durable reply before it repaints, so the last
    // streamed frame stays visible instead of flashing an empty feed.
    if (typeof onTerminal === "function") onTerminal({ sessionId: current.sessionId, runId: current.runId });
    else notify();
  }

  function openSource(current, mine) {
    const afterSequence = Number(current.events.at(-1)?.sequence || 0);
    const stream = createEventSource(
      `/api/agent-runs/${encodeURIComponent(current.runId)}/events/stream?after_sequence=${encodeURIComponent(String(afterSequence))}`,
    );
    source = stream;
    const isCurrent = () => mine === generation && source === stream && live === current;
    stream.addEventListener("open", () => {
      if (!isCurrent()) return;
      current.status = "open";
      current.error = "";
      notify();
    });
    stream.addEventListener("agent.event", (message) => {
      if (!isCurrent()) return;
      let event;
      try { event = JSON.parse(message.data); } catch { return; }
      if (event?.agent_run_id !== current.runId) return;
      current.events = mergeSubAgentRunEvents(current.events, [event]);
      if (TERMINAL_EVENT_TYPES.has(String(event.type || ""))) finish(current);
      else notify();
    });
    stream.addEventListener("error", () => {
      if (!isCurrent()) return;
      // EventSource reconnects by itself and resumes from Last-Event-ID.
      current.status = "error";
      current.error = "Agent activity stream is reconnecting.";
      notify();
    });
  }

  async function start(current, mine) {
    let cursor = 0;
    try {
      for (let page = 0; page < MAX_BACKLOG_PAGES; page += 1) {
        const result = await request(
          `/api/agent-runs/${encodeURIComponent(current.runId)}/events?limit=${BACKLOG_PAGE_SIZE}&after_sequence=${encodeURIComponent(String(cursor))}`,
        );
        if (mine !== generation || live !== current) return;
        current.events = mergeSubAgentRunEvents(current.events, Array.isArray(result?.items) ? result.items : []);
        const next = Number(result?.next_after_sequence || 0);
        if (result?.has_more !== true || next <= cursor) break;
        cursor = next;
      }
    } catch {
      // The SSE stream replays whatever the backlog request could not load.
      if (mine !== generation || live !== current) return;
    }
    // A reattached run keeps earlier terminal events in its log, so only the
    // newest event decides whether the run has already ended.
    if (TERMINAL_EVENT_TYPES.has(String(current.events.at(-1)?.type || ""))) {
      finish(current);
      return;
    }
    notify();
    openSource(current, mine);
  }

  /** Idempotent: call after every workspace load or render. */
  function sync() {
    const next = target();
    if (!next) {
      if (live) stop();
      return;
    }
    if (live && live.sessionId === next.sessionId && live.runId === next.runId) return;
    stop();
    live = { ...next, events: [], status: "loading", error: "" };
    ensureTicker();
    void start(live, generation);
  }

  /** The running stream for this Session, or null once it has ended. */
  function current(sessionId) {
    if (!live || live.status === "terminal") return null;
    if (sessionId && live.sessionId !== sessionId) return null;
    return live;
  }

  return { current, stop, sync };
}
