import { pendingHumanLoopSessions, scheduleHumanLoop, settleHumanLoop } from "../../src/human-loop-outbox.js";

const input = JSON.parse(process.argv[2]!);
if (input.action === "schedule") scheduleHumanLoop(input.workspaceId, input.sessionId);
else if (input.action === "settle") settleHumanLoop(input.workspaceId, input.sessionId, input.revision);
console.log(JSON.stringify(pendingHumanLoopSessions()));
