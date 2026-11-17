import assert from "node:assert/strict";
import test from "node:test";
import { renderHumanLoopDock } from "../src/human-loop-panel.js";

test("the card answers in place: question, options, an input and one execute action", () => {
  const view = renderHumanLoopDock([{ request_id: "ask", question: "用哪种布局？", state: "waiting", options: ["紧凑", "宽松"] }]);
  assert.equal(view.attention, true);
  assert.equal(view.requestId, "ask");
  assert.match(view.html, /需要你补充/u);
  assert.match(view.html, /用哪种布局？/u);
  assert.match(view.html, /data-human-option="紧凑"/u);
  assert.match(view.html, /<textarea[^>]*data-human-draft/u);
  assert.match(view.html, /data-human-intent="continue">执行/u);
  assert.match(view.html, /先讨论/u);
  assert.doesNotMatch(view.html, /<select|target_node_ids|JSON/u, "natural feedback, not node selection or scheduling JSON");
});

test("nothing is shown once the answer is in", () => {
  assert.deepEqual(renderHumanLoopDock([]), { html: "", attention: false, requestId: "" });
  for (const state of ["queued", "running"]) {
    assert.equal(renderHumanLoopDock([{ request_id: "ask", question: "Which layout?", state }]).html, "", state);
  }
  const next = renderHumanLoopDock([{ request_id: "done", question: "已回答", state: "queued" }, { request_id: "next", question: "下一个问题", state: "waiting" }]);
  assert.equal(next.requestId, "next");
  assert.doesNotMatch(next.html, /已回答|还有/u, "an answered request neither shows nor counts as outstanding");
});

test("requests are handled one at a time, with the rest counted", () => {
  const view = renderHumanLoopDock([
    { request_id: "later", question: "暂缓的问题", state: "deferred" },
    { request_id: "gate", source: "workflow_review", question: "请审核前后端成果", state: "waiting", messages: [{ role: "user", text: "只改前端" }, { role: "assistant", text: "建议只调整前端布局，保留后端。" }] },
  ]);
  assert.equal(view.requestId, "gate", "an active request leads a deferred one");
  assert.match(view.html, /需要你决定 · 还有 1 项/u);
  assert.match(view.html, /建议只调整前端布局/u, "the Agent's latest discussion reply is shown with the question");
  assert.doesNotMatch(view.html, /只改前端<|暂缓的问题/u);
});

test("deferred requests collapse to a quiet reminder that can be reopened", () => {
  const requests = [{ request_id: "later", question: "暂缓的问题", state: "deferred" }];
  const quiet = renderHumanLoopDock(requests);
  assert.equal(quiet.attention, false);
  assert.match(quiet.html, /1 项已暂缓/u);
  assert.match(quiet.html, /data-human-resume="later"/u);
  assert.doesNotMatch(quiet.html, /textarea/u);
  const reopened = renderHumanLoopDock(requests, { resumed: "later" });
  assert.equal(reopened.requestId, "later");
  assert.match(reopened.html, /暂缓的问题/u);
  assert.match(reopened.html, /textarea/u);
});

test("the card escapes all user and model content and never embeds the draft", () => {
  const view = renderHumanLoopDock([{ request_id: '<img onerror="alert(1)">', question: "<script>bad()</script>", state: "waiting", options: ["<script>"], error: "<b>x</b>", messages: [{ role: "assistant", text: '<iframe src="bad">' }] }], { error: "</p><script>bad()</script>" });
  assert.doesNotMatch(view.html, /<script>|<iframe|<img|<b>/u);
  assert.match(view.html, /&lt;script&gt;/u);
  assert.match(view.html, /<textarea[^>]*><\/textarea>/u, "typing must not change the markup");
});
