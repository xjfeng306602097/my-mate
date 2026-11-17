import test from "node:test";
import assert from "node:assert/strict";

import { createAppRenderHarness, createStudioState, readAppSource, readSource } from "./helpers/app-render-harness.mjs";

test("messages sent during an active turn are queued in FIFO order", () => {
  const state = createStudioState({
    selectedSessionId: "session-1",
    conversationStream: { sessionId: "session-1", completed: false },
    conversationQueue: [],
    conversationQueueSessionId: "",
    planner: { intent: "" },
  });
  const harness = createAppRenderHarness({
    functions: ["enqueueConversationMessage"],
    globals: {
      getWorkspaceSessionId: () => "session-1",
      taskComposerContinuityByScope: new Map(),
      conversationQueueDrainingSessions: new Set(),
    },
    state,
  });

  assert.equal(harness.fns.enqueueConversationMessage("first"), true);
  assert.equal(harness.fns.enqueueConversationMessage("second"), true);
  assert.deepEqual(Array.from(state.conversationQueue, (item) => item.content), ["first", "second"]);
  assert.equal(state.conversationQueueSessionId, "session-1");
});

test("conversation composer accepts clipboard files and keeps the send button during a live turn", () => {
  const source = readAppSource();
  assert.match(source, /document\.addEventListener\("paste"/);
  assert.match(source, /const clipboard = event\.clipboardData/);
  assert.match(source, /data-action="orchestrator-send-message"[\s\S]*?\$\{sendDisabled \? "disabled"/);
  assert.match(source, /data-action="interrupt-conversation"[\s\S]*?data-action="orchestrator-send-message"/);
});

test("task layout reserves the activity rail only when the rail has content", () => {
  const state = createStudioState({
    planner: { activeProposal: null },
    ui: { taskRailVisibilityTouched: false, taskRailCollapsed: false },
  });
  const harness = createAppRenderHarness({
    functions: ["taskRailIsVisible"],
    exclude: ["hasTaskActivity", "taskRailIsCollapsed", "buildTaskResultItems"],
    globals: {
      hasTaskActivity: (detail) => detail?.hasActivity === true,
      taskRailIsCollapsed: () => false,
      buildTaskResultItems: (detail) => ({ resultItems: detail?.files || [] }),
    },
    state,
  });
  assert.equal(harness.fns.taskRailIsVisible({ hasActivity: false }), false);
  assert.equal(harness.fns.taskRailIsVisible({ hasActivity: true }), true);
  assert.equal(harness.fns.taskRailIsVisible({ hasActivity: false, files: [{ title: "report.md" }] }), true);
});

test("conversation Markdown routes Mermaid blocks through the shared hydration path", () => {
  const source = readSource("src/artifact-markdown-renderer.js");
  const appSource = readAppSource();
  assert.match(source, /replaceMermaidCodeBlocks\(template\.content\)/);
  assert.match(source, /className = "artifact-mermaid conversation-mermaid"/);
  assert.match(appSource, /void hydrateArtifactMermaidDiagrams\(\);/);
});

test("Mermaid diagrams expose independent zoom and pan controls", () => {
  const source = readSource("src/artifact-markdown-renderer.js");
  const appSource = readAppSource();
  assert.match(source, /action: "zoom-mermaid-out"/);
  assert.match(source, /action: "zoom-mermaid-in"/);
  assert.match(source, /action: "reset-mermaid-viewport"/);
  assert.match(source, /const MERMAID_MIN_ZOOM = 0\.5/);
  assert.match(source, /const MERMAID_MAX_ZOOM = 4/);
  assert.match(source, /data\.mermaidScale|dataset\.mermaidScale/);
  assert.match(appSource, /document\.addEventListener\("wheel"[\s\S]*?artifact-mermaid-canvas/);
  assert.match(appSource, /document\.addEventListener\("pointerdown"[\s\S]*?artifact-mermaid-canvas/);
  assert.match(source, /translate3d\(\$\{panX\}px, \$\{panY\}px, 0\) scale\(\$\{scale\}\)/);
});
