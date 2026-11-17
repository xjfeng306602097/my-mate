import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

// Runs inside the standalone server harness: all product actions use public HTTP
// and a separate server. The cutover CLI is the same operational entry point used
// to enable relational storage; direct SQLite access below is read-only evidence.
export async function runProjectRepairScenarios(context) {
  const { root, dataDir, request, poll, save, trace, report, model, alternateModel, connectionId,
    memorySession, memoryTurn, configure, stopServer, startServer, env } = context;
  const node = async args => execute(process.execPath, ["--experimental-sqlite", "--import", "tsx", ...args], {
    cwd: path.join(root, "services/control-plane"), env, windowsHide: true, timeout: 45_000, maxBuffer: 4 * 1024 * 1024,
  });
  const pass = (name, evidence) => { report.scenarios.push({ name, passed: true, ...evidence }); console.log(`PASS ${name}`); };

  await stopServer();
  await mkdir(dataDir, { recursive: true });
  report.repair_data_dir = dataDir;
  await startServer();
  await configure();
  const beforeCutover = await request("/api/memories", { kind: "lesson", content: "REPAIR_POPULATED_CUTOVER_CANARY" });
  // Changing review settings also writes the durable capture-generation marker.
  await request("/api/memory-settings", { background_review: { enabled: true } }, 200, "PUT");
  await request("/api/memory-settings", { background_review: { enabled: false } }, 200, "PUT");
  await stopServer();
  const cutover = await node(["src/relational-cutover-cli.ts", "primary", "--domains", "memory", "--updated-by", "repair-e2e"]);
  await save("repair-memory-cutover.json", JSON.parse(cutover.stdout));
  await startServer();
  assert.equal((await request(`/api/memories/${beforeCutover.memory_id}`)).content, beforeCutover.content);
  assert.equal((await request("/api/memory-settings")).background_review.enabled, false);
  pass("populated-memory-relational-cutover", { preserved_memory_id: beforeCutover.memory_id, preserved_settings: true });
  await request("/api/memory-settings", { enabled: true, background_review: { enabled: false },
    intelligence: { extraction_mode: "deterministic" } }, 200, "PUT");

  const target = await request("/api/memories", { scope_kind: "user", sensitivity: "private", kind: "lesson", content: "REPAIR_PURGE_TARGET solar deployment lesson" });
  const survivor = await request("/api/memories", { scope_kind: "user", sensitivity: "private", kind: "preference",
    content: "I prefer REPAIR_PRIVATE_SURVIVOR_V1 in all engineering reports.", tags: ["repair-private-tag"] });
  const updated = await request(`/api/memories/${survivor.memory_id}`, { expected_version: survivor.version,
    content: "I prefer REPAIR_PRIVATE_SURVIVOR_V2 in all engineering reports." }, 200, "PATCH");
  const survivorSession = await memorySession("relational-survivor", "Recall my engineering report preferences.");
  const overlay = await request(`/api/sessions/${survivorSession.session_id}/memory-overlay`, { memory_id: survivor.memory_id, mode: "session" }, 201);
  await memoryTurn(survivorSession.session_id);
  const beforeContexts = await request(`/api/sessions/${survivorSession.session_id}/memory-contexts`);
  assert.ok(JSON.stringify(beforeContexts).includes("REPAIR_PRIVATE_SURVIVOR_V2"), "Turn context must actually contain private content before rotation");
  const purged = await request(`/api/memories/${target.memory_id}/purge`, { confirm_memory_id: target.memory_id });
  assert.equal(purged.cryptographic_erasure, true);
  const verifySurvivor = async () => {
    const record = await request(`/api/memories/${survivor.memory_id}`);
    assert.equal(record.content, updated.content);
    assert.equal(record.version, 2);
    const overlays = await request(`/api/sessions/${survivorSession.session_id}/memory-overlay`);
    assert.ok(overlays.items.some(item => item.overlay_id === overlay.overlay_id && item.entry.content === updated.content));
    const contexts = await request(`/api/sessions/${survivorSession.session_id}/memory-contexts`);
    assert.ok(JSON.stringify(contexts).includes("REPAIR_PRIVATE_SURVIVOR_V2"));
    assert.equal((await request(`/api/memories?query=REPAIR_PRIVATE_SURVIVOR_V2`)).items.some(item => item.memory_id === survivor.memory_id), true);
    assert.equal((await request(`/api/memories?query=repair-private-tag`)).items.some(item => item.memory_id === survivor.memory_id), true);
    await request(`/api/memories/${target.memory_id}`, undefined, 404);
    return { record, overlays, contexts };
  };
  await verifySurvivor();
  await stopServer(); await startServer();
  const coldSurvivor = await verifySurvivor();
  const versions = await node(["--input-type=module", "--eval", `
    import { DatabaseSync } from 'node:sqlite';
    import { deserializeMemoryRecord } from './src/memory-encryption.ts';
    const db = new DatabaseSync(process.env.MY_MATE_SQLITE_PATH, { readOnly: true });
    const rows = db.prepare('SELECT * FROM memory_versions WHERE memory_id = ? ORDER BY version').all(${JSON.stringify(survivor.memory_id)});
    console.log(JSON.stringify(rows.map(row => ({ version: row.version, content: deserializeMemoryRecord({ memory_id: row.memory_id,
      workspace_id: row.workspace_id, sensitivity: row.sensitivity, private_payload: JSON.parse(row.encrypted_payload_json) }).record.content }))));
    db.close();
  `]);
  const historical = JSON.parse(versions.stdout);
  assert.deepEqual(historical.map(item => item.version), [1, 2]);
  assert.ok(historical[0].content.includes("REPAIR_PRIVATE_SURVIVOR_V1"));
  assert.ok(historical[1].content.includes("REPAIR_PRIVATE_SURVIVOR_V2"));
  await save("repair-relational-survivor.json", { purge: purged, ...coldSurvivor, historical });
  pass("relational-private-purge-survivor-and-search", { version_count: historical.length, overlay_survived: true, context_survived: true, survived_restart: true });

  const restoredRecord = await request("/api/memories", { kind: "lesson", content: "REPAIR_BACKUP_RESTORE_CANARY" });
  const backup = await request("/api/memory-backups", { passphrase: "synthetic repair backup passphrase" }, 201);
  await request(`/api/memories/${restoredRecord.memory_id}/purge`, { confirm_memory_id: restoredRecord.memory_id });
  await request(`/api/memories/${restoredRecord.memory_id}`, undefined, 404);
  const restore = await request(`/api/memory-backups/${backup.backup_id}/restore`, { passphrase: "synthetic repair backup passphrase" });
  assert.ok(restore.restored_records > 0);
  assert.equal((await request(`/api/memories/${restoredRecord.memory_id}`)).content, restoredRecord.content);
  await stopServer(); await startServer();
  assert.equal((await request(`/api/memories/${restoredRecord.memory_id}`)).content, restoredRecord.content);
  await save("repair-relational-restore.json", { backup, restore, read_after_restart: true });
  pass("relational-backup-restore-and-restart", { restored_memory_id: restoredRecord.memory_id });

  const extractionSession = await memorySession("hybrid-policy", "For future deployments, this project always uses the stable release channel. Keep this project decision for subsequent release work.");
  const projectPath = path.join(dataDir, "repair-project");
  await mkdir(projectPath, { recursive: true });
  const binding = await request("/api/internal/desktop/workspace-bindings", { session_id: extractionSession.session_id,
    desktop_instance_id: "repair-e2e", capability_id: "repair-project", root_path: projectPath, display_name: "Repair project", access: "snapshot-read", scope: "session" },
    undefined, "POST", { authorization: "Bearer synthetic-local-bridge" });
  await request("/api/memories", { scope_kind: "project", scope_id: binding.project.project_id, kind: "lesson", content: "REPAIR_DISABLED_PROJECT_CANARY" });
  await request("/api/memories", { scope_kind: "workspace", kind: "lesson", sensitivity: "restricted", content: "REPAIR_RESTRICTED_CANARY" });
  await request("/api/memory-settings", { background_review: { enabled: true }, scope_policy: { project_memory_enabled: false },
    intelligence: { extraction_mode: "hybrid", provider_connection_id: connectionId, model } }, 200, "PUT");
  const reviewStart = trace.length;
  const review = await request(`/api/sessions/${extractionSession.session_id}/memory-review`, {});
  const extractionCalls = trace.slice(reviewStart).filter(entry => entry.phase === "memory-extraction");
  assert.equal(extractionCalls.length, 1, "Manual review must call the actual HTTP extraction provider");
  assert.equal(JSON.stringify(extractionCalls).includes("REPAIR_DISABLED_PROJECT_CANARY"), false);
  assert.equal(JSON.stringify(extractionCalls).includes("REPAIR_RESTRICTED_CANARY"), false);
  assert.equal(review.candidate_ids.length + review.committed_memory_ids.length, 0, "Disabled project proposals must not become user memory");
  await save("repair-hybrid-policy.json", { review, extraction_call_ids: extractionCalls.map(entry => entry.id), project_leaked: false, restricted_leaked: false });
  pass("hybrid-extraction-policy", { extraction_requests: 1, widened_scope_records: 0 });
  await request("/api/memory-settings", { background_review: { enabled: false }, intelligence: { extraction_mode: "deterministic" } }, 200, "PUT");

  const scheduleBody = { name: "Repair schedule", prompt: "MEMORY_CASE=schedule-binding. Confirm this scheduled check completed.",
    agent_id: "collab-worker-a", provider_connection_id: connectionId, model, timezone: "UTC",
    recurrence: { kind: "interval", interval_minutes: 60 }, autonomy_mode: "assisted" };
  const invalid = await request("/api/schedules", { ...scheduleBody, agent_id: "missing-explicit-agent" }, 400);
  const created = await request("/api/schedules", scheduleBody, 201);
  const renamed = await request(`/api/schedules/${created.schedule_id}`, { name: "Renamed repair schedule" }, 200, "PATCH");
  assert.equal(renamed.next_run_at, created.next_run_at);
  const patched = await request(`/api/schedules/${created.schedule_id}`, { model: alternateModel }, 200, "PATCH");
  assert.equal(patched.model, alternateModel);
  assert.equal(patched.agent_binding_snapshot.model, alternateModel);
  const scheduleStart = trace.length;
  const enqueued = await request(`/api/schedules/${created.schedule_id}/run`, {}, 202);
  const completed = await poll("repair-schedule-complete", () => request(`/api/schedules/${created.schedule_id}/runs/${enqueued.run_id}`),
    run => ["completed", "failed", "cancelled", "recovery_required"].includes(run.status));
  assert.equal(completed.status, "completed", JSON.stringify(completed));
  const scheduleCalls = trace.slice(scheduleStart).filter(entry => entry.phase === "memory");
  assert.ok(scheduleCalls.length > 0);
  assert.ok(scheduleCalls.every(entry => entry.model === alternateModel));
  const executionSession = await request(`/api/sessions/${completed.session_id}`);
  assert.equal(executionSession.session.metadata.agent_binding_snapshot.model, alternateModel);
  await request(`/api/schedules/${created.schedule_id}`, { enabled: false }, 200, "PATCH");
  await save("repair-schedule-binding.json", { invalid, created, renamed, patched, completed, provider_call_ids: scheduleCalls.map(entry => entry.id) });
  pass("schedule-agent-model-and-timing", { rejected_invalid_agent: true, preserved_next_run: true, executed_model: alternateModel });

  for (let index = 0; index < 3; index++) await request("/api/memories", { content: `REPAIR_PAGINATION_CANARY ${index}`, kind: "lesson" });
  const first = await request("/api/memories?query=REPAIR_PAGINATION_CANARY&limit=2");
  assert.equal(first.total, 3); assert.equal(first.has_more, true); assert.equal(first.next_offset, 2);
  const last = await request(`/api/memories?query=REPAIR_PAGINATION_CANARY&limit=2&offset=${first.next_offset}`);
  assert.equal(last.has_more, false); assert.equal(last.next_offset, null);
  assert.equal(new Set([...first.items, ...last.items].map(item => item.memory_id)).size, 3);
  await save("repair-memory-pagination.json", { first, last });
  pass("memory-pagination", { total: 3, page_counts: [first.items.length, last.items.length] });
}
