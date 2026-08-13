// Conversation execution timeline model.
//
// Turns tool actions (ConversationActionRecord) and the live conversation
// stream into per-turn collapsible step timelines, mirroring the Kimi/Codex
// "execution trace" UX. Pure functions only — no DOM access — so the model is
// unit-testable with node:test.
//
// Turn identity rules (backend contract):
// - Interactive turns: `turn_request_id` equals the WebSocket request_id seen
//   in conversation.started/completed events.
// - Background/scheduled turns: `turn_request_id` is the turn lease id.
// - Checkpoint recovery: `turn_request_id` is `recovery:{checkpoint_id}:{attempt}`.
// - Legacy rows and lease-less paths: `turn_request_id` is null.
//
// Fallback grouping for null turn_request_id actions (oldest data first):
// 1. If the action's created_at falls inside an existing keyed turn's
//    [firstActionAt - 2s, lastActionAt + 30s] window, it joins that turn.
// 2. Otherwise consecutive unkeyed actions are grouped together; a gap of more
//    than FALLBACK_TURN_GAP_MS starts a new synthetic `legacy:*` turn.
// 3. A synthetic turn is later claimed by a keyed turn when their windows
//    overlap (rule 1 applied in reverse is intentionally skipped to keep the
//    projection stable within a render pass).

const FALLBACK_TURN_GAP_MS = 5 * 60 * 1000;
const TURN_WINDOW_BEFORE_MS = 2 * 1000;
const TURN_WINDOW_AFTER_MS = 30 * 1000;

// Read-only tools whose consecutive successes are folded into one
// "使用了 N 个工具" entry when a run exceeds the fold threshold.
const READ_ONLY_TOOL_PATTERN = /(?:read|list|search|fetch|browse|browser|web)/iu;
const FOLD_THRESHOLD = 3;

const COPY = {
  zh: {
    wroteFiles: (count) => `写入 ${count} 个文件`,
    ranCommand: "运行了命令",
    viewed: (path) => `查看 ${path}`,
    searched: (query) => `搜索 ${query}`,
    retrieved: (target) => `检索 ${target}`,
    browsed: (target) => `浏览 ${target}`,
    usedTools: (count) => `使用了 ${count} 个工具`,
    steps: (count) => `${count} 个步骤`,
    running: "运行中",
    failed: "失败",
    waitingApproval: "待批准",
    completed: "已完成",
    completedWithWarnings: "已完成，有警告",
    thinking: "思考已完成",
    request: "Request",
    response: "Response",
    error: "错误",
  },
  en: {
    wroteFiles: (count) => `Wrote ${count} file${count === 1 ? "" : "s"}`,
    ranCommand: "Ran a command",
    viewed: (path) => `Viewed ${path}`,
    searched: (query) => `Searched ${query}`,
    retrieved: (target) => `Retrieved ${target}`,
    browsed: (target) => `Browsed ${target}`,
    usedTools: (count) => `Used ${count} tools`,
    steps: (count) => `${count} step${count === 1 ? "" : "s"}`,
    running: "Running",
    failed: "Failed",
    waitingApproval: "Pending approval",
    completed: "Completed",
    completedWithWarnings: "Completed with warnings",
    thinking: "Thought complete",
    request: "Request",
    response: "Response",
    error: "Error",
  },
};

export function conversationTimelineCopy(locale = "zh") {
  return COPY[locale] || COPY.zh;
}

function asTime(value) {
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function actionTimestamp(action) {
  return action?.created_at || action?.started_at || action?.completed_at || action?.updated_at || "";
}

function actionEndTimestamp(action) {
  return action?.completed_at || action?.updated_at || actionTimestamp(action);
}

function trimMiddle(text, max = 120) {
  const value = String(text || "").trim();
  if (value.length <= max) return value;
  const half = Math.floor((max - 1) / 2);
  return `${value.slice(0, half)}…${value.slice(-half)}`;
}

function firstString(source, keys) {
  for (const key of keys) {
    const value = source?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

export function isReadOnlyConversationTool(toolName, args = {}) {
  const name = String(toolName || "");
  if (/workspace_apply_operations|workspace_run_command|write|delete|apply/iu.test(name)) return false;
  if (args.command && /run_command/iu.test(name)) return false;
  return READ_ONLY_TOOL_PATTERN.test(name);
}

export function conversationActionFailed(action) {
  const status = String(action?.status || "").toLowerCase();
  return status === "failed" || status === "cancelled" || status === "rejected" || Boolean(action?.error_code);
}

export function conversationActionWaiting(action) {
  return ["waiting_human", "pending_approval", "waiting"].includes(String(action?.status || "").toLowerCase());
}

function toneForAction(action) {
  if (conversationActionFailed(action)) return "danger";
  if (conversationActionWaiting(action)) return "warn";
  const status = String(action?.status || "").toLowerCase();
  if (["running", "started", "in_progress", "pending"].includes(status)) return "info";
  return "success";
}

function applyOperationsCount(action) {
  const operations = action?.arguments?.operations;
  if (Array.isArray(operations) && operations.length) return operations.length;
  const result = action?.result;
  const candidates = [result?.applied_operations, result?.operations, result?.files, result?.written_files];
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length) return candidate.length;
    if (Number.isFinite(Number(candidate)) && Number(candidate) > 0) return Number(candidate);
  }
  return 1;
}

function applyOperationsPaths(action) {
  const fromArguments = Array.isArray(action?.arguments?.operations)
    ? action.arguments.operations
        .map((operation) => ({
          path: firstString(operation, ["path", "relative_path", "target"]),
          bytes: Number(operation?.content?.length ?? operation?.bytes ?? 0) || 0,
        }))
        .filter((entry) => entry.path)
    : [];
  if (fromArguments.length) return fromArguments;
  const resultFiles = action?.result?.files || action?.result?.written_files;
  if (Array.isArray(resultFiles)) {
    return resultFiles
      .map((entry) => (typeof entry === "string" ? { path: entry, bytes: 0 } : {
        path: firstString(entry, ["path", "relative_path"]),
        bytes: Number(entry?.bytes ?? entry?.size ?? 0) || 0,
      }))
      .filter((entry) => entry.path);
  }
  return [];
}

// Builds the one-line summary title + icon for a single action.
export function conversationActionStepTitle(action, locale = "zh") {
  const copy = conversationTimelineCopy(locale);
  const tool = String(action?.tool_name || "");
  const args = action?.arguments || {};
  if (tool === "workspace_apply_operations") {
    return { icon: "✎", title: copy.wroteFiles(applyOperationsCount(action)) };
  }
  if (tool === "workspace_run_command") {
    return { icon: "›_", title: copy.ranCommand };
  }
  if (tool === "workspace_read_text" || tool === "workspace_list") {
    const path = firstString(args, ["path", "relative_path", "directory"]) || tool;
    return { icon: "◦", title: copy.viewed(trimMiddle(path, 64)) };
  }
  if (tool === "workspace_search") {
    const query = firstString(args, ["query", "pattern", "needle"]) || "";
    return { icon: "⌕", title: copy.searched(trimMiddle(query, 64) || "…") };
  }
  if (tool === "web_search") {
    const target = firstString(args, ["query", "q", "url"]) || "";
    return { icon: "⌕", title: copy.retrieved(trimMiddle(target, 64) || "…") };
  }
  if (tool === "web_fetch" || /^browser_/u.test(tool)) {
    const target = firstString(args, ["url", "target", "path"]) || "";
    return { icon: "⧉", title: copy.browsed(trimMiddle(target, 64) || "…") };
  }
  return { icon: "•", title: tool || "tool" };
}

function commandPreview(action) {
  const command = firstString(action?.arguments, ["command", "script"]);
  return command ? trimMiddle(command, 160) : "";
}

function stepFromAction(action, locale) {
  const { icon, title } = conversationActionStepTitle(action, locale);
  return {
    key: `action:${action.action_id || `${action.tool_name}:${actionTimestamp(action)}`}`,
    actionId: action.action_id || "",
    icon,
    title,
    tone: toneForAction(action),
    status: String(action.status || "running"),
    toolName: action.tool_name || "",
    summary: commandPreview(action) || trimMiddle(action.result?.summary || "", 120),
    timestamp: actionTimestamp(action),
    durationMs: (() => {
      const started = asTime(action?.started_at || action?.created_at);
      const completed = asTime(action?.completed_at || action?.updated_at);
      return started && completed && completed >= started ? completed - started : null;
    })(),
    detail: {
      request: action.arguments || {},
      response: action.result ?? null,
      error: action.error_code || "",
      files: action.tool_name === "workspace_apply_operations" ? applyOperationsPaths(action) : [],
    },
    readOnly: isReadOnlyConversationTool(action.tool_name, action.arguments),
    failed: conversationActionFailed(action),
    merged: null,
  };
}

function stepFromStreamProgress(progress, persistedByActionId, locale) {
  const persisted = progress.actionId ? persistedByActionId.get(progress.actionId) : null;
  if (persisted) {
    const step = stepFromAction(persisted, locale);
    // While the turn is live the stream owns the status line; the persisted
    // record owns Request/Response detail.
    step.status = progress.status || step.status;
    step.tone = progress.status === "failed"
      ? "danger"
      : progress.status === "running"
        ? "info"
        : step.tone;
    if (progress.summary) step.summary = progress.summary;
    return step;
  }
  const status = String(progress.status || "running");
  return {
    key: `stream:${progress.actionId || `${progress.toolName}:${progress.summary || ""}`}`,
    actionId: progress.actionId || "",
    icon: "•",
    title: progress.summary || progress.toolName || "tool",
    tone: status === "failed" ? "danger" : status === "succeeded" ? "success" : "info",
    status,
    toolName: progress.toolName || "",
    summary: progress.summary || "",
    timestamp: "",
    durationMs: null,
    detail: { request: {}, response: null, error: "", files: [] },
    readOnly: isReadOnlyConversationTool(progress.toolName, {}),
    failed: status === "failed",
    merged: null,
  };
}

// Folds runs of consecutive successful read-only steps longer than
// FOLD_THRESHOLD into a single merged entry. Failed steps and mutating tools
// always break a run and are never folded.
export function foldConversationTurnSteps(steps, locale = "zh") {
  const copy = conversationTimelineCopy(locale);
  const folded = [];
  let run = [];
  const flush = () => {
    if (run.length > FOLD_THRESHOLD) {
      folded.push({
        key: `merged:${run[0].key}:${run.length}`,
        actionId: "",
        icon: "⧉",
        title: copy.usedTools(run.length),
        tone: "neutral",
        status: "succeeded",
        toolName: "",
        summary: run.map((step) => step.title).slice(0, 3).join(" / ") + (run.length > 3 ? " …" : ""),
        timestamp: run[0].timestamp,
        durationMs: null,
        detail: { request: {}, response: null, error: "", files: [] },
        readOnly: true,
        failed: false,
        merged: { count: run.length, steps: run },
      });
    } else {
      folded.push(...run);
    }
    run = [];
  };
  for (const step of steps) {
    const foldable = step.readOnly && !step.failed && !["running", "pending_approval", "waiting_human"].includes(step.status);
    if (foldable) {
      run.push(step);
    } else {
      flush();
      folded.push(step);
    }
  }
  flush();
  return folded;
}

function conversationToolRecoveryFamily(toolName) {
  const name = String(toolName || "");
  if (name === "web_fetch" || /^browser_/u.test(name)) return "web_navigation";
  if (["workspace_list", "workspace_search", "workspace_read_text"].includes(name)) return "workspace_read";
  return name;
}

function turnStatus(steps) {
  if (steps.some((step) => ["pending_approval", "waiting_human"].includes(step.status))) return "waiting_human";
  if (steps.some((step) => ["running", "pending", "started", "in_progress"].includes(step.status))) return "running";
  const lastFailureIndex = steps.findLastIndex((step) => step.failed);
  if (lastFailureIndex >= 0) {
    const failedStep = steps[lastFailureIndex];
    const recoveryFamily = conversationToolRecoveryFamily(failedStep.toolName);
    const recovered = steps.slice(lastFailureIndex + 1).some((step) => {
      const succeeded = !step.failed && ["succeeded", "completed", "accepted"].includes(String(step.status || "").toLowerCase());
      return succeeded && recoveryFamily && conversationToolRecoveryFamily(step.toolName) === recoveryFamily;
    });
    return recovered ? "completed_with_warnings" : "failed";
  }
  return "completed";
}

function turnTone(status) {
  if (status === "failed") return "danger";
  if (status === "waiting_human" || status === "completed_with_warnings") return "warn";
  if (status === "running") return "info";
  return "neutral";
}

function finalizeTurn(key, requestId, actions, locale) {
  const ordered = [...actions].sort((left, right) => asTime(actionTimestamp(left)) - asTime(actionTimestamp(right)));
  const steps = foldConversationTurnSteps(ordered.map((action) => stepFromAction(action, locale)), locale);
  const flatSteps = steps.flatMap((step) => (step.merged ? step.merged.steps : [step]));
  const status = turnStatus(flatSteps);
  const startedAt = actionTimestamp(ordered[0]);
  const completedAt = actionEndTimestamp(ordered.at(-1));
  return {
    key,
    requestId,
    status,
    tone: turnTone(status),
    steps,
    stepCount: flatSteps.length,
    failedCount: flatSteps.filter((step) => step.failed).length,
    runningCount: flatSteps.filter((step) => ["running", "pending", "started", "in_progress"].includes(step.status)).length,
    startedAt,
    completedAt,
    startedMs: asTime(startedAt),
    completedMs: asTime(completedAt),
    messageIds: [],
  };
}

export function buildConversationTurnTimeline({ messages = [], conversationActions = [], stream = null, locale = "zh" } = {}) {
  const actions = Array.isArray(conversationActions) ? conversationActions.filter(Boolean) : [];
  const keyed = new Map();
  const unkeyed = [];
  for (const action of actions) {
    const turnId = typeof action.turn_request_id === "string" && action.turn_request_id.trim()
      ? action.turn_request_id.trim()
      : "";
    if (turnId) {
      if (!keyed.has(turnId)) keyed.set(turnId, []);
      keyed.get(turnId).push(action);
    } else {
      unkeyed.push(action);
    }
  }

  // Fallback rule 1: adopt unkeyed actions whose timestamp lands inside a
  // keyed turn's window.
  const windows = [...keyed.entries()].map(([turnId, turnActions]) => {
    const starts = turnActions.map((action) => asTime(actionTimestamp(action))).filter(Boolean);
    const ends = turnActions.map((action) => asTime(actionEndTimestamp(action))).filter(Boolean);
    if (!starts.length) return null;
    return {
      turnId,
      start: Math.min(...starts) - TURN_WINDOW_BEFORE_MS,
      end: Math.max(...(ends.length ? ends : starts)) + TURN_WINDOW_AFTER_MS,
    };
  }).filter(Boolean);
  const stillUnkeyed = [];
  for (const action of unkeyed) {
    const time = asTime(actionTimestamp(action));
    const host = time ? windows.find((window) => time >= window.start && time <= window.end) : null;
    if (host) keyed.get(host.turnId).push(action);
    else stillUnkeyed.push(action);
  }

  // Fallback rule 2: group remaining unkeyed actions into synthetic legacy
  // turns, splitting on large time gaps.
  stillUnkeyed.sort((left, right) => asTime(actionTimestamp(left)) - asTime(actionTimestamp(right)));
  const legacyGroups = [];
  for (const action of stillUnkeyed) {
    const time = asTime(actionTimestamp(action));
    const last = legacyGroups.at(-1);
    if (last && time && time - last.lastTime <= FALLBACK_TURN_GAP_MS) {
      last.actions.push(action);
      last.lastTime = time;
    } else {
      legacyGroups.push({ actions: [action], lastTime: time });
    }
  }

  const turns = [];
  for (const [turnId, turnActions] of keyed.entries()) {
    turns.push(finalizeTurn(`turn:${turnId}`, turnId, turnActions, locale));
  }
  for (const group of legacyGroups) {
    const firstId = group.actions[0]?.action_id || actionTimestamp(group.actions[0]) || "unknown";
    turns.push(finalizeTurn(`legacy:${firstId}`, "", group.actions, locale));
  }

  // Claim turns for orchestrator messages via content.action_ids.
  const turnsByMessageId = {};
  const actionTurn = new Map();
  for (const turn of turns) {
    for (const step of turn.steps.flatMap((step) => (step.merged ? step.merged.steps : [step]))) {
      if (step.actionId) actionTurn.set(step.actionId, turn);
    }
  }
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || message.role !== "orchestrator") continue;
    const actionIds = Array.isArray(message.content?.action_ids) ? message.content.action_ids : [];
    const claimed = new Set();
    for (const actionId of actionIds) {
      const turn = actionTurn.get(actionId);
      if (turn && !claimed.has(turn.key)) {
        claimed.add(turn.key);
        if (message.message_id) turn.messageIds.push(message.message_id);
      }
    }
    if (claimed.size && message.message_id) turnsByMessageId[message.message_id] = [...claimed];
  }

  turns.sort((left, right) => left.startedMs - right.startedMs);
  const claimedTurnKeys = new Set(Object.values(turnsByMessageId).flat());
  // The live stream renders its own turn inside the streaming article, so the
  // persisted records for the same request must not surface again as orphans.
  const liveRequestId = typeof stream?.requestId === "string" ? stream.requestId : "";
  const orphanTurns = turns.filter((turn) => (
    !claimedTurnKeys.has(turn.key) && (!liveRequestId || turn.requestId !== liveRequestId)
  ));

  // Live turn: stream toolProgress merged with persisted actions of the same
  // request (deduped by action_id; stream owns live status).
  let liveTurn = null;
  if (stream?.requestId) {
    const persisted = keyed.get(stream.requestId) || [];
    const persistedByActionId = new Map(persisted.map((action) => [action.action_id, action]));
    const seen = new Set();
    const streamSteps = (Array.isArray(stream.toolProgress) ? stream.toolProgress : []).map((progress) => {
      if (progress.actionId) seen.add(progress.actionId);
      return stepFromStreamProgress(progress, persistedByActionId, locale);
    });
    const persistedOnly = persisted
      .filter((action) => action.action_id && !seen.has(action.action_id))
      .map((action) => stepFromAction(action, locale));
    const runningFirst = [
      ...streamSteps.filter((step) => !["succeeded", "failed"].includes(step.status)),
      ...persistedOnly,
      ...streamSteps.filter((step) => ["succeeded", "failed"].includes(step.status)),
    ];
    // During a live turn the user needs the execution order, not a status
    // summary. The UI opts into this mode with `stream.waterfall`; historical
    // snapshots keep the compact running-first projection for compatibility.
    const liveOrdered = stream?.waterfall === true
      ? [...streamSteps, ...persistedOnly]
      : runningFirst;
    const steps = stream?.waterfall === true
      ? liveOrdered
      : foldConversationTurnSteps(liveOrdered, locale);
    const flat = steps.flatMap((step) => (step.merged ? step.merged.steps : [step]));
    const projectedStatus = turnStatus(flat);
    const status = ["completed", "completed_with_warnings"].includes(projectedStatus) ? "running" : projectedStatus;
    liveTurn = {
      key: `live:${stream.requestId}`,
      requestId: stream.requestId,
      status,
      tone: projectedStatus === "completed_with_warnings" ? "warn" : turnTone(status),
      steps,
      stepCount: flat.length,
      failedCount: flat.filter((step) => step.failed).length,
      runningCount: flat.filter((step) => !["succeeded", "failed"].includes(step.status)).length,
      live: true,
    };
  }

  return { turns, turnsByMessageId, orphanTurns, liveTurn };
}

// One-line aggregate for a collapsed turn header, e.g. "5 个步骤 · 1 失败".
export function conversationTurnHeadline(turn, locale = "zh") {
  const copy = conversationTimelineCopy(locale);
  const parts = [copy.steps(turn?.stepCount || 0)];
  if (turn?.runningCount) parts.push(`${turn.runningCount} ${copy.running}`);
  if (turn?.failedCount) parts.push(`${turn.failedCount} ${copy.failed}`);
  return parts.join(" · ");
}

export function conversationTurnStatusLabel(status, locale = "zh") {
  const copy = conversationTimelineCopy(locale);
  return {
    completed: copy.completed,
    completed_with_warnings: copy.completedWithWarnings,
    failed: copy.failed,
    waiting_human: copy.waitingApproval,
    running: copy.running,
  }[String(status || "")] || String(status || "");
}
