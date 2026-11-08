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
const READ_ONLY_TOOL_PATTERN = /(?:read|list|search|fetch|browse|web)/iu;
// Browser tools are named uniformly, so they are classified explicitly instead
// of by keyword: clicks, typing, and navigation must stay visible in the
// timeline because they change the page or the task's browser state.
const BROWSER_READ_ONLY_TOOLS = new Set([
  "browser_snapshot",
  "browser_console",
  "browser_network_failures",
  "browser_screenshot",
  "browser_tabs",
  "browser_wait_for",
  "browser_scroll",
]);
const FOLD_THRESHOLD = 3;

const COPY = {
  zh: {
    wroteFiles: (count) => `写入 ${count} 个文件`,
    ranCommand: "运行了命令",
    viewed: (path) => `查看 ${path}`,
    searched: (query) => `搜索 ${query}`,
    retrieved: (target) => `检索 ${target}`,
    browsed: (target) => `浏览 ${target}`,
    clicked: (target) => `点击 ${target}`,
    typed: (target) => `在 ${target} 输入`,
    pressed: (key) => `按键 ${key}`,
    selected: (target) => `选择 ${target}`,
    hovered: (target) => `悬停 ${target}`,
    dragged: (from, to) => `拖拽 ${from} → ${to}`,
    scrolled: "滚动页面",
    openedTab: "打开新标签页",
    switchedTab: "切换标签页",
    closedTab: "关闭标签页",
    wentBack: "返回上一页",
    reloaded: "重新加载页面",
    waitedFor: (target) => `等待 ${target}`,
    readPage: "读取页面",
    capturedScreenshot: "截图",
    readConsole: "读取控制台",
    readFailedRequests: "读取失败请求",
    listedTabs: "列出标签页",
    setViewport: (mode) => `切换视口 ${mode}`,
    pausedBrowser: "暂停浏览器，等待你操作",
    resumedBrowser: "恢复浏览器操作",
    closedBrowser: "关闭浏览器",
    usedTools: (count) => `使用了 ${count} 个工具`,
    steps: (count) => `${count} 个步骤`,
    running: "运行中",
    failed: "失败",
    recovered: "已恢复",
    waitingApproval: "待批准",
    completed: "已完成",
    completedWithWarnings: "已完成，有警告",
    thinking: "思考已完成",
    request: "Request",
    response: "Response",
    error: "错误",
    searchResults: (count) => `返回 ${count} 条结果`,
    screenshots: "截图证据",
  },
  en: {
    wroteFiles: (count) => `Wrote ${count} file${count === 1 ? "" : "s"}`,
    ranCommand: "Ran a command",
    viewed: (path) => `Viewed ${path}`,
    searched: (query) => `Searched ${query}`,
    retrieved: (target) => `Retrieved ${target}`,
    browsed: (target) => `Browsed ${target}`,
    clicked: (target) => `Clicked ${target}`,
    typed: (target) => `Typed in ${target}`,
    pressed: (key) => `Pressed ${key}`,
    selected: (target) => `Selected ${target}`,
    hovered: (target) => `Hovered ${target}`,
    dragged: (from, to) => `Dragged ${from} to ${to}`,
    scrolled: "Scrolled the page",
    openedTab: "Opened a new tab",
    switchedTab: "Switched tab",
    closedTab: "Closed a tab",
    wentBack: "Went back",
    reloaded: "Reloaded the page",
    waitedFor: (target) => `Waited for ${target}`,
    readPage: "Read the page",
    capturedScreenshot: "Captured a screenshot",
    readConsole: "Read the console",
    readFailedRequests: "Read failed requests",
    listedTabs: "Listed tabs",
    setViewport: (mode) => `Switched viewport to ${mode}`,
    pausedBrowser: "Paused the browser for you",
    resumedBrowser: "Resumed browsing",
    closedBrowser: "Closed the browser",
    usedTools: (count) => `Used ${count} tools`,
    steps: (count) => `${count} step${count === 1 ? "" : "s"}`,
    running: "Running",
    failed: "Failed",
    recovered: "Recovered",
    waitingApproval: "Pending approval",
    completed: "Completed",
    completedWithWarnings: "Completed with warnings",
    thinking: "Thought complete",
    request: "Request",
    response: "Response",
    error: "Error",
    searchResults: (count) => `Returned ${count} results`,
    screenshots: "Screenshots",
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
  if (/^browser_/u.test(name)) return BROWSER_READ_ONLY_TOOLS.has(name);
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
  if (tool === "web_fetch") {
    const target = firstString(args, ["url", "target", "path"]) || "";
    return { icon: "⧉", title: copy.browsed(trimMiddle(target, 64) || "…") };
  }
  if (/^browser_/u.test(tool)) {
    return { icon: "⧉", title: browserActionTitle(tool, args, copy) };
  }
  return { icon: "•", title: tool || "tool" };
}

// A browser step must say what the agent did, not just "Browsed …": clicks,
// typing, and navigation each get their own verb. Typed text is never echoed.
function browserActionTitle(tool, args, copy) {
  const target = (keys) => trimMiddle(firstString(args, keys), 48) || "…";
  switch (tool) {
    case "browser_navigate": return copy.browsed(target(["url"]));
    case "browser_click": return copy.clicked(target(["ref"]));
    case "browser_type": return copy.typed(target(["ref"]));
    case "browser_press": return copy.pressed(target(["key"]));
    case "browser_select": return copy.selected(target(["ref"]));
    case "browser_hover": return copy.hovered(target(["ref"]));
    case "browser_drag": return copy.dragged(target(["from_ref"]), target(["to_ref"]));
    case "browser_scroll": return copy.scrolled;
    case "browser_wait_for": return copy.waitedFor(target(["text", "selector", "url"]));
    case "browser_snapshot": return copy.readPage;
    case "browser_screenshot": return copy.capturedScreenshot;
    case "browser_console": return copy.readConsole;
    case "browser_network_failures": return copy.readFailedRequests;
    case "browser_tabs": return copy.listedTabs;
    case "browser_switch_tab": return copy.switchedTab;
    case "browser_new_tab": return copy.openedTab;
    case "browser_close_tab": return copy.closedTab;
    case "browser_back": return copy.wentBack;
    case "browser_reload": return copy.reloaded;
    case "browser_set_viewport": return copy.setViewport(target(["mode"]));
    case "browser_pause": return copy.pausedBrowser;
    case "browser_resume": return copy.resumedBrowser;
    case "browser_close": return copy.closedBrowser;
    default: return tool;
  }
}

function commandPreview(action) {
  const command = firstString(action?.arguments, ["command", "script"]);
  const args = action?.arguments?.args;
  const suffix = Array.isArray(args) ? args.map((argument) => JSON.stringify(argument)).join(" ") : "";
  return command ? trimMiddle([command, suffix].filter(Boolean).join(" "), 500) : "";
}

// Typed text may be a password the user pasted; the one-line preview keeps the
// reference but never the value. The expandable detail still shows the call.
function previewArguments(action) {
  if (String(action?.tool_name || "") !== "browser_type" || !action.arguments) return action?.arguments;
  return { ...action.arguments, text: "[redacted]" };
}

// Screenshot evidence is a bounded list of stored attachments. Only the fields
// the Renderer needs travel to the timeline; bytes never do.
const MAX_STEP_IMAGES = 4;

function actionImageEvidence(action) {
  const evidence = action?.result?.image_evidence;
  if (!Array.isArray(evidence)) return [];
  return evidence
    .filter((item) => item && typeof item === "object" && typeof item.download_url === "string" && item.download_url)
    .slice(-MAX_STEP_IMAGES)
    .map((item) => ({
      url: item.download_url,
      mimeType: typeof item.mime_type === "string" ? item.mime_type : "image/png",
      attachmentId: typeof item.attachment_id === "string" ? item.attachment_id : "",
    }));
}

function toolResultPreview(result, locale) {
  const text = typeof result === "string" ? result : firstString(result, ["summary", "stdout", "stderr", "text", "content", "message", "error", "iso_utc"]);
  if (text) return trimMiddle(text, 280);
  if (Array.isArray(result?.results)) {
    const titles = result.results.slice(0, 3).map((entry) => firstString(entry, ["title", "url", "name"])).filter(Boolean);
    return trimMiddle([conversationTimelineCopy(locale).searchResults(result.results.length), ...titles].join(" · "), 280);
  }
  return "";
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
    preview: commandPreview(action) || trimMiddle(firstString(action.arguments, ["query", "q", "url", "path", "relative_path", "pattern", "context_ref", "result_ref", "ref", "from_ref", "to_ref"]), 500) || (action.tool_name !== "task_checklist_update" && action.arguments && Object.keys(action.arguments).length ? trimMiddle(JSON.stringify(previewArguments(action)), 200) : ""),
    resultPreview: toolResultPreview(action.result, locale),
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
      // Screenshots are stored by the Control Plane as session attachments;
      // the step shows the picture instead of an opaque reference.
      images: actionImageEvidence(action),
    },
    readOnly: isReadOnlyConversationTool(action.tool_name, action.arguments),
    failed: conversationActionFailed(action),
    merged: null,
  };
}

function stepFromStreamProgress(progress, persistedByActionId, locale) {
  const persisted = progress.actionId ? persistedByActionId.get(progress.actionId) : null;
  if (progress.arguments !== undefined || persisted) {
    return stepFromAction({
      ...persisted,
      action_id: progress.actionId,
      tool_name: progress.toolName || persisted?.tool_name,
      status: progress.status || persisted?.status,
      arguments: progress.arguments ?? persisted?.arguments ?? {},
      result: progress.result !== undefined ? progress.result : persisted?.result,
      error_code: progress.errorCode !== undefined ? progress.errorCode : persisted?.error_code,
      created_at: progress.createdAt || persisted?.created_at,
      completed_at: progress.completedAt !== undefined ? progress.completedAt : persisted?.completed_at,
    }, locale);
  }
  const status = String(progress.status || "running");
  return {
    key: `action:${progress.actionId || `${progress.toolName}:${progress.summary || ""}`}`,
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
      // A resumed reply can cite earlier action evidence. Keep each timeline
      // under its original reply instead of rendering it again in a later turn.
      if (turn && !turn.messageIds.length && !claimed.has(turn.key)) {
        claimed.add(turn.key);
        if (message.message_id) turn.messageIds.push(message.message_id);
      }
    }
    if (claimed.size && message.message_id) turnsByMessageId[message.message_id] = [...claimed];
    const contract = message.content?.completion_contract;
    if (contract?.status === "satisfied" && Array.isArray(contract.failed_action_ids) && Array.isArray(contract.successful_action_ids)) {
      for (const key of claimed) {
        const turn = turns.find(candidate => candidate.key === key);
        if (!turn?.failedCount) continue;
        const flat = turn.steps.flatMap(step => step.merged ? step.merged.steps : [step]);
        for (const [index, step] of flat.entries()) {
          if (!step.failed || step.toolName !== "dag_propose" || !actionIds.includes(step.actionId) || contract.failed_action_ids.includes(step.actionId)) continue;
          const repaired = flat.slice(index + 1).some(success => success.toolName === "dag_propose" && !success.failed
            && ["succeeded", "completed"].includes(success.status) && actionIds.includes(success.actionId)
            && contract.successful_action_ids.includes(success.actionId));
          if (repaired) {
            step.resolved = true;
            step.tone = "neutral";
          }
        }
        if (flat.some(step => step.resolved)) {
          turn.status = turnStatus(flat.filter(step => !step.resolved));
          turn.tone = turnTone(turn.status);
          turn.failedCount = flat.filter(step => step.failed && !step.resolved).length;
          turn.recoveredCount = flat.filter(step => step.resolved).length;
        }
      }
    }
  }

  turns.sort((left, right) => left.startedMs - right.startedMs);
  const claimedTurnKeys = new Set(Object.values(turnsByMessageId).flat());
  // The live stream renders its own turn inside the streaming article, so the
  // persisted records for the same request must not surface again as orphans.
  const liveRequestId = typeof stream?.requestId === "string" ? stream.requestId : "";
  const orphanTurns = turns.filter((turn) => (
    !claimedTurnKeys.has(turn.key) && (!liveRequestId || turn.requestId !== liveRequestId)
  ));
  for (const turn of orphanTurns) {
    // A partial history may omit the reply that owns these actions. Place the
    // remaining record before the next dated message, never below a new turn.
    const nextMessage = turn.completedMs ? (Array.isArray(messages) ? messages : []).find(message => message?.message_id &&
      asTime(message.created_at) >= turn.completedMs) : null;
    turn.beforeMessageId = nextMessage?.message_id || "";
  }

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
  if (turn?.recoveredCount) parts.push(`${turn.recoveredCount} ${copy.recovered}`);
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
