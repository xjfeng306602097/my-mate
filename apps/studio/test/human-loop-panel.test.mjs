import assert from "node:assert/strict";
import test from "node:test";
import { renderHumanLoopRequest } from "../src/human-loop-panel.js";

test("Human Loop renders natural feedback rather than node selection or scheduling JSON", () => {
  const html = renderHumanLoopRequest({ request_id: "gate", source: "workflow_review", question: "Review", state: "waiting", messages: [{ role: "assistant", text: "只改前端，保留后端。" }] });
  assert.match(html, /先讨论/);
  assert.match(html, /按此继续/);
  assert.doesNotMatch(html, /<select|target_node_ids|JSON/u);
  assert.match(html, /保留后端/u);
});

test("Human Loop escapes all user and model content", () => {
  const html = renderHumanLoopRequest({ request_id: '<img onerror="alert(1)">', question: "<script>bad()</script>", state: "waiting", options: ["<script>"], messages: [{ role: "user", text: '<iframe src="bad">' }] }, "</textarea><script>bad()</script>");
  assert.doesNotMatch(html, /<script>|<iframe|<img/u);
  assert.match(html, /&lt;script&gt;/u);
});

test("queued input is displayed as saved and disables duplicate submission", () => {
  const html = renderHumanLoopRequest({ request_id: "ask", question: "Which layout?", state: "queued" });
  assert.match(html, /已保存/u);
  assert.match(html, /data-human-intent="continue" disabled/u);
  assert.match(html, /data-human-draft[^>]*disabled/u);
});

test("Reject feedback shows dispatch in progress rather than asking for another decision", () => {
  const html = renderHumanLoopRequest({ request_id: "gate", source: "workflow_review", question: "Review", state: "running", explicit_rejection: true });
  assert.match(html, /已驳回 · 正在安排调整/u);
  assert.doesNotMatch(html, /等你决定/u);
  assert.match(html, /data-human-intent="continue" disabled/u);
});
