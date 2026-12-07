import assert from "node:assert/strict";
import test from "node:test";

import {
  createTerminalPanelState,
  formatTerminalOutputForChat,
  installWorkspaceTerminalPanel,
  navigateTerminalHistory,
  pushTerminalCommandHistory,
  renderAnsiToHtml,
  renderWorkspaceTerminalPanelMarkup,
  stripAnsiCodes,
} from "../src/workspace-terminal-panel.js";

test("renderAnsiToHtml escapes HTML first and converts SGR codes safely without XSS", () => {
  // Standard color + bold + reset
  const colored = renderAnsiToHtml("\x1b[1;32mPASS\x1b[0m all tests");
  assert.equal(colored, '<span class="ansi-bold ansi-fg-green">PASS</span> all tests');

  // Unclosed SGR sequence still produces well-formed HTML
  const unclosed = renderAnsiToHtml("\x1b[31merror line");
  assert.equal(unclosed, '<span class="ansi-fg-red">error line</span>');

  // HTML / XSS injection is escaped BEFORE spans are emitted, including split tags across ANSI codes
  const xss = renderAnsiToHtml('<\x1b[31mscript\x1b[0m>alert("xss")</script><img src=x onerror=alert(1)>');
  assert.ok(!xss.includes("<script>"));
  assert.ok(!xss.includes("<img "));
  assert.match(xss, /&lt;<span class="ansi-fg-red">script<\/span>&gt;/);
  assert.match(xss, /&lt;img src=x onerror=alert\(1\)&gt;/);

  // Extended 256-color and OSC/CSI control sequences are safely stripped without leaking raw ESC
  const noisy = renderAnsiToHtml("\x1b]0;Window Title\x07\x1b[2K\x1b[38;5;196mhello\x1b[0m");
  assert.equal(noisy, "hello");
  assert.ok(!noisy.includes("\x1b"));
});

test("command history tracks unique consecutive commands, bounds capacity, and navigates up/down restoring drafts", () => {
  let state = createTerminalPanelState();
  state = pushTerminalCommandHistory(state, "   ");
  assert.deepEqual(state.commandHistory, []);

  state = pushTerminalCommandHistory(state, "git status", 3);
  state = pushTerminalCommandHistory(state, "git status", 3); // consecutive duplicate skipped
  state = pushTerminalCommandHistory(state, "npm test", 3);
  state = pushTerminalCommandHistory(state, "ls -la", 3);
  state = pushTerminalCommandHistory(state, "pwd", 3);
  assert.deepEqual(state.commandHistory, ["npm test", "ls -la", "pwd"]);

  // Navigate up from an in-progress draft
  let nav = navigateTerminalHistory(state, "up", "git di");
  assert.equal(nav.value, "pwd");
  nav = navigateTerminalHistory(nav.state, "up");
  assert.equal(nav.value, "ls -la");
  nav = navigateTerminalHistory(nav.state, "up");
  assert.equal(nav.value, "npm test");
  // Clamps at oldest
  nav = navigateTerminalHistory(nav.state, "up");
  assert.equal(nav.value, "npm test");

  // Navigate back down and restore original draft
  nav = navigateTerminalHistory(nav.state, "down");
  assert.equal(nav.value, "ls -la");
  nav = navigateTerminalHistory(nav.state, "down");
  assert.equal(nav.value, "pwd");
  nav = navigateTerminalHistory(nav.state, "down");
  assert.equal(nav.value, "git di");
  assert.equal(nav.state.historyCursor, -1);
});

test("formatTerminalOutputForChat strips ANSI codes, formats metadata, and bounds long outputs", () => {
  const formatted = formatTerminalOutputForChat({
    command: "npm test",
    cwd: "C:/repo/app",
    stdout: "\x1b[32m3 passing\x1b[0m\n",
    stderr: "\x1b[31m1 warning\x1b[0m\n",
    exit_code: 0,
    timed_out: false,
  });
  assert.ok(!formatted.includes("\x1b"));
  assert.match(formatted, /Terminal output for `\$ npm test` \(cwd: `C:\/repo\/app`, exit 0\):/);
  assert.match(formatted, /3 passing/);
  assert.match(formatted, /\[stderr\]\n1 warning/);

  const empty = formatTerminalOutputForChat({
    command: "cd src",
    cwd: "C:/repo/app/src",
    stdout: "",
    stderr: "",
    exit_code: 0,
    timed_out: false,
  });
  assert.match(empty, /_\(no output\)_/);

  const bounded = formatTerminalOutputForChat({
    command: "cat big.log",
    cwd: "C:/repo",
    stdout: "Z".repeat(500),
    stderr: "",
    exit_code: 1,
    timed_out: false,
  }, 80);
  assert.match(bounded, /\.\.\. \[output truncated\]/);
  assert.equal(stripAnsiCodes("\x1b[1;33mwarn\x1b[0m"), "warn");
});

test("installWorkspaceTerminalPanel integrates open, exec, history keys, send-to-chat, clear, dock, and closeSession", async () => {
  const listeners = new Map();
  const fakeInput = {
    value: "",
    disabled: false,
    focused: false,
    focus() { this.focused = true; },
    matches: (sel) => sel === "[data-terminal-input]",
  };
  const fakeLog = { scrollHeight: 240, scrollTop: 0 };
  let removed = false;
  const fakeDrawer = {
    className: "",
    hidden: true,
    innerHTML: "",
    attributes: {},
    setAttribute(k, v) { this.attributes[k] = v; },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    querySelector(sel) {
      if (sel === "[data-terminal-input]") return fakeInput;
      if (sel === ".workspace-terminal-log") return fakeLog;
      return null;
    },
    remove() { removed = true; },
  };
  let appended = null;
  const fakeDoc = {
    body: { appendChild(el) { appended = el; } },
    createElement() { return fakeDrawer; },
  };

  const apiCalls = [];
  const sentToChat = [];
  let closedOnServer = false;

  const panel = installWorkspaceTerminalPanel({
    documentRef: fakeDoc,
    getActiveSessionId: () => "sess-42",
    onSendToChat: (markdown, entry) => sentToChat.push({ markdown, entry }),
    request: async (url, options = {}) => {
      apiCalls.push({ url, method: options.method || "GET", body: options.body || null });
      if (url.endsWith("/terminal/history")) {
        return {
          session_id: "sess-42",
          cwd: "/workspace",
          running: false,
          workspace_available: true,
          entries: closedOnServer ? [] : [],
        };
      }
      if (url.endsWith("/terminal/exec")) {
        const parsed = JSON.parse(options.body);
        return {
          entry_id: "term_1",
          command: parsed.command,
          cwd: "/workspace/src",
          stdout: "\x1b[32mok\x1b[0m\n",
          stderr: "",
          exit_code: 0,
          timed_out: false,
          duration_ms: 14,
          truncated: false,
          executed_at: "2026-12-01T00:00:00.000Z",
        };
      }
      if (url.endsWith("/terminal/close")) {
        closedOnServer = true;
        return { session_id: "sess-42", closed: true };
      }
      throw new Error(`Unexpected request: ${url}`);
    },
  });

  assert.equal(appended, fakeDrawer);
  assert.equal(fakeDrawer.hidden, true);

  await panel.open();
  assert.equal(fakeDrawer.hidden, false);
  assert.equal(panel.getState().cwd, "/workspace");
  assert.equal(panel.getState().workspaceAvailable, true);
  assert.match(fakeDrawer.innerHTML, /Workspace Terminal/);

  // Execute command via execCommand
  const entry = await panel.execCommand("npm test");
  assert.equal(entry.entry_id, "term_1");
  assert.equal(panel.getState().cwd, "/workspace/src");
  assert.equal(panel.getState().entries.length, 1);
  assert.equal(fakeLog.scrollTop, 240);
  assert.match(fakeDrawer.innerHTML, /ansi-fg-green/);
  assert.match(fakeDrawer.innerHTML, /data-action="send-terminal-entry-to-chat"/);

  // ArrowUp recalls command from history
  fakeInput.value = "";
  listeners.get("keydown")({
    key: "ArrowUp",
    preventDefault() {},
    target: fakeInput,
  });
  assert.equal(fakeInput.value, "npm test");

  // Clicking "Send output to chat" calls onSendToChat
  listeners.get("click")({
    target: {
      closest: (sel) => (
        sel === '[data-action="send-terminal-entry-to-chat"]'
          ? { getAttribute: (name) => (name === "data-entry-id" ? "term_1" : null) }
          : null
      ),
    },
  });
  assert.equal(sentToChat.length, 1);
  assert.match(sentToChat[0].markdown, /Terminal output for `\$ npm test`/);
  assert.match(sentToChat[0].markdown, /\nok\n/);

  // Toggle dock
  listeners.get("click")({
    target: { closest: (sel) => (sel === '[data-action="toggle-terminal-dock"]' ? {} : null) },
  });
  assert.equal(panel.getState().docked, true);
  assert.match(fakeDrawer.className, /is-docked/);

  // Clear local log
  panel.clearLog();
  assert.equal(panel.getState().entries.length, 0);

  // Close session posts to /terminal/close
  await panel.closeSession();
  assert.equal(closedOnServer, true);
  assert.ok(apiCalls.some((c) => c.url === "/api/sessions/sess-42/terminal/close" && c.method === "POST"));

  // Markup renderer escapes untrusted cwd and error
  const safeHtml = renderWorkspaceTerminalPanelMarkup({
    ...createTerminalPanelState(),
    open: true,
    cwd: "/repo/<img src=x onerror=alert(1)>",
    error: "<script>bad()</script>",
  });
  assert.ok(!safeHtml.includes("<script>"));
  assert.ok(!safeHtml.includes("<img "));

  panel.destroy();
  assert.equal(removed, true);
  assert.equal(listeners.size, 0);
});
