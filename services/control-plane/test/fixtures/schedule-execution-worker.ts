import fs from "node:fs";
import { enqueueScheduleExecution, claimScheduleExecution, saveScheduleExecution } from "../../src/user-schedule-execution-store.js";

const input = JSON.parse(fs.readFileSync(process.argv[2]!, "utf8"));
if (input.action === "enqueue") {
  const entry = enqueueScheduleExecution({ schedule: input.schedule, scheduledFor: input.scheduledFor, occurrenceKey: input.key, context: null });
  console.log(JSON.stringify({ run_id: entry.run.run_id }));
} else if (input.action === "claim") {
  const entry = claimScheduleExecution("child", 3);
  if (entry && input.dispatched) saveScheduleExecution(entry, { dispatched: true });
  console.log(JSON.stringify({ run_id: entry?.run.run_id || null }));
} else if (input.action === "cancel-conversation") {
  const { requestConversationTurnCancellation } = await import("../../src/conversation-turn-lease-store.js");
  const lease = requestConversationTurnCancellation({ workspaceId: input.workspaceId, sessionId: input.sessionId, reason: "Remote cancellation test." });
  console.log(JSON.stringify({ requested: !!lease }));
} else {
  const { UserScheduleRunner } = await import("../../src/user-schedule-runner.js");
  const { getSession, saveSession } = await import("../../src/session-store.js");
  const runner = new UserScheduleRunner({ turnHandler: async turn => {
    const session = getSession(turn.sessionId)!;
    session.status = "running";
    saveSession(session, { recovery: true });
    console.log(JSON.stringify({ started: true, session_id: session.session_id }));
    setInterval(() => {}, 1_000);
    return await new Promise(() => {});
  } });
  await runner.runDue();
}
