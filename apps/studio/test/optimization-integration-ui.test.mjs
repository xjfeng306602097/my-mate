import assert from "node:assert/strict";
import test from "node:test";

import { appendStructuredGenui } from "../src/genui-renderer.js";
import { createAppRenderHarness, createStudioState, readAppSource } from "./helpers/app-render-harness.mjs";

class Element {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.className = "";
    this.textContent = "";
    this.parentElement = null;
    this.replacement = null;
    this.replaceCount = 0;
  }

  append(...items) {
    for (const item of items) {
      item.parentElement = this;
      this.children.push(item);
    }
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  replaceWith(element) {
    this.replacement = element;
    this.replaceCount += 1;
  }
}

function genuiHydrationHarness(payload) {
  const documentRef = { createElement: (tagName) => new Element(tagName) };
  const pre = new Element("pre");
  const code = new Element("code");
  code.className = "language-genui";
  code.textContent = payload;
  code.parentElement = pre;
  const root = { querySelectorAll: () => [code] };
  const harness = createAppRenderHarness({
    functions: ["hydrateStructuredGenuiBlocks"],
    globals: { appendStructuredGenui, document: documentRef },
  });
  return { root, pre, hydrateStructuredGenuiBlocks: harness.fns.hydrateStructuredGenuiBlocks };
}

test("app hydration replaces a fenced GenUI block once with guarded structured DOM", () => {
  const harness = genuiHydrationHarness(JSON.stringify({
    version: 1,
    components: [{ type: "stat", label: "Open", value: "3" }],
  }));
  harness.hydrateStructuredGenuiBlocks(harness.root);
  assert.equal(harness.pre.replaceCount, 1);
  assert.equal(harness.pre.replacement.className, "genui-host");
  assert.equal(harness.pre.replacement.children[0].className, "genui-root");
  harness.hydrateStructuredGenuiBlocks(harness.root);
  assert.equal(harness.pre.replaceCount, 1, "an already hydrated code block must not mount twice");
});

test("app hydration turns an illegal GenUI fence into the deterministic fallback", () => {
  const harness = genuiHydrationHarness('{"version":1,"components":[{"type":"button"}]}');
  harness.hydrateStructuredGenuiBlocks(harness.root);
  const fallback = harness.pre.replacement.children[0];
  assert.equal(fallback.attributes["data-genui-fallback"], "true");
  assert.equal(fallback.textContent, "Structured content unavailable.");
});

test("composer @ trigger supports spaces and CJK without treating email text as a reference", () => {
  const harness = createAppRenderHarness({ functions: ["workspaceMentionTrigger"] });
  const text = "请参考 @docs/产品 说明.md";
  const trigger = harness.fns.workspaceMentionTrigger(text, text.length);
  assert.equal(trigger.query, "docs/产品 说明.md");
  assert.equal(trigger.start, 4);
  assert.equal(trigger.end, text.length);
  assert.equal(harness.fns.workspaceMentionTrigger("mail user@example.com", 21), null);
});

test("shared app integration keeps references capability-scoped and Workbench read-only", () => {
  const source = readAppSource();
  assert.match(source, /desktopHost\.workspace\.references\(\{ capabilityId, refresh \}\)/);
  assert.match(source, /await materializeWorkspaceMentions\(\{/);
  const mentionStart = source.indexOf("async function ensureWorkspaceReferenceIndex");
  const mentionEnd = source.indexOf("async function openDesktopWorkspaceExternal", mentionStart);
  assert.ok(!source.slice(mentionStart, mentionEnd).includes("workspace_search"), "@ filtering must not dispatch workspace_search per keystroke");
  assert.match(source, /data-action="select-task-workspace-view"/);
  assert.doesNotMatch(source, /projectTaskWorkbenchProcesses/);
  assert.match(source, /taskWorkbenchModel\.disposeSession\(sessionId\)/);
  assert.match(source, /taskWorkbenchModel\.openView/);
});

test("a delayed Workspace mention response cannot cross the selected capability", async () => {
  let resetCount = 0;
  let readCount = 0;
  const state = createStudioState({
    selectedSessionId: "session-b",
    desktop: { available: true, workspace: { capabilityId: "workspace-b" } },
    workspaceDetail: { session: { session_id: "session-b" }, attachments: [] },
    workspaceMentions: { selectionCapabilityId: "workspace-a", composer: { parts: [] } },
  });
  const { fns } = createAppRenderHarness({
    functions: ["materializeWorkspaceMentions"],
    globals: {
      desktopHost: {
        workspace: {
          readText: async () => { readCount += 1; return { content: "crossed" }; },
        },
      },
      ownsTaskWorkspaceSelection: () => true,
      resetWorkspaceMentionComposer: () => { resetCount += 1; },
      createWorkspaceMentionComposer: () => ({ parts: [] }),
    },
    state,
  });

  await assert.rejects(
    fns.materializeWorkspaceMentions({
      workspace: state.desktop.workspace,
      sessionId: "session-b",
      relativePaths: ["notes.txt"],
      mentionCapabilityId: "workspace-a",
    }),
    /Workspace changed after these file references were selected/,
  );
  assert.equal(readCount, 0);
  assert.equal(resetCount, 0, "the extracted production reset helper owns the reset; the stub must not mask it");
  assert.equal(state.workspaceMentions.selectionCapabilityId, "");
});

test("proposal cards translate internal orchestration modes into user-facing execution labels", () => {
  const source = readAppSource();
  const start = source.indexOf("function renderDagProposalSummary");
  const end = source.indexOf("function render", start + 1);
  const proposal = source.slice(start, end > start ? end : start + 12_000);
  assert.match(proposal, /const publicPlanLabel =/);
  assert.match(proposal, /const publicDecisionLabel =/);
  assert.doesNotMatch(proposal, /\$\{escapeHtml\(activeProposal\.orchestration_decision\?\.mode/);
});
