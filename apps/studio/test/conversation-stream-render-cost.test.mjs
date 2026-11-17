import test from "node:test";
import assert from "node:assert/strict";
import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";

test("phase, reasoning and text updates only rebuild the regions that changed", () => {
  let markdown = 0;
  let timeline = 0;
  let diagrams = 0;
  const nodes = Object.fromEntries(["text", "phase", "reasoning", "tool-progress"].map(key => [key, { innerHTML: "", textContent: "", dataset: {}, querySelectorAll: () => [] }]));
  const liveTurn = {};
  const state = createStudioState({ conversationStream: { requestId: "r", text: "A long response", reasoningProgress: "", phase: { phase: "working", summary: "Working" } } });
  const harness = createAppRenderHarness({ functions: ["updateConversationStreamDom"], exclude: ["cachedConversationLiveTurn", "renderConversationTurnTimelineBlock", "renderConversationReasoningProgress"], state,
    globals: {
      conversationStreamDomCache: new WeakMap(),
      document: { querySelector: selector => Object.entries(nodes).find(([key]) => selector.includes(`[data-conversation-stream-${key}]`) || selector.includes(`[data-conversation-${key}]`))?.[1] || null },
      CSS: { escape: text => text },
      shouldStickConversationToLatest: () => false,
      cachedConversationLiveTurn: () => liveTurn,
      renderMarkdown: text => { markdown += 1; return text; },
      renderConversationTurnTimelineBlock: () => { timeline += 1; return "Tools"; },
      renderConversationReasoningProgress: text => text,
      hydrateStructuredGenuiBlocks() {}, hydrateArtifactMermaidDiagrams: () => { diagrams += 1; },
    } });
  for (let i = 0; i < 100; i += 1) { state.conversationStream.reasoningProgress = `Working ${i}`; harness.fns.updateConversationStreamDom(); }
  assert.equal(markdown, 1);
  assert.equal(timeline, 1);
  assert.equal(diagrams, 0);
  state.conversationStream.text += " more text";
  harness.fns.updateConversationStreamDom();
  assert.equal(markdown, 2);
  assert.equal(timeline, 1);
  state.ui.conversationStepExpanded.step = true;
  harness.fns.updateConversationStreamDom();
  assert.equal(timeline, 2);
  state.conversationStream.completed = true;
  harness.fns.updateConversationStreamDom();
  harness.fns.updateConversationStreamDom();
  assert.equal(diagrams, 1, "diagram hydration starts only after completion and is not repeated");
});
