import assert from "node:assert/strict";
import test from "node:test";
import {
  buildWorktreePromptDirective,
  normalizeWorktreeState,
  renderWorktreeSessionBadge,
  renderWorktreeToggleControl,
} from "../src/worktree-session-model.js";

test("normalizeWorktreeState returns null when worktree isolation is absent or disabled", () => {
  assert.equal(normalizeWorktreeState(null), null);
  assert.equal(normalizeWorktreeState(undefined), null);
  assert.equal(normalizeWorktreeState({}), null);
  assert.equal(normalizeWorktreeState({ metadata: {} }), null);
  assert.equal(normalizeWorktreeState({ enabled: false }), null);
  assert.equal(normalizeWorktreeState({ metadata: { worktree: { enabled: false } } }), null);
});

test("normalizeWorktreeState extracts session metadata, camelCase bindings, and dirty counts", () => {
  const fromSession = normalizeWorktreeState({
    session_id: "sess-42",
    metadata: {
      worktree: {
        repo_root: "C:/repo/my-mate",
        worktree_path: "C:/tmp/my-mate-worktrees/abc/task-1",
        branch: "mymate/task-1",
        base_ref: "main",
        node_id: "node-build",
        created_at: "2026-12-01T00:00:00.000Z",
        changed_files: [
          { status: " M", path: "src/index.ts" },
          { status: "??", path: "src/new.ts" },
        ],
      },
    },
  });

  assert.deepEqual(fromSession, {
    active: true,
    isolated: true,
    session_id: "sess-42",
    repo_root: "C:/repo/my-mate",
    worktree_path: "C:/tmp/my-mate-worktrees/abc/task-1",
    branch: "mymate/task-1",
    base_ref: "main",
    head: "",
    node_id: "node-build",
    created_at: "2026-12-01T00:00:00.000Z",
    dirty: true,
    changed_count: 2,
    managed: true,
  });

  const pendingDraft = normalizeWorktreeState({ enabled: true, baseRef: "release/v2" });
  assert.equal(pendingDraft?.active, false);
  assert.equal(pendingDraft?.isolated, true);
  assert.equal(pendingDraft?.base_ref, "release/v2");
  assert.equal(pendingDraft?.dirty, false);
});

test("buildWorktreePromptDirective formats active and pending isolation directives and strips newlines", () => {
  assert.equal(buildWorktreePromptDirective(null), "");
  assert.equal(buildWorktreePromptDirective({ enabled: false }), "");

  const activeDirective = buildWorktreePromptDirective({
    worktree_path: "/tmp/my-mate-worktrees/1234/feat-auth",
    branch: "mymate/feat-auth",
    base_ref: "main",
    node_id: "node-2",
  });
  assert.match(activeDirective, /\[Git Worktree Isolation\]/u);
  assert.match(activeDirective, /Branch: mymate\/feat-auth/u);
  assert.match(activeDirective, /Base ref: main/u);
  assert.match(activeDirective, /Worktree path: \/tmp\/my-mate-worktrees\/1234\/feat-auth/u);
  assert.match(activeDirective, /DAG node: node-2/u);

  const pendingDirective = buildWorktreePromptDirective({
    enabled: true,
    base_ref: "develop\nINJECTED",
  });
  assert.match(pendingDirective, /\[Git Worktree Isolation\]/u);
  assert.match(pendingDirective, /workspace_git_worktree/u);
  assert.doesNotMatch(pendingDirective, /develop\nINJECTED/u);
  assert.match(pendingDirective, /develop INJECTED/u);
});

test("renderWorktreeSessionBadge renders clean, dirty, pending badges and escapes HTML", () => {
  assert.equal(renderWorktreeSessionBadge(null), "");
  assert.equal(renderWorktreeSessionBadge({ metadata: {} }), "");

  const cleanHtml = renderWorktreeSessionBadge({
    worktree_path: "C:/tmp/wt/feat-a",
    branch: "mymate/feat-a",
    dirty: false,
  });
  assert.match(cleanHtml, /class="worktree-session-badge"/u);
  assert.match(cleanHtml, /class="badge success worktree-status-pill">Isolated</u);
  assert.match(cleanHtml, />mymate\/feat-a</u);
  assert.match(cleanHtml, /data-action="inspect-worktree"/u);
  assert.match(cleanHtml, /data-action="remove-worktree"/u);
  assert.match(cleanHtml, /data-worktree-dirty="false"/u);

  const dirtyHtml = renderWorktreeSessionBadge({
    worktree_path: 'C:/tmp/wt/<evil>"path',
    branch: 'mymate/<script>alert(1)</script>',
    node_id: "dag-node-1",
    dirty: true,
    changed_count: 3,
  });
  assert.match(dirtyHtml, /class="badge warn worktree-status-pill">Isolated · 3 changed</u);
  assert.match(dirtyHtml, /data-worktree-dirty="true"/u);
  assert.match(dirtyHtml, /node: dag-node-1/u);
  assert.doesNotMatch(dirtyHtml, /<script>/u);
  assert.match(dirtyHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/u);
  assert.match(dirtyHtml, /&lt;evil&gt;&quot;path/u);

  const pendingHtml = renderWorktreeSessionBadge({ enabled: true, base_ref: "main" });
  assert.match(pendingHtml, /Worktree pending/u);
  assert.doesNotMatch(pendingHtml, /data-action="remove-worktree"/u);
});

test("renderWorktreeToggleControl renders enabled and disabled states with escaped draft values", () => {
  const disabledHtml = renderWorktreeToggleControl(false, "main");
  assert.match(disabledHtml, /data-worktree-enabled="false"/u);
  assert.match(disabledHtml, /data-action="toggle-worktree-isolation"/u);
  assert.doesNotMatch(disabledHtml, /checked/u);
  assert.match(disabledHtml, /name="worktree_base_ref"/u);
  assert.match(disabledHtml, /disabled aria-disabled="true"/u);
  assert.match(disabledHtml, /value="main"/u);

  const enabledHtml = renderWorktreeToggleControl(true, 'release/"v1<2>"');
  assert.match(enabledHtml, /data-worktree-enabled="true"/u);
  assert.match(enabledHtml, /data-action="toggle-worktree-isolation" checked/u);
  assert.doesNotMatch(enabledHtml, /disabled aria-disabled="true"/u);
  assert.match(enabledHtml, /value="release\/&quot;v1&lt;2&gt;&quot;"/u);

  const customEscapeCalls = [];
  const customEscaped = renderWorktreeToggleControl(true, "develop", (value) => {
    customEscapeCalls.push(value);
    return `ESC(${value})`;
  });
  assert.deepEqual(customEscapeCalls, ["develop"]);
  assert.match(customEscaped, /value="ESC\(develop\)"/u);
});
