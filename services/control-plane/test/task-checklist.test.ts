// The Main Agent's checklist gives direct work trackable sub-steps (docs/146
// U-03 follow-up): the tool stores it, the Task guide projects it, and the
// direct capability profiles expose it.
import assert from "node:assert/strict";
import test from "node:test";

import { projectConversationCapabilities } from "../src/conversation-capability-projection.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { createSession, getSession } from "../src/session-store.js";
import { settleTaskChecklist, taskChecklistFromSession } from "../src/task-checklist.js";
import { projectTaskGuide } from "../src/task-workspace-projection.js";
import type { ConversationActionRecord, SessionRecord } from "../src/types.js";
import { resetTestRoot } from "./helpers.js";

const checklistCall = (items: unknown) => ({ id: "checklist-call", name: "task_checklist_update", arguments: { items } });

test("the checklist tool saves the whole list on the running Session and the stored record", async () => {
  resetTestRoot();
  const session = createSession({ title: "Pricing research" });
  const result = await executeConversationTool({
    session,
    call: checklistCall([
      { title: "Collect the three vendors' price pages", status: "completed" },
      { title: "  Compare   plans  ", status: "in_progress" },
      { title: "Write the recommendation", status: "pending" },
    ]),
  });
  assert.equal(result.is_error, false, JSON.stringify(result.content));
  assert.equal(result.content.completed, 1);
  assert.equal(result.content.total, 3);
  const expected = [
    { id: "checklist-1", title: "Collect the three vendors' price pages", status: "completed" },
    { id: "checklist-2", title: "Compare plans", status: "in_progress" },
    { id: "checklist-3", title: "Write the recommendation", status: "pending" },
  ];
  assert.deepEqual(taskChecklistFromSession(session)?.items, expected);
  assert.deepEqual(taskChecklistFromSession(getSession(session.session_id))?.items, expected);

  // Each call replaces the list.
  await executeConversationTool({ session, call: checklistCall([{ title: "Only step", status: "completed" }]) });
  assert.deepEqual(taskChecklistFromSession(getSession(session.session_id))?.items.map((item) => item.title), ["Only step"]);
});

test("a malformed checklist is rejected without touching the saved one", async () => {
  resetTestRoot();
  const session = createSession({ title: "Checklist validation" });
  await executeConversationTool({ session, call: checklistCall([{ title: "Keep me", status: "pending" }]) });
  for (const items of [[], [{ title: "x", status: "done" }], [{ title: "", status: "pending" }], "not a list"]) {
    const result = await executeConversationTool({ session, call: checklistCall(items) });
    assert.equal(result.is_error, true, JSON.stringify(items));
    assert.equal(result.content.code, "invalid_arguments");
  }
  assert.deepEqual(taskChecklistFromSession(getSession(session.session_id))?.items.map((item) => item.title), ["Keep me"]);
});

test("direct work with a checklist shows its steps in the Task guide", () => {
  const session = {
    session_id: "direct-checklist",
    title: "Pricing research",
    status: "running",
    metadata: {
      task_checklist: {
        updated_at: "2026-09-25T00:00:00.000Z",
        items: [
          { title: "Collect prices", status: "completed" },
          { title: "Compare plans", status: "in_progress" },
          { title: "Write the recommendation", status: "pending" },
        ],
      },
    },
  } as unknown as SessionRecord;
  const running = { action_id: "act-1", tool_name: "web_fetch", status: "running" } as ConversationActionRecord;
  const guide = projectTaskGuide({ session, actions: [running] });
  assert.deepEqual(guide.map((step) => [step.step_id, step.title, step.status]), [
    ["checklist-1", "Collect prices", "completed"],
    ["checklist-2", "Compare plans", "working"],
    ["checklist-3", "Write the recommendation", "queued"],
  ]);
  // Something the user must approve is still listed.
  const approval = { action_id: "act-2", tool_name: "workspace_run_command", status: "pending_approval" } as ConversationActionRecord;
  const withApproval = projectTaskGuide({ session, actions: [running, approval] });
  assert.equal(withApproval.length, 4);
  assert.equal(withApproval[3]?.status, "waiting_human");

  // Without a checklist the guide keeps the objective step.
  const plain = projectTaskGuide({ session: { ...session, metadata: {} } as SessionRecord });
  assert.equal(plain[0]?.step_id, "direct-objective");
});

test("a terminal direct turn closes a stale in-progress checklist projection", () => {
  const session = {
    session_id: "direct-complete-checklist",
    title: "Research brief",
    status: "completed",
    metadata: {
      task_checklist: {
        updated_at: "2026-09-27T00:00:00.000Z",
        items: [
          { title: "Collect evidence", status: "completed" },
          { title: "Confirm conclusions", status: "in_progress" },
          { title: "List missing data", status: "pending" },
        ],
      },
    },
  } as unknown as SessionRecord;

  const guide = projectTaskGuide({
    session,
    checkpoint: { status: "completed" },
  });
  assert.deepEqual(guide.map((step) => step.status), ["completed", "completed", "completed"]);
});

test("a finished Turn settles the stored checklist: the running step completes, untouched steps stay pending", () => {
  const session = {
    session_id: "settle-checklist",
    title: "Salary research",
    status: "draft",
    metadata: {
      task_checklist: {
        updated_at: "2026-11-10T00:54:46.885Z",
        items: [
          { title: "Collect sources", status: "completed" },
          { title: "Write the conclusion", status: "in_progress" },
          { title: "Optional appendix", status: "pending" },
        ],
      },
    },
  } as unknown as SessionRecord;
  assert.equal(settleTaskChecklist(session), true);
  assert.deepEqual(taskChecklistFromSession(session)?.items.map((item) => item.status), ["completed", "completed", "pending"]);
  assert.notEqual(taskChecklistFromSession(session)?.updated_at, "2026-11-10T00:54:46.885Z");
  // Nothing running: nothing to settle, and no Session without a checklist is touched.
  assert.equal(settleTaskChecklist(session), false);
  const plain = { session_id: "no-checklist", metadata: {} } as unknown as SessionRecord;
  assert.equal(settleTaskChecklist(plain), false);
  assert.deepEqual(plain.metadata, {});
});

test("the direct and multi-step capability profiles offer the checklist; one-shot lookups do not", () => {
  const direct = { mode: "direct" as const, requiresDag: false };
  const includes = (message: string) =>
    projectConversationCapabilities({ message, ...direct }).allowed_tool_names?.includes("task_checklist_update") ?? true;
  assert.equal(includes("帮我整理一份竞品定价对比并给出建议"), true);
  assert.equal(includes("Fix the failing login test in this repo"), true);
  assert.equal(includes("Create a pptx presentation about our Q3 results"), true);
  assert.equal(includes("现在几点"), false);
  assert.equal(includes("今天广州天气如何"), false);
});
