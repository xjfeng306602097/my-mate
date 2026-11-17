import test from "node:test";
import assert from "node:assert/strict";

import {
  agentFieldLabel,
  buildAgentEventConversation,
  buildSubAgentConversationPresentation,
  parseAgentStructuredResult,
  stripAgentProtocolContext,
  visibleAgentResultEntries,
} from "../src/agent-conversation-presenter.js";

const protocolPrompt = `Analyze the service regression and report the likely cause.

Mission inputs (authoritative user-supplied workflow inputs):
{"secret_protocol_shape":true}

Return a JSON object matching this output contract:
{"facts":[]}`;

test("Sub Agent presentation hides protocol context and keeps the assignment", () => {
  const presentation = buildSubAgentConversationPresentation({
    messages: [
      { role: "user", kind: "text", content: { text: protocolPrompt } },
      { role: "orchestrator", kind: "text", content: { text: '{"facts":["Pool size regressed"]}' } },
      { role: "system", kind: "workspace_snapshot_card", content: { state: { internal: true } } },
    ],
  });

  assert.equal(presentation.assignment, "Analyze the service regression and report the likely cause.");
  assert.equal(presentation.conversation.length, 1);
  assert.equal(presentation.conversation[0].final, true);
  assert.deepEqual(presentation.conversation[0].structured, { facts: ["Pool size regressed"] });
  assert.deepEqual(presentation.result.structured, { facts: ["Pool size regressed"] });
  assert.equal(JSON.stringify(presentation).includes("secret_protocol_shape"), false);
});

test("Sub Agent presentation preserves ordinary follow-up conversation", () => {
  const presentation = buildSubAgentConversationPresentation({
    objective: "Review the implementation.",
    messages: [
      { role: "user", kind: "text", content: { text: protocolPrompt } },
      { role: "user", kind: "text", content: { text: "Please also check accessibility." } },
      { role: "orchestrator", kind: "text", content: { text: "I checked the keyboard navigation." } },
      { role: "orchestrator", kind: "text", content: { text: "The review is complete." } },
    ],
  });

  assert.deepEqual(presentation.conversation.map(({ role, text }) => ({ role, text })), [
    { role: "user", text: "Please also check accessibility." },
    { role: "agent", text: "I checked the keyboard navigation." },
    { role: "agent", text: "The review is complete." },
  ]);
  assert.equal(presentation.result.text, "The review is complete.");
  assert.equal(presentation.result.structured, null);
});

test("Sub Agent event conversation groups streamed updates around tool activity", () => {
  const events = [
    { sequence: 1, type: "agent.message.delta", created_at: "2026-07-25T03:00:00.000Z", payload: { text: "I am " } },
    { sequence: 2, type: "agent.message.delta", created_at: "2026-07-25T03:00:01.000Z", payload: { text: "checking files." } },
    { sequence: 3, type: "tool.started", payload: { tool_name: "workspace_list" } },
    { sequence: 4, type: "tool.completed", payload: { tool_name: "workspace_list" } },
    { sequence: 5, type: "agent.message.delta", created_at: "2026-07-25T03:00:02.000Z", payload: { text: "The files " } },
    { sequence: 6, type: "agent.message.delta", created_at: "2026-07-25T03:00:03.000Z", payload: { text: "are ready." } },
  ];

  assert.deepEqual(
    buildAgentEventConversation(events).map(({ role, source, text }) => ({ role, source, text })),
    [
      { role: "agent", source: "event", text: "I am checking files." },
      { role: "agent", source: "event", text: "The files are ready." },
    ],
  );

  const presentation = buildSubAgentConversationPresentation({
    objective: "Inspect the workspace.",
    events,
    latestSummary: "The files are ready.",
  });
  assert.deepEqual(presentation.conversation.map(({ text }) => text), [
    "I am checking files.",
    "The files are ready.",
  ]);
  assert.equal(presentation.result.text, "The files are ready.");
});

test("Sub Agent event conversation excludes raw reasoning deltas", () => {
  const events = [
    { sequence: 1, type: "agent.reasoning.delta", payload: { text: "Let me think about this." } },
    { sequence: 2, type: "agent.message.delta", payload: { text: "Here is the answer." } },
  ];

  assert.deepEqual(
    buildAgentEventConversation(events).map(({ text }) => text),
    ["Here is the answer."],
  );
});

test("Sub Agent event conversation collapses an exactly repeated completion stream", () => {
  const completedText = "**Observed**\n\nThe workspace is ready.";
  const events = [
    { sequence: 1, type: "agent.message.delta", payload: { text: completedText } },
    { sequence: 2, type: "agent.message.delta", payload: { text: completedText } },
    { sequence: 3, type: "agent.message.completed", payload: { text: completedText } },
  ];

  assert.deepEqual(buildAgentEventConversation(events).map(({ text }) => text), [completedText]);
});

test("Sub Agent event conversation keeps a completion event when no deltas were recorded", () => {
  const events = [{
    sequence: 1,
    type: "agent.message.completed",
    created_at: "2026-07-25T03:00:00.000Z",
    payload: { text: "The verification is complete." },
  }];

  assert.deepEqual(buildAgentEventConversation(events).map(({ text, source }) => ({ text, source })), [
    { text: "The verification is complete.", source: "event" },
  ]);
});

test("Sub Agent presentation accepts a structured result from the completion event", () => {
  const presentation = buildSubAgentConversationPresentation({
    objective: "Review the release.",
    events: [{ sequence: 1, type: "agent.progress", summary: "Reviewing evidence." }],
    latestResult: { verdict: "accepted", session_id: "hidden" },
  });

  assert.equal(presentation.conversation[0].text, "Reviewing evidence.");
  assert.deepEqual(presentation.result.structured, { verdict: "accepted", session_id: "hidden" });
});

test("structured result helpers present business fields and hide wire-only fields", () => {
  assert.deepEqual(parseAgentStructuredResult("```json\n{\"review_verdict\":\"accepted\"}\n```"), {
    review_verdict: "accepted",
  });
  assert.equal(agentFieldLabel("review_verdict"), "Review Verdict");
  assert.deepEqual(
    visibleAgentResultEntries({ expected_artifacts: ["report"], session_id: "internal", facts: ["done"] }),
    [["facts", ["done"]]],
  );
  assert.deepEqual(
    visibleAgentResultEntries({ dag_id: "internal", state_revision: 7, approved: true }, 2),
    [["approved", true]],
  );
  assert.deepEqual(
    visibleAgentResultEntries({
      evidence: {
        mission_inputs: { internal: true },
        dependency_results: [{ node_id: "internal" }],
      },
      report: { summary: "Ready for review", task_id: "internal" },
    }),
    [["report", { summary: "Ready for review", task_id: "internal" }]],
  );
  assert.equal(stripAgentProtocolContext(protocolPrompt), "Analyze the service regression and report the likely cause.");
});

test("Sub Agent keeps prose and the final machine handoff readable without dropping earlier replies", () => {
  const text = '## Findings\n\nThe regression is fixed.\n\n```json\n{"checks":["passed"],"session_id":"wire-only"}\n```';
  const presentation = buildSubAgentConversationPresentation({ objective: "Investigate the regression.", messages: [
    { role: "orchestrator", kind: "text", content: { text: '{"facts":["Initial evidence"]}' } },
    { role: "orchestrator", kind: "text", content: { text } },
  ] });
  assert.equal(presentation.conversation.length, 2);
  assert.equal(presentation.conversation[0].structured.facts[0], "Initial evidence");
  assert.equal(presentation.conversation[1].narrative, "## Findings\n\nThe regression is fixed.");
  assert.deepEqual(presentation.result.structured.checks, ["passed"]);
});

test("Sub Agent orders live work before a durable final reply and does not duplicate completion", () => {
  const final = '{"facts":["Complete"]}';
  const presentation = buildSubAgentConversationPresentation({ messages: [
    { role: "orchestrator", kind: "text", content: { text: final } },
  ], events: [
    { sequence: 1, type: "agent.message.delta", payload: { text: "Inspecting inputs." } },
    { sequence: 2, type: "tool.completed", payload: {} },
    { sequence: 3, type: "agent.message.delta", payload: { text: final.slice(5) } },
    { sequence: 4, type: "agent.message.completed", payload: { text: final } },
  ] });
  assert.deepEqual(presentation.conversation.map(entry => entry.text), ["Inspecting inputs.", final]);
});

test("current frozen protocol markers do not leak into the assignment", () => {
  const prompt = 'Inspect the service.\n\nNode-local execution contract (authoritative assignment):\n{"node_id":"hidden"}\n\nDirect dependency manifest (durable Control Plane pins):\n{}\n\nReturn a JSON object matching this output schema:\n{}';
  const presentation = buildSubAgentConversationPresentation({ messages: [
    { role: "user", kind: "text", content: { text: prompt } },
  ] });
  assert.equal(presentation.assignment, "Inspect the service.");
  assert.deepEqual(presentation.conversation, []);
});

test("a multi-tool reply preserves its separate updates without repeating the durable aggregate", () => {
  const before = "I will check the clock.";
  const after = "## Verified result\n\nThe clock is available.";
  const final = before + after;
  const presentation = buildSubAgentConversationPresentation({
    latestSummary: final,
    latestResult: { text: final },
    messages: [{ role: "orchestrator", kind: "text", content: { text: final } }],
    events: [
      { sequence: 1, type: "agent.message.delta", payload: { text: before } },
      { sequence: 2, type: "tool.completed", payload: {} },
      { sequence: 3, type: "agent.message.delta", payload: { text: after } },
      { sequence: 4, type: "agent.reasoning.delta", payload: {} },
      { sequence: 5, type: "agent.progress", summary: "Validating the evidence." },
      { sequence: 6, type: "agent.message.completed", payload: { text: final } },
    ],
  });
  const replies = presentation.conversation.filter(entry => entry.source === "event");
  assert.deepEqual(replies.map(entry => entry.text), [before, after]);
  assert.equal(replies.filter(entry => entry.final).length, 1);
  assert.equal(replies.at(-1).final, true);
  assert.equal(replies.at(-1).structured, null);
  assert.equal(presentation.result.structured, null);
  assert.equal(presentation.result.text, final);
});

test("narrative receipts keep distinct business fields without repeating the same report", () => {
  const presentation = buildSubAgentConversationPresentation({ latestSummary: "The checks passed.",
    latestResult: { text: "The checks passed.", checks: 3 },
    messages: [{ role: "orchestrator", kind: "text", content: { text: "The checks passed." } }],
  });
  assert.deepEqual(presentation.conversation[0].structured, { checks: 3 });
  assert.deepEqual(presentation.result.structured, { checks: 3 });
});

test("structured completion receipts reconcile streamed reports with durable combined replies", () => {
  const update = "Search failed; the official PDF was fetched successfully.";
  const result = { evidence_found: true, fields: { population: "2484", source: "https://official.example/report.pdf" } };
  const report = `\n\nThe verified figures follow.\n\n\u0060\u0060\u0060json\n${JSON.stringify(result, null, 2)}\n\u0060\u0060\u0060`;
  const final = update + report;
  const presentation = buildSubAgentConversationPresentation({ latestSummary: final, latestResult: result,
    messages: [{ role: "orchestrator", kind: "text", content: { text: final } }],
    events: [
      { sequence: 1, type: "agent.message.delta", payload: { text: update } },
      { sequence: 2, type: "tool.completed", payload: {} },
      { sequence: 3, type: "agent.message.delta", payload: { text: report } },
      { sequence: 4, type: "agent.message.completed", payload: { structured_result: true, result } },
    ],
  });
  assert.deepEqual(presentation.conversation.map(entry => entry.text), [update, report.trim()]);
  assert.equal(presentation.conversation.filter(entry => entry.final).length, 1);
  assert.deepEqual(presentation.conversation.at(-1).structured, result);
});
