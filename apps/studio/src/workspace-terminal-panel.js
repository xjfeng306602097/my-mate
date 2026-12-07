const DEFAULT_HISTORY_LIMIT = 100;
const DEFAULT_CHAT_OUTPUT_LIMIT = 4_000;

const ANSI_FG_CLASSES = {
  30: "ansi-fg-black",
  31: "ansi-fg-red",
  32: "ansi-fg-green",
  33: "ansi-fg-yellow",
  34: "ansi-fg-blue",
  35: "ansi-fg-magenta",
  36: "ansi-fg-cyan",
  37: "ansi-fg-white",
  90: "ansi-fg-bright-black",
  91: "ansi-fg-bright-red",
  92: "ansi-fg-bright-green",
  93: "ansi-fg-bright-yellow",
  94: "ansi-fg-bright-blue",
  95: "ansi-fg-bright-magenta",
  96: "ansi-fg-bright-cyan",
  97: "ansi-fg-bright-white",
};

const ANSI_BG_CLASSES = {
  40: "ansi-bg-black",
  41: "ansi-bg-red",
  42: "ansi-bg-green",
  43: "ansi-bg-yellow",
  44: "ansi-bg-blue",
  45: "ansi-bg-magenta",
  46: "ansi-bg-cyan",
  47: "ansi-bg-white",
  100: "ansi-bg-bright-black",
  101: "ansi-bg-bright-red",
  102: "ansi-bg-bright-green",
  103: "ansi-bg-bright-yellow",
  104: "ansi-bg-bright-blue",
  105: "ansi-bg-bright-magenta",
  106: "ansi-bg-bright-cyan",
  107: "ansi-bg-bright-white",
};

const OSC_PATTERN = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const NON_SGR_CSI_PATTERN = /\x1b\[[0-9;?]*[A-LN-Za-ln-z]/gu;
const SGR_PATTERN = /\x1b\[([0-9;]*)m/gu;

function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Removes ANSI escape sequences (SGR, CSI, OSC) from terminal output for plain text / Markdown usage.
 */
export function stripAnsiCodes(text) {
  return String(text ?? "")
    .replace(OSC_PATTERN, "")
    .replace(NON_SGR_CSI_PATTERN, "")
    .replace(SGR_PATTERN, "")
    .replaceAll("\x1b", "");
}

function buildSgrClassList(style) {
  const classes = [];
  if (style.bold) classes.push("ansi-bold");
  if (style.dim) classes.push("ansi-dim");
  if (style.italic) classes.push("ansi-italic");
  if (style.underline) classes.push("ansi-underline");
  if (style.fg) classes.push(style.fg);
  if (style.bg) classes.push(style.bg);
  return classes;
}

function applySgrCodes(style, rawParams) {
  const codes = rawParams === ""
    ? [0]
    : rawParams.split(";").map((part) => (part === "" ? 0 : Number.parseInt(part, 10)));

  for (let i = 0; i < codes.length; i += 1) {
    const code = codes[i];
    if (!Number.isInteger(code)) continue;
    if (code === 0) {
      style.bold = false;
      style.dim = false;
      style.italic = false;
      style.underline = false;
      style.fg = "";
      style.bg = "";
    } else if (code === 1) {
      style.bold = true;
    } else if (code === 2) {
      style.dim = true;
    } else if (code === 3) {
      style.italic = true;
    } else if (code === 4) {
      style.underline = true;
    } else if (code === 22) {
      style.bold = false;
      style.dim = false;
    } else if (code === 23) {
      style.italic = false;
    } else if (code === 24) {
      style.underline = false;
    } else if (code === 39) {
      style.fg = "";
    } else if (code === 49) {
      style.bg = "";
    } else if (code === 38 || code === 48) {
      // Safely skip extended 256-color (5;n) or 24-bit RGB (2;r;g;b) arguments.
      const mode = codes[i + 1];
      if (mode === 5) i += 2;
      else if (mode === 2) i += 4;
    } else if (ANSI_FG_CLASSES[code]) {
      style.fg = ANSI_FG_CLASSES[code];
    } else if (ANSI_BG_CLASSES[code]) {
      style.bg = ANSI_BG_CLASSES[code];
    }
  }
}

/**
 * Safely escapes HTML first, then converts standard ANSI SGR color/style codes
 * into allowlisted `<span class="ansi-...">` tags with zero XSS surface.
 */
export function renderAnsiToHtml(text, escapeHtml = defaultEscapeHtml) {
  const escape = typeof escapeHtml === "function" ? escapeHtml : defaultEscapeHtml;
  const cleaned = String(text ?? "")
    .replace(OSC_PATTERN, "")
    .replace(NON_SGR_CSI_PATTERN, "");
  const escaped = escape(cleaned);

  const style = {
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    fg: "",
    bg: "",
  };

  let html = "";
  let spanOpen = false;
  let lastIndex = 0;

  SGR_PATTERN.lastIndex = 0;
  let match;
  while ((match = SGR_PATTERN.exec(escaped)) !== null) {
    if (match.index > lastIndex) {
      html += escaped.slice(lastIndex, match.index).replaceAll("\x1b", "");
    }
    applySgrCodes(style, match[1] || "");
    if (spanOpen) {
      html += "</span>";
      spanOpen = false;
    }
    const classes = buildSgrClassList(style);
    if (classes.length > 0) {
      html += `<span class="${classes.join(" ")}">`;
      spanOpen = true;
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < escaped.length) {
    html += escaped.slice(lastIndex).replaceAll("\x1b", "");
  }
  if (spanOpen) {
    html += "</span>";
  }
  return html;
}

/**
 * Creates a fresh Workspace Terminal panel UI state object.
 */
export function createTerminalPanelState() {
  return {
    open: false,
    docked: false,
    sessionId: "",
    cwd: "",
    running: false,
    workspaceAvailable: false,
    entries: [],
    commandHistory: [],
    historyCursor: -1,
    draftBeforeHistory: "",
    draft: "",
    error: "",
  };
}

/**
 * Records an executed command into the bounded shell input history and resets navigation cursor.
 */
export function pushTerminalCommandHistory(state, command, maxItems = DEFAULT_HISTORY_LIMIT) {
  const current = state && typeof state === "object" ? state : createTerminalPanelState();
  const trimmed = String(command ?? "").trim();
  const existing = Array.isArray(current.commandHistory) ? current.commandHistory : [];
  if (!trimmed) {
    return {
      ...current,
      historyCursor: -1,
      draftBeforeHistory: "",
    };
  }
  const limit = Number.isInteger(maxItems) && maxItems > 0 ? maxItems : DEFAULT_HISTORY_LIMIT;
  const nextHistory = existing.at(-1) === trimmed ? [...existing] : [...existing, trimmed];
  if (nextHistory.length > limit) {
    nextHistory.splice(0, nextHistory.length - limit);
  }
  return {
    ...current,
    commandHistory: nextHistory,
    historyCursor: -1,
    draftBeforeHistory: "",
  };
}

/**
 * Moves up/down through command history while preserving the in-progress draft.
 * @returns {{ state: object, value: string }}
 */
export function navigateTerminalHistory(state, direction, currentDraft) {
  const current = state && typeof state === "object" ? state : createTerminalPanelState();
  const history = Array.isArray(current.commandHistory) ? current.commandHistory : [];
  const draftNow = currentDraft !== undefined ? String(currentDraft) : String(current.draft || "");
  if (history.length === 0) {
    return { state: current, value: draftNow };
  }

  const goingUp = direction === "up" || direction === "prev" || direction === -1;
  const goingDown = direction === "down" || direction === "next" || direction === 1;
  if (!goingUp && !goingDown) {
    return { state: current, value: draftNow };
  }

  if (goingUp) {
    const nextCursor = current.historyCursor === -1
      ? history.length - 1
      : Math.max(0, current.historyCursor - 1);
    const savedDraft = current.historyCursor === -1 ? draftNow : String(current.draftBeforeHistory || "");
    const value = history[nextCursor] ?? "";
    return {
      state: {
        ...current,
        historyCursor: nextCursor,
        draftBeforeHistory: savedDraft,
        draft: value,
      },
      value,
    };
  }

  if (current.historyCursor === -1) {
    return { state: current, value: draftNow };
  }

  if (current.historyCursor < history.length - 1) {
    const nextCursor = current.historyCursor + 1;
    const value = history[nextCursor] ?? "";
    return {
      state: {
        ...current,
        historyCursor: nextCursor,
        draft: value,
      },
      value,
    };
  }

  const restored = String(current.draftBeforeHistory || "");
  return {
    state: {
      ...current,
      historyCursor: -1,
      draftBeforeHistory: "",
      draft: restored,
    },
    value: restored,
  };
}

/**
 * Formats a terminal command execution entry into clean Markdown ready to inject into Task chat.
 */
export function formatTerminalOutputForChat(entry, maxChars = DEFAULT_CHAT_OUTPUT_LIMIT) {
  if (!entry || typeof entry !== "object") return "";
  const command = String(entry.command || "").trim() || "(command)";
  const cwd = String(entry.cwd || "").trim();
  const statusText = entry.timed_out
    ? "timed out"
    : entry.exit_code === null || entry.exit_code === undefined
      ? "exit unknown"
      : `exit ${entry.exit_code}`;
  const metaParts = [];
  if (cwd) metaParts.push(`cwd: \`${cwd}\``);
  metaParts.push(statusText);
  const header = `Terminal output for \`$ ${command}\` (${metaParts.join(", ")}):`;

  const cleanStdout = stripAnsiCodes(entry.stdout || "").replace(/\r\n/g, "\n").trimEnd();
  const cleanStderr = stripAnsiCodes(entry.stderr || "").replace(/\r\n/g, "\n").trimEnd();

  let combined = "";
  if (cleanStdout && cleanStderr) {
    combined = `${cleanStdout}\n\n[stderr]\n${cleanStderr}`;
  } else if (cleanStdout) {
    combined = cleanStdout;
  } else if (cleanStderr) {
    combined = `[stderr]\n${cleanStderr}`;
  }

  if (!combined) {
    return `${header}\n\n_(no output)_`;
  }

  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_CHAT_OUTPUT_LIMIT;
  let bounded = combined;
  if (combined.length > limit) {
    const marker = "\n... [output truncated]";
    bounded = limit > marker.length
      ? `${combined.slice(0, limit - marker.length)}${marker}`
      : combined.slice(0, limit);
  }

  return `${header}\n\`\`\`text\n${bounded}\n\`\`\``;
}

function formatDurationMs(durationMs) {
  const value = Number(durationMs);
  if (!Number.isFinite(value) || value < 0) return "";
  if (value < 1000) return `${Math.round(value)}ms`;
  return `${(value / 1000).toFixed(1)}s`;
}

function renderTerminalEntryMarkup(entry, escape) {
  const exitTone = entry.timed_out
    ? "warn"
    : entry.exit_code === 0
      ? "success"
      : "danger";
  const exitLabel = entry.timed_out
    ? "timeout"
    : entry.exit_code === null || entry.exit_code === undefined
      ? "exit ?"
      : `exit ${entry.exit_code}`;
  const duration = formatDurationMs(entry.duration_ms);
  const stdoutHtml = entry.stdout ? renderAnsiToHtml(entry.stdout, escape) : "";
  const stderrHtml = entry.stderr ? renderAnsiToHtml(entry.stderr, escape) : "";

  return `
    <article class="workspace-terminal-entry" data-entry-id="${escape(entry.entry_id || "")}">
      <header class="workspace-terminal-entry-header">
        <div class="workspace-terminal-entry-command">
          <span class="workspace-terminal-prompt" aria-hidden="true">$</span>
          <code>${escape(entry.command || "")}</code>
        </div>
        <div class="workspace-terminal-entry-meta">
          <span class="workspace-terminal-badge is-${exitTone}">${escape(exitLabel)}</span>
          ${duration ? `<span class="workspace-terminal-duration">${escape(duration)}</span>` : ""}
          ${entry.truncated ? '<span class="workspace-terminal-badge is-neutral">truncated</span>' : ""}
          <button type="button" class="workspace-terminal-send-btn" data-action="send-terminal-entry-to-chat" data-entry-id="${escape(entry.entry_id || "")}" title="Insert command output into chat">Send output to chat</button>
        </div>
      </header>
      ${stdoutHtml ? `<pre class="workspace-terminal-stdout">${stdoutHtml}</pre>` : ""}
      ${stderrHtml ? `<pre class="workspace-terminal-stderr">${stderrHtml}</pre>` : ""}
      ${!stdoutHtml && !stderrHtml ? '<div class="workspace-terminal-empty-output">(no output)</div>' : ""}
    </article>
  `;
}

/**
 * Renders the Workspace Terminal drawer inner HTML.
 */
export function renderWorkspaceTerminalPanelMarkup(state, escapeHtml = defaultEscapeHtml) {
  const current = state && typeof state === "object" ? state : createTerminalPanelState();
  const escape = typeof escapeHtml === "function" ? escapeHtml : defaultEscapeHtml;
  const statusText = current.running
    ? "Running..."
    : current.workspaceAvailable
      ? "Ready"
      : "No workspace";
  const statusTone = current.running ? "info" : current.workspaceAvailable ? "success" : "warn";
  const entries = Array.isArray(current.entries) ? current.entries : [];

  return `
    ${current.docked ? '<div class="workspace-terminal-resize-handle" data-terminal-resize-handle role="separator" aria-orientation="horizontal" aria-label="Resize workspace terminal" title="Drag to resize terminal height"></div>' : ""}
    <header class="workspace-terminal-header">
      <div class="workspace-terminal-title">
        <strong>Workspace Terminal</strong>
        <span class="workspace-terminal-badge is-${statusTone}">${escape(statusText)}</span>
        ${current.cwd ? `<code class="workspace-terminal-cwd" title="${escape(current.cwd)}">${escape(current.cwd)}</code>` : ""}
      </div>
      <div class="workspace-terminal-actions">
        <button type="button" class="workspace-terminal-action" data-action="toggle-terminal-dock" title="${current.docked ? "Switch to floating drawer" : "Dock to bottom"}">${current.docked ? "Float" : "Dock"}</button>
        <button type="button" class="workspace-terminal-action" data-action="clear-terminal" title="Clear terminal output">Clear</button>
        <button type="button" class="workspace-terminal-action is-danger" data-action="close-terminal-session" title="Close and reset terminal session">Close session</button>
        <button type="button" class="workspace-terminal-action" data-action="close-terminal-panel" aria-label="Hide workspace terminal" title="Hide terminal">&times;</button>
      </div>
    </header>
    <div class="workspace-terminal-log" role="log" aria-live="polite" aria-label="Terminal output">
      ${entries.length > 0
        ? entries.map((entry) => renderTerminalEntryMarkup(entry, escape)).join("")
        : `<div class="workspace-terminal-placeholder">${current.workspaceAvailable
          ? "Run a command inside the authorized workspace. Use ↑/↓ for command history."
          : "Bind a workspace folder to this task to run terminal commands."}</div>`}
    </div>
    ${current.error ? `<div class="workspace-terminal-error" role="alert">${escape(current.error)}</div>` : ""}
    <form class="workspace-terminal-input-row" data-terminal-form>
      <span class="workspace-terminal-prompt" aria-hidden="true">$</span>
      <input
        type="text"
        class="workspace-terminal-input"
        data-terminal-input
        autocomplete="off"
        spellcheck="false"
        placeholder="${current.workspaceAvailable ? "Enter command (e.g. git status, npm test, cd src)..." : "Workspace required to execute commands"}"
        aria-label="Workspace terminal command"
        value="${escape(current.draft || "")}"
        ${current.running || !current.workspaceAvailable ? "disabled" : ""}
      />
      <button type="submit" class="workspace-terminal-run-btn" data-action="run-terminal-command" ${current.running || !current.workspaceAvailable ? "disabled" : ""}>${current.running ? "Running" : "Run"}</button>
    </form>
  `;
}

/**
 * Installs a floating/dockable Workspace Terminal drawer wired to the Control Plane terminal API.
 */
const TERMINAL_HEIGHT_STORAGE_KEY = "my-mate.terminal-height";
const TERMINAL_MIN_HEIGHT = 180;
const TERMINAL_DEFAULT_HEIGHT = 280;

function clampTerminalHeight(raw, win = globalThis.window) {
  const maxHeight = Math.max(260, Math.round((Number(win?.innerHeight) || 900) * 0.62));
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return TERMINAL_DEFAULT_HEIGHT;
  return Math.max(TERMINAL_MIN_HEIGHT, Math.min(maxHeight, Math.round(parsed)));
}

function readStoredTerminalHeight(win = globalThis.window) {
  try {
    return clampTerminalHeight(win?.localStorage?.getItem?.(TERMINAL_HEIGHT_STORAGE_KEY), win);
  } catch {
    return TERMINAL_DEFAULT_HEIGHT;
  }
}

export function installWorkspaceTerminalPanel({
  request,
  getActiveSessionId,
  onSendToChat,
  onVisibilityChange,
  onAfterRender,
  defaultDocked = false,
  mount,
  documentRef,
} = {}) {
  const doc = documentRef || globalThis.document;
  const win = doc?.defaultView || globalThis.window;
  let state = {
    ...createTerminalPanelState(),
    docked: Boolean(defaultDocked),
  };
  let terminalHeight = readStoredTerminalHeight(win);
  let resizeDrag = null;
  let destroyed = false;

  const drawer = doc?.createElement ? doc.createElement("section") : null;
  if (drawer) {
    drawer.className = "workspace-terminal-drawer";
    drawer.setAttribute?.("aria-label", "Workspace terminal");
    drawer.hidden = true;
    const targetMount = mount || doc.body;
    targetMount?.appendChild?.(drawer);
  }

  const syncDockLayout = () => {
    const dockedOpen = Boolean(!destroyed && state.open && state.docked);
    const rootEl = doc?.documentElement;
    if (rootEl?.classList?.toggle) {
      rootEl.classList.toggle("harness-terminal-docked", dockedOpen);
    }
    if (rootEl?.style?.setProperty) {
      rootEl.style.setProperty("--harness-terminal-height", `${terminalHeight}px`);
    }
  };

  const syncDom = ({ focusInput = false, scrollLog = false } = {}) => {
    if (!drawer || destroyed) return;
    drawer.hidden = !state.open;
    const nextClass = `workspace-terminal-drawer${state.open ? " is-open" : ""}${state.docked ? " is-docked" : ""}`;
    if (drawer.className !== nextClass) drawer.className = nextClass;
    syncDockLayout();
    if (!state.open) return;

    drawer.innerHTML = renderWorkspaceTerminalPanelMarkup(state);
    if (typeof onAfterRender === "function") onAfterRender(drawer);
    const input = drawer.querySelector?.("[data-terminal-input]");
    if (input) {
      input.value = state.draft;
      if (focusInput && !input.disabled) {
        input.focus?.();
      }
    }
    if (scrollLog) {
      const log = drawer.querySelector?.(".workspace-terminal-log");
      if (log && typeof log.scrollHeight === "number") {
        log.scrollTop = log.scrollHeight;
      }
    }
  };

  const activeSession = () => String(typeof getActiveSessionId === "function" ? getActiveSessionId() || "" : "");

  const refresh = async () => {
    const sessionId = activeSession();
    if (sessionId !== state.sessionId) {
      state = {
        ...createTerminalPanelState(),
        open: state.open,
        docked: state.docked,
        sessionId,
      };
      syncDom();
    }
    if (!sessionId || typeof request !== "function") {
      state = { ...state, workspaceAvailable: false, cwd: "", running: false };
      syncDom();
      return state;
    }
    try {
      const history = await request(`/api/sessions/${encodeURIComponent(sessionId)}/terminal/history`);
      if (destroyed || activeSession() !== sessionId) return state;
      const entries = Array.isArray(history?.entries) ? history.entries : [];
      let commandHistory = state.commandHistory;
      if (commandHistory.length === 0 && entries.length > 0) {
        let seeded = state;
        for (const item of entries) {
          seeded = pushTerminalCommandHistory(seeded, item.command);
        }
        commandHistory = seeded.commandHistory;
      }
      state = {
        ...state,
        sessionId,
        cwd: String(history?.cwd || ""),
        running: Boolean(history?.running),
        workspaceAvailable: Boolean(history?.workspace_available),
        entries,
        commandHistory,
        error: "",
      };
      syncDom({ scrollLog: true });
    } catch (error) {
      if (destroyed) return state;
      state = {
        ...state,
        error: error instanceof Error ? error.message : "Failed to load terminal history.",
      };
      syncDom();
    }
    return state;
  };

  const execCommand = async (rawCommand) => {
    const sessionId = activeSession();
    const command = String(rawCommand ?? state.draft ?? "").trim();
    if (!sessionId || !command || state.running || typeof request !== "function") {
      return null;
    }
    state = {
      ...pushTerminalCommandHistory(state, command),
      running: true,
      draft: "",
      error: "",
    };
    syncDom();
    try {
      const entry = await request(`/api/sessions/${encodeURIComponent(sessionId)}/terminal/exec`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ command }),
      });
      if (destroyed || activeSession() !== sessionId) return entry;
      const nextEntries = [...state.entries, entry];
      if (nextEntries.length > DEFAULT_HISTORY_LIMIT) {
        nextEntries.splice(0, nextEntries.length - DEFAULT_HISTORY_LIMIT);
      }
      state = {
        ...state,
        cwd: String(entry?.cwd || state.cwd),
        running: false,
        workspaceAvailable: true,
        entries: nextEntries,
        error: "",
      };
      syncDom({ focusInput: true, scrollLog: true });
      return entry;
    } catch (error) {
      if (destroyed) return null;
      state = {
        ...state,
        running: false,
        error: error instanceof Error ? error.message : "Terminal command failed.",
      };
      syncDom({ focusInput: true });
      return null;
    }
  };

  const clearLog = () => {
    state = { ...state, entries: [], error: "" };
    syncDom({ focusInput: true });
  };

  const closeSession = async () => {
    const sessionId = activeSession();
    if (sessionId && typeof request === "function") {
      try {
        await request(`/api/sessions/${encodeURIComponent(sessionId)}/terminal/close`, {
          method: "POST",
        });
      } catch (error) {
        state = {
          ...state,
          error: error instanceof Error ? error.message : "Failed to close terminal session.",
        };
        syncDom();
        return;
      }
    }
    state = {
      ...state,
      entries: [],
      running: false,
      error: "",
    };
    await refresh();
    syncDom({ focusInput: true });
  };

  const open = async () => {
    const changed = !state.open;
    state = { ...state, open: true };
    syncDom({ focusInput: true });
    if (changed && typeof onVisibilityChange === "function") onVisibilityChange(true);
    await refresh();
    syncDom({ focusInput: true, scrollLog: true });
  };

  const close = () => {
    const changed = state.open;
    state = { ...state, open: false };
    syncDom();
    if (changed && typeof onVisibilityChange === "function") onVisibilityChange(false);
  };

  const toggle = () => (state.open ? (close(), Promise.resolve()) : open());

  const setDocked = (docked) => {
    state = { ...state, docked: Boolean(docked) };
    syncDom();
  };

  const handleClick = (event) => {
    const target = event?.target;
    if (!target || typeof target.closest !== "function") return;

    if (target.closest('[data-action="close-terminal-panel"]')) {
      close();
      return;
    }
    if (target.closest('[data-action="toggle-terminal-dock"]')) {
      setDocked(!state.docked);
      return;
    }
    if (target.closest('[data-action="clear-terminal"]')) {
      clearLog();
      return;
    }
    if (target.closest('[data-action="close-terminal-session"]')) {
      void closeSession();
      return;
    }
    const sendButton = target.closest('[data-action="send-terminal-entry-to-chat"]');
    if (sendButton) {
      const entryId = sendButton.getAttribute?.("data-entry-id") ?? sendButton.dataset?.entryId ?? "";
      const entry = state.entries.find((item) => item.entry_id === entryId);
      if (entry && typeof onSendToChat === "function") {
        onSendToChat(formatTerminalOutputForChat(entry), entry);
      }
    }
  };

  const handleSubmit = (event) => {
    const target = event?.target;
    if (!target || (typeof target.matches === "function" && !target.matches("[data-terminal-form]"))) {
      return;
    }
    event.preventDefault?.();
    const input = drawer?.querySelector?.("[data-terminal-input]");
    const command = input && typeof input.value === "string" ? input.value : state.draft;
    void execCommand(command);
  };

  const handleInput = (event) => {
    const target = event?.target;
    if (!target || typeof target.matches !== "function" || !target.matches("[data-terminal-input]")) {
      return;
    }
    state = {
      ...state,
      draft: String(target.value ?? ""),
      historyCursor: -1,
    };
  };

  const handleKeydown = (event) => {
    const target = event?.target;
    if (!target || typeof target.matches !== "function" || !target.matches("[data-terminal-input]")) {
      return;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault?.();
      const direction = event.key === "ArrowUp" ? "up" : "down";
      const nav = navigateTerminalHistory(state, direction, target.value);
      state = nav.state;
      target.value = nav.value;
    } else if (event.key === "Escape") {
      event.preventDefault?.();
      close();
    }
  };

  const handlePointerDown = (event) => {
    const handle = event?.target?.closest?.("[data-terminal-resize-handle]");
    if (!handle || !state.docked) return;
    event.preventDefault?.();
    resizeDrag = { startY: Number(event.clientY || 0), startHeight: terminalHeight };
    doc?.documentElement?.classList?.add?.("harness-terminal-resizing");
  };

  const handlePointerMove = (event) => {
    if (!resizeDrag) return;
    const delta = resizeDrag.startY - Number(event.clientY || 0);
    terminalHeight = clampTerminalHeight(resizeDrag.startHeight + delta, win);
    syncDockLayout();
  };

  const handlePointerUp = () => {
    if (!resizeDrag) return;
    resizeDrag = null;
    doc?.documentElement?.classList?.remove?.("harness-terminal-resizing");
    try {
      win?.localStorage?.setItem?.(TERMINAL_HEIGHT_STORAGE_KEY, String(terminalHeight));
    } catch {
      // Ignore storage error.
    }
  };

  drawer?.addEventListener?.("click", handleClick);
  drawer?.addEventListener?.("submit", handleSubmit);
  drawer?.addEventListener?.("input", handleInput);
  drawer?.addEventListener?.("keydown", handleKeydown);
  drawer?.addEventListener?.("pointerdown", handlePointerDown);
  win?.addEventListener?.("pointermove", handlePointerMove);
  win?.addEventListener?.("pointerup", handlePointerUp);

  return {
    element: drawer,
    getState: () => state,
    getHeight: () => terminalHeight,
    setHeight: (next) => {
      terminalHeight = clampTerminalHeight(next, win);
      syncDockLayout();
    },
    open,
    close,
    toggle,
    setDocked,
    refresh,
    execCommand,
    clearLog,
    closeSession,
    destroy: () => {
      destroyed = true;
      resizeDrag = null;
      syncDockLayout();
      drawer?.removeEventListener?.("click", handleClick);
      drawer?.removeEventListener?.("submit", handleSubmit);
      drawer?.removeEventListener?.("input", handleInput);
      drawer?.removeEventListener?.("keydown", handleKeydown);
      drawer?.removeEventListener?.("pointerdown", handlePointerDown);
      win?.removeEventListener?.("pointermove", handlePointerMove);
      win?.removeEventListener?.("pointerup", handlePointerUp);
      drawer?.remove?.();
    },
  };
}
