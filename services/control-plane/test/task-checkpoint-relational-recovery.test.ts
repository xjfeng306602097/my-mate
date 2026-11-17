import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Configure isolation before loading Control Plane modules so import-time
// storage initialization cannot open the developer database.
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-checkpoint-recovery-"));
const databasePath = path.join(testRoot, "_storage", "control-plane.sqlite3");
process.env.MY_MATE_DATA_DIR = testRoot;
process.env.MY_MATE_SQLITE_PATH = databasePath;
process.env.MY_MATE_STORAGE_BACKEND = "sqlite";
process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";

const [
  config,
  checkpoints,
  cutover,
  conversationPrimary,
  sessions,
  storage,
] = await Promise.all([
  import("../src/config.js"),
  import("../src/task-checkpoint-store.js"),
  import("../src/relational-cutover.js"),
  import("../src/relational/conversation/primary-store.js"),
  import("../src/session-store.js"),
  import("../src/storage-backend.js"),
]);

test("checkpoint recovery reads relational primary and pins compacted context across restart", async () => {
  config.overrideDataDir(testRoot);
  storage.setJsonStorageBackend(storage.createJsonStorageBackend("sqlite"));
  try {
    const initialSummary = "Pinned rolling task summary.";
    const initialLoopSummary = "Pinned compacted tool evidence.";
    const initialConstraints = "Use the original acceptance criteria.";
    const session = sessions.createSession({ initial_message: "Complete the durable task.", created_by: "test" });
    const started = checkpoints.beginTaskCheckpoint({ session, sourceUserMessageId: "checkpoint-source" });
    assert.equal(started.context_snapshot?.summary, null);
    // Compaction occurs after the turn begins, including before a hard crash.
    session.metadata = {
      ...session.metadata,
      conversation_context_summary: initialSummary,
      conversation_loop_context_snapshot: { summary: initialLoopSummary },
      constraints_summary: initialConstraints,
    };
    const persistedSession = sessions.saveSession(session);
    const resumable = checkpoints.transitionTaskCheckpoint(started, {
      status: "resumable",
      reason: "provider_interrupted",
      detail: "Provider stopped after compaction.",
    });
    assert.notEqual(resumable.context_snapshot?.digest, started.context_snapshot?.digest);

    // Legacy checkpoint envelopes did not carry a dedicated snapshot. They
    // continue to derive one from their already durable context_summary.
    const legacySession = sessions.createSession({ initial_message: "Legacy checkpoint", created_by: "test" });
    const legacy = checkpoints.beginTaskCheckpoint({ session: legacySession, sourceUserMessageId: "legacy-source" });
    const legacyPath = path.join(config.TASK_CHECKPOINTS_DIR, encodeURIComponent(legacy.workspace_id), encodeURIComponent(legacy.session_id), `${encodeURIComponent(legacy.checkpoint_id)}.json`);
    const backend = storage.getJsonStorageBackend();
    const legacyRaw = backend.readJson<Record<string, unknown>>(legacyPath);
    delete legacyRaw.context_snapshot;
    backend.writeJson(legacyPath, legacyRaw);
    const normalizedLegacy = checkpoints.getTaskCheckpoint(legacy.session_id, legacy.checkpoint_id, legacy.workspace_id);
    assert.equal(normalizedLegacy?.context_snapshot?.summary, legacy.context_summary);
    assert.equal(normalizedLegacy?.context_snapshot?.constraints, null);

    const result = cutover.runRelationalCutover({
      databasePath,
      dataDir: testRoot,
      domains: ["conversation"],
      targetPhase: "relational_primary",
      updatedBy: "checkpoint-recovery-test",
      runtimeCapabilities: {
        conversation: {
          reader: true,
          writer: true,
          isActive: ({ database }: { database: Parameters<typeof conversationPrimary.isConversationRelationalPrimaryAdapterActive>[0]["database"] }) => conversationPrimary.isConversationRelationalPrimaryAdapterActive({ database }),
          evidence: "checkpoint recovery reads relational primary after restart",
        },
      },
    });
    assert.equal(result.domains[0]?.phase, "relational_primary");

    const changedSession = sessions.saveSession({
      ...persistedSession,
      metadata: {
        ...persistedSession.metadata,
        conversation_context_summary: "Changed summary that must not replace the checkpoint.",
        conversation_loop_context_snapshot: { summary: "Changed compaction snapshot." },
        constraints_summary: "Changed constraints that must not replace the checkpoint.",
      },
    });

    backend.removeJson(path.join(config.TASK_CHECKPOINTS_DIR, encodeURIComponent(resumable.workspace_id), encodeURIComponent(resumable.session_id), `${encodeURIComponent(resumable.checkpoint_id)}.json`));
    backend.dispose?.();
    storage.setJsonStorageBackend(storage.createJsonStorageBackend("sqlite"));

    const fresh = checkpoints.getTaskCheckpoint(resumable.session_id, resumable.checkpoint_id, resumable.workspace_id);
    assert.equal(fresh?.checkpoint_id, resumable.checkpoint_id);
    assert.equal(fresh?.context_snapshot?.digest, resumable.context_snapshot?.digest);
    const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "task-checkpoint-recovery-reader.ts");
    const restarted = spawnSync(process.execPath, ["--experimental-sqlite", "--import", "tsx", fixture, resumable.workspace_id, resumable.session_id, resumable.checkpoint_id], {
      cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
      env: process.env,
      encoding: "utf8",
    });
    assert.equal(restarted.status, 0, restarted.stderr);
    const restartedCheckpoint = JSON.parse(restarted.stdout) as { digest: string | null; prompt: string };
    assert.equal(restartedCheckpoint.digest, resumable.context_snapshot?.digest);
    assert.match(restartedCheckpoint.prompt, /Pinned compacted tool evidence\./u);
    assert.match(restartedCheckpoint.prompt, /Use the original acceptance criteria\./u);
    const continued = checkpoints.beginTaskCheckpoint({
      session: changedSession,
      sourceUserMessageId: "checkpoint-resume",
      resumeFrom: fresh,
    });
    assert.equal(continued.context_snapshot?.digest, resumable.context_snapshot?.digest);
    const prompt = checkpoints.taskCheckpointResumePrompt(continued);
    assert.match(prompt, /Pinned rolling task summary\./u);
    assert.match(prompt, /Pinned compacted tool evidence\./u);
    assert.match(prompt, /Use the original acceptance criteria\./u);
    assert.doesNotMatch(prompt, /Changed summary/u);
    assert.doesNotMatch(prompt, /Changed constraints/u);
    const oldSession = sessions.createSession({ initial_message: "Historical interrupted turn" });
    const old = checkpoints.beginTaskCheckpoint({ session: oldSession, sourceUserMessageId: "old-source" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const cutoff = new Date().toISOString();
    const liveSession = sessions.createSession({ initial_message: "New live turn" });
    const live = checkpoints.beginTaskCheckpoint({ session: liveSession, sourceUserMessageId: "live-source" });
    const recovered = checkpoints.markInterruptedCheckpointsForRecovery(cutoff);
    assert.ok(recovered.some((checkpoint) => checkpoint.checkpoint_id === old.checkpoint_id));
    assert.equal(recovered.some((checkpoint) => checkpoint.checkpoint_id === live.checkpoint_id), false);
    assert.equal(checkpoints.getLatestTaskCheckpoint(liveSession.session_id)?.status, "in_progress");
  } finally {
    storage.getJsonStorageBackend().dispose?.();
    fs.rmSync(testRoot, { recursive: true, force: true });
  }
});
