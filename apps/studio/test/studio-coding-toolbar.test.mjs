import assert from "node:assert/strict";
import test from "node:test";

import {
  createCodingToolbarState,
  decorateMessageWithWorktreeDirective,
  installStudioCodingToolbar,
  renderTaskWorkspaceCodingStrip,
} from "../src/studio-coding-toolbar.js";

test("createCodingToolbarState returns clean default state objects", () => {
  const first = createCodingToolbarState();
  const second = createCodingToolbarState();

  assert.deepEqual(first, {
    worktreeEnabled: false,
    worktreeBaseBranch: "",
  });
  assert.notEqual(first, second);
});

test("renderTaskWorkspaceCodingStrip renders Terminal toggle and worktree toggle when no binding exists", () => {
  const closedHtml = renderTaskWorkspaceCodingStrip({
    session: { session_id: "sess-1", metadata: {} },
    toolbarState: createCodingToolbarState(),
    terminalOpen: false,
  });

  assert.match(closedHtml, /<div class="studio-coding-strip" data-studio-coding-strip="true"/u);
  assert.match(closedHtml, /data-action="toggle-workspace-terminal"/u);
  assert.match(closedHtml, /aria-pressed="false"/u);
  assert.match(closedHtml, />Terminal</u);
  assert.doesNotMatch(closedHtml, />Hide terminal</u);
  assert.match(closedHtml, /class="worktree-toggle-control"/u);
  assert.match(closedHtml, /data-worktree-enabled="false"/u);
  assert.match(closedHtml, /data-field="worktree\.enabled"/u);
  assert.match(closedHtml, /data-field="worktree\.baseBranch"/u);
  assert.match(closedHtml, /disabled aria-disabled="true"/u);
  assert.doesNotMatch(closedHtml, /class="worktree-session-badge"/u);

  const openEnabledHtml = renderTaskWorkspaceCodingStrip({
    session: null,
    toolbarState: {
      worktreeEnabled: true,
      worktreeBaseBranch: 'release/"v2<rc>"',
    },
    terminalOpen: true,
  });

  assert.match(openEnabledHtml, /studio-coding-terminal-btn is-active/u);
  assert.match(openEnabledHtml, /aria-pressed="true"/u);
  assert.match(openEnabledHtml, />Hide terminal</u);
  assert.match(openEnabledHtml, /data-worktree-enabled="true"/u);
  assert.match(openEnabledHtml, /data-field="worktree\.enabled" checked/u);
  assert.doesNotMatch(openEnabledHtml, /disabled aria-disabled="true"/u);
  assert.match(openEnabledHtml, /value="release\/&quot;v2&lt;rc&gt;&quot;"/u);
});

test("renderTaskWorkspaceCodingStrip switches to worktree session badge when a binding exists", () => {
  const session = {
    session_id: "sess-42",
    metadata: {
      worktree: {
        worktree_path: "C:/tmp/my-mate-worktrees/sess-42/feat-auth",
        branch: "mymate/feat-<script>x</script>",
        base_ref: "main",
        dirty: true,
        changed_count: 3,
      },
    },
  };

  const html = renderTaskWorkspaceCodingStrip({
    session,
    toolbarState: { worktreeEnabled: true, worktreeBaseBranch: "develop" },
    terminalOpen: false,
  });

  assert.match(html, /data-action="toggle-workspace-terminal"/u);
  assert.match(html, /class="worktree-session-badge"/u);
  assert.match(html, /Isolated · 3 changed/u);
  assert.match(html, /mymate\/feat-&lt;script&gt;x&lt;\/script&gt;/u);
  assert.doesNotMatch(html, /<script>/u);
  assert.match(html, /data-action="inspect-worktree"/u);
  assert.match(html, /data-action="remove-worktree"/u);
  assert.doesNotMatch(html, /class="worktree-toggle-control"/u);

  // Also works when passed a workspaceDetail wrapper containing `{ session }`
  const wrappedHtml = renderTaskWorkspaceCodingStrip({
    session: { session },
    toolbarState: createCodingToolbarState(),
    terminalOpen: true,
  });
  assert.match(wrappedHtml, /class="worktree-session-badge"/u);
  assert.match(wrappedHtml, />Hide terminal</u);
});

test("renderTaskWorkspaceCodingStrip forwards custom escapeHtml helper", () => {
  const seen = [];
  const customEscape = (value) => {
    seen.push(value);
    return `ESC(${value})`;
  };

  const html = renderTaskWorkspaceCodingStrip({
    session: null,
    toolbarState: { worktreeEnabled: true, worktreeBaseBranch: "main" },
    terminalOpen: false,
    escapeHtml: customEscape,
  });

  assert.ok(seen.includes("main"));
  assert.match(html, /value="ESC\(main\)"/u);
});

test("decorateMessageWithWorktreeDirective leaves messages untouched when disabled or empty", () => {
  assert.equal(decorateMessageWithWorktreeDirective("Fix tests", null), "Fix tests");
  assert.equal(
    decorateMessageWithWorktreeDirective("Fix tests", createCodingToolbarState()),
    "Fix tests",
  );
  assert.equal(
    decorateMessageWithWorktreeDirective("Fix tests", { worktreeEnabled: false, worktreeBaseBranch: "main" }),
    "Fix tests",
  );
  assert.equal(
    decorateMessageWithWorktreeDirective("", { worktreeEnabled: true, worktreeBaseBranch: "main" }),
    "",
  );
  assert.equal(
    decorateMessageWithWorktreeDirective("   \n  ", { worktreeEnabled: true, worktreeBaseBranch: "main" }),
    "   \n  ",
  );
});

test("decorateMessageWithWorktreeDirective injects directive cleanly when enabled and is idempotent", () => {
  const defaultDecorated = decorateMessageWithWorktreeDirective("Refactor auth middleware", {
    worktreeEnabled: true,
    worktreeBaseBranch: "",
  });

  assert.ok(defaultDecorated.startsWith("Refactor auth middleware\n\n[Git Worktree Isolation]\n"));
  assert.match(defaultDecorated, /base ref: HEAD/u);
  assert.match(defaultDecorated, /workspace_git_worktree/u);

  const customDecorated = decorateMessageWithWorktreeDirective("Add billing webhook tests", {
    worktreeEnabled: true,
    worktreeBaseBranch: "  release/v3  ",
  });

  assert.ok(customDecorated.startsWith("Add billing webhook tests\n\n[Git Worktree Isolation]\n"));
  assert.match(customDecorated, /base ref: release\/v3/u);

  // Calling twice with the same or updated toolbarState must be strictly idempotent
  const twiceSame = decorateMessageWithWorktreeDirective(customDecorated, {
    worktreeEnabled: true,
    worktreeBaseBranch: "release/v3",
  });
  assert.equal(twiceSame, customDecorated);

  const twiceDifferentBranch = decorateMessageWithWorktreeDirective(customDecorated, {
    worktreeEnabled: true,
    worktreeBaseBranch: "main",
  });
  assert.equal(twiceDifferentBranch, customDecorated);
  assert.equal(
    (twiceSame.match(/\[Git Worktree Isolation\]/gu) || []).length,
    1,
  );
});

test("installStudioCodingToolbar handles terminal click, worktree checkbox/branch changes, and destroy()", () => {
  const listeners = new Map();
  const container = {
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (listeners.get(type) === fn) listeners.delete(type);
    },
  };

  let state = createCodingToolbarState();
  const setCalls = [];
  const changeCalls = [];
  const terminalToggles = [];

  const controller = installStudioCodingToolbar({
    container,
    getState: () => state,
    setState: (next) => {
      state = next;
      setCalls.push(next);
    },
    onToggleTerminal: (event) => {
      terminalToggles.push(event);
    },
    onChange: (next) => {
      changeCalls.push(next);
    },
  });

  assert.equal(listeners.size, 3);

  // 1. Click on nested span inside terminal toggle button triggers onToggleTerminal
  const toggleBtn = { disabled: false };
  const toggleClickEvent = {
    target: {
      closest: (sel) => (sel === '[data-action="toggle-workspace-terminal"]' ? toggleBtn : null),
    },
  };
  listeners.get("click")(toggleClickEvent);
  assert.equal(terminalToggles.length, 1);
  assert.equal(terminalToggles[0], toggleClickEvent);

  // Disabled terminal toggle button does not trigger callback
  listeners.get("click")({
    target: {
      closest: (sel) => (sel === '[data-action="toggle-workspace-terminal"]' ? { disabled: true } : null),
    },
  });
  assert.equal(terminalToggles.length, 1);

  // Unrelated click is ignored
  listeners.get("click")({
    target: { closest: () => null },
  });
  assert.equal(terminalToggles.length, 1);

  // 2. Checkbox change on data-field="worktree.enabled"
  listeners.get("change")({
    target: {
      checked: true,
      matches: (sel) => sel === '[data-field="worktree.enabled"]',
    },
  });
  assert.deepEqual(state, { worktreeEnabled: true, worktreeBaseBranch: "" });
  assert.equal(setCalls.length, 1);
  assert.equal(changeCalls.length, 1);

  // 3. Live input typing on data-field="worktree.baseBranch" updates state without triggering full rerender onChange
  listeners.get("input")({
    target: {
      value: "release/v2",
      matches: (sel) => sel === '[data-field="worktree.baseBranch"]',
    },
  });
  assert.deepEqual(state, { worktreeEnabled: true, worktreeBaseBranch: "release/v2" });
  assert.equal(setCalls.length, 2);
  assert.equal(changeCalls.length, 1);

  // Blurring after input with an unchanged value must not trigger a redundant rerender (which would swallow clicks)
  listeners.get("change")({
    target: {
      value: "release/v2",
      dataset: { field: "worktree.baseBranch" },
    },
  });
  assert.equal(changeCalls.length, 1);

  // Committed change event with a newly altered value updates state AND notifies onChange
  listeners.get("change")({
    target: {
      value: "release/v2-hotfix",
      dataset: { field: "worktree.baseBranch" },
    },
  });
  assert.deepEqual(state, { worktreeEnabled: true, worktreeBaseBranch: "release/v2-hotfix" });
  assert.equal(setCalls.length, 4);
  assert.equal(changeCalls.length, 2);

  // Also handles worktree-session-model's native data-action attributes seamlessly
  listeners.get("change")({
    target: {
      checked: false,
      matches: (sel) => sel === '[data-action="toggle-worktree-isolation"]',
    },
  });
  assert.deepEqual(state, { worktreeEnabled: false, worktreeBaseBranch: "release/v2-hotfix" });
  assert.equal(changeCalls.length, 3);

  // 4. destroy() unregisters all listeners cleanly and is idempotent
  const savedClick = listeners.get("click");
  const savedChange = listeners.get("change");
  controller.destroy();
  assert.equal(listeners.size, 0);

  // Calling stale handler references or destroy() again is a safe no-op
  savedClick(toggleClickEvent);
  savedChange({
    target: {
      checked: true,
      matches: (sel) => sel === '[data-field="worktree.enabled"]',
    },
  });
  controller.destroy();
  assert.equal(terminalToggles.length, 1);
  assert.equal(state.worktreeEnabled, false);
});

test("installStudioCodingToolbar handles missing container gracefully", () => {
  const noop = installStudioCodingToolbar();
  assert.deepEqual(noop.getState(), { worktreeEnabled: false, worktreeBaseBranch: "" });
  assert.doesNotThrow(() => noop.destroy());
});
