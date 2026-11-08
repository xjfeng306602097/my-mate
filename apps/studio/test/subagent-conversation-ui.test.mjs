import assert from "node:assert/strict";
import test from "node:test";
import { agentFieldLabel, buildSubAgentConversationPresentation, visibleAgentResultEntries } from "../src/agent-conversation-presenter.js";
import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";

test("full child Session shows assignment and one readable final reply, not a duplicate Result panel", () => {
  const globals = { agentFieldLabel, buildSubAgentConversationPresentation, visibleAgentResultEntries,
    escapeHtml: value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;"),
    renderMarkdown: value => `<markdown>${value}</markdown>`,
    formatWorkspaceTimestamp: value => value,
    conversationTimelineProjection: () => ({ turns: [] }),
    renderConversationChangeReceipt: () => "" };
  const { fns } = createAppRenderHarness({ functions: ["renderSubAgentTaskConversation"], exclude: Object.keys(globals), globals,
    state: createStudioState({ workspaceDetail: { session: { session_id: "child", current_goal: "Inspect the backend.",
      metadata: { subagent: true, agent_binding_snapshot: { agent_name: "Backend" } } } } }) });
  const html = fns.renderSubAgentTaskConversation([
    { role: "user", kind: "text", content: { text: 'Internal setup.\n\nNode-local execution contract (authoritative assignment):\n{"node_id":"wire-only"}' } },
    { role: "orchestrator", kind: "text", content: { text: '## Done\n\nChecked the backend.\n\n{"facts":["All checks passed"],"session_id":"wire-only"}' } },
  ]);
  assert.match(html, /Inspect the backend\./);
  assert.match(html, /Final reply/);
  assert.match(html, /Checked the backend\./);
  assert.match(html, /<dt>Facts<\/dt>/);
  assert.equal((html.match(/All checks passed/g) || []).length, 1);
  assert.doesNotMatch(html, /wire-only|Internal setup|output schema|agent-readable-result/);
});

test("child header identifies its Agent and frozen model while connections are loading", () => {
  const globals = { getTaskConversationTarget: () => null, escapeHtml: value => String(value ?? "") };
  const { fns } = createAppRenderHarness({ functions: ["renderTaskHeaderContext"], exclude: Object.keys(globals), globals });
  const child = fns.renderTaskHeaderContext({ session: { metadata: { subagent: true,
    conversation_model: "changed-model", agent_binding_snapshot: { agent_name: "Clock Worker", model: "deepseek-flash" } } } });
  assert.match(child, /Clock Worker/);
  assert.match(child, /Model: deepseek-flash/);
  assert.doesNotMatch(child, /Main Agent|changed-model|Model not selected/);
  const parent = fns.renderTaskHeaderContext({ session: { metadata: { conversation_model: "deepseek-v4-pro" } } });
  assert.match(parent, /Main Agent/);
  assert.match(parent, /Model: deepseek-v4-pro/);
});
