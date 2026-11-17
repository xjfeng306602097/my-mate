import test from "node:test";
import assert from "node:assert/strict";
import { renderConversationWorkflowLinks } from "../src/session-workflow-history.js";
import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";

test("web pages and files share the conversation tablist without a second browser tablist", () => {
  const html = renderConversationWorkflowLinks({ session: { session_id: "task-1" } }, null, null,
    { taskId: "task-1", previewSessionId: "browser-1", status: "ready", expanded: true, activeTabId: "tab-2", tabs: [{ tab_id: "tab-1", title: "Home" }, { tab_id: "tab-2", title: "Board <draft>" }] },
    { files: [{ id: "file-1", name: "notes.md" }] });
  assert.equal((html.match(/role="tablist"/g) || []).length, 1);
  assert.match(html, /data-tab-id="tab-2"[^>]*>.*Board &lt;draft&gt;/s);
  assert.match(html, /data-action="workspace-file-select"/);
  assert.match(html, /notes\.md/);
  assert.doesNotMatch(html, />Browser<\/span>/);
  const tabs = html.slice(html.indexOf('role="tablist"'), html.lastIndexOf('</div>'));
  assert.match(tabs, /data-action="browser-tab-switch"/);
});

test("docked browser has compact chrome, an accessible menu and DevTools for its current page", () => {
  const state = createStudioState({ workspaceDetail: { session: { session_id: "task-1" } }, browserPreview: { taskId: "task-1", previewSessionId: "browser-1", status: "ready", expanded: true, menuOpen: true } });
  const { fns } = createAppRenderHarness({ functions: ["renderTaskBrowserPanel"], state, globals: { window: { innerWidth: 1440, innerHeight: 900 }, desktopHost: { preview: {} } } });
  const html = fns.renderTaskBrowserPanel();
  assert.doesNotMatch(html, /browser-panel-header|browser-tab-strip/);
  assert.match(html, /data-action="browser-menu-toggle"/);
  assert.match(html, /role="menuitem" data-action="task-preview-devtools"/);
  assert.match(html, /data-action="browser-panel-focus"/);
  assert.equal((html.match(/data-task-preview-slot/g) || []).length, 1);
});

test("native refresh waits for a pressed browser control to finish its click", () => {
  const frames = [];
  const { fns, sandbox } = createAppRenderHarness({
    functions: ["renderTaskWorkspaceSurface", "finishBrowserChromePointer"],
    state: createStudioState(),
    globals: { browserChromePointerId: 7, browserChromeRenderPending: false, window: { requestAnimationFrame: callback => frames.push(callback) } },
  });
  fns.renderTaskWorkspaceSurface();
  assert.equal(sandbox.browserChromeRenderPending, true);
  fns.finishBrowserChromePointer({ pointerId: 8 });
  assert.equal(sandbox.browserChromePointerId, 7);
  fns.finishBrowserChromePointer({ pointerId: 7 });
  assert.equal(sandbox.browserChromePointerId, null);
  assert.equal(frames.length, 1, "deferred refresh runs after the click, rather than in pointerup");
});
