const [workspaceId, sessionId, checkpointId] = process.argv.slice(2);
if (!workspaceId || !sessionId || !checkpointId) throw new Error("checkpoint identity is required");

const checkpoints = await import("../../src/task-checkpoint-store.js");
const checkpoint = checkpoints.getTaskCheckpoint(sessionId, checkpointId, workspaceId);
if (!checkpoint) throw new Error("checkpoint not found");
process.stdout.write(JSON.stringify({
  digest: checkpoint.context_snapshot?.digest || null,
  prompt: checkpoints.taskCheckpointResumePrompt(checkpoint),
}));
