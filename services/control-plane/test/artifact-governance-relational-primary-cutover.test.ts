import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  APPROVALS_DIR, ARTIFACTS_DIR, AUDIT_EVENTS_DIR, BROWSER_PREVIEWS_DIR, DATA_DIR, NOTIFICATIONS_DIR,
  RUNTIME_WORKSPACE_CHANGE_SETS_DIR, USER_SCHEDULE_RUNS_DIR, USER_SCHEDULES_DIR, overrideDataDir,
} from "../src/config.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";
import { createRun } from "../src/run-store.js";
import { createArtifactRecord, listArtifacts, saveArtifact } from "../src/artifact-store.js";
import { createApprovalRecord, getApproval, saveApproval } from "../src/approval-store.js";
import { appendAuditEvent, listAuditEvents, verifyWorkspaceAuditChain } from "../src/audit-store.js";
import { closeBrowserPreview, getBrowserPreview, registerBrowserPreview } from "../src/browser-preview-store.js";
import { createNotification, getNotification, reopenNotification, updateNotificationState } from "../src/notification-store.js";
import { getRuntimeWorkspaceChangeSet, rejectRuntimeWorkspaceChangeSet, type RuntimeWorkspaceChangeSet } from "../src/runtime/workspace-change-set.js";
import { deleteUserSchedule, findLegacyUserScheduleRun, getUserSchedule, listUserScheduleRuns, saveUserSchedule, saveUserScheduleRun, type UserScheduleRecord, type UserScheduleRunRecord } from "../src/user-schedule-store.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isArtifactGovernanceRelationalPrimaryAdapterActive } from "../src/relational/artifact-governance/primary-store.js";

function restore(value: string | undefined, key: string): void {
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

test("artifact-governance relational-primary survives compatibility mirror deletion", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-artifact-primary-"));
  const previousBackend = getJsonStorageBackend(); const previousDataDir = DATA_DIR;
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH; const previousStorageBackend = process.env.MY_MATE_STORAGE_BACKEND; const previousHelperRuntime = process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME;
  const databasePath = path.join(root, "_storage", "control-plane.sqlite3");
  try {
    process.env.MY_MATE_DATA_DIR = root; process.env.MY_MATE_SQLITE_PATH = databasePath; process.env.MY_MATE_STORAGE_BACKEND = "sqlite"; process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    overrideDataDir(root); setJsonStorageBackend(createJsonStorageBackend("sqlite"));
    const records = runWithSystemWorkspaceContext("default", () => {
      const run = createRun({ template_id: "artifact-primary", intent: "Test relational primary", inputs: {} });
      const artifact = saveArtifact(createArtifactRecord({ runId: run.run_id, nodeRunId: null, artifact: { artifact_id: "artifact-primary", type: "report", name: "report.md", storage_uri: "workspace://report.md", mime_type: "text/markdown", size_bytes: 12 } }));
      const approval = saveApproval(createApprovalRecord({ runId: run.run_id, nodeRunId: null, kind: "publish", summary: "Publish report" }));
      const audit = appendAuditEvent({ workspaceId: "default", principalId: "tester", principalType: "development", action: "artifact.created", method: "POST", path: "/artifacts", outcome: "allowed", statusCode: 201 });
      const preview = registerBrowserPreview({ workspaceId: "default", sessionId: "session-primary", previewSessionId: "preview_primary", allowedOrigin: "http://127.0.0.1:4173", entryRelativePath: "index.html", rootRelativePath: ".", workspaceBindingId: "binding-primary", previewRootFingerprint: "a".repeat(64), workspaceCapabilityId: "capability-primary" });
      const notification = createNotification({ workspace_id: "default", kind: "task_completed", title: "Done", body: "Task finished", severity: "success", schedule_id: null, schedule_run_id: null, session_id: "session-primary", resource_type: "artifact", resource_id: artifact.artifact_id });
      const timestamp = new Date().toISOString();
      const schedule: UserScheduleRecord = saveUserSchedule({ schema_version: 2, schedule_id: "schedule-primary", workspace_id: "default", name: "Daily", prompt: "Generate report", task_mode: "new_task", session_id: null, task_title: null, autonomy_mode: "assisted", provider_connection_id: null, model: null, timezone: "UTC", recurrence: { kind: "interval", interval_minutes: 60 }, enabled: true, next_run_at: new Date(Date.now() + 60_000).toISOString(), last_run_at: null, last_run_status: null, created_by: "tester", created_at: timestamp, updated_at: timestamp, trigger_spec: { kind: "interval", interval_seconds: 3600 }, agent_binding_snapshot: null, permission_snapshot: { autonomy_mode: "assisted", preauthorized_tools: [], captured_at: timestamp }, source_session_id: null, source_message_id: null, retry_policy: { max_attempts: 1, backoff_seconds: 30 }, concurrency_policy: { mode: "skip_if_running", max_runtime_seconds: 1800 } });
      const scheduleRun: UserScheduleRunRecord = saveUserScheduleRun({ run_id: "schedule-run-primary", schedule_id: schedule.schedule_id, workspace_id: "default", scheduled_for: timestamp, status: "completed", session_id: "session-primary", assistant_message_id: null, error_code: null, error_message: null, started_at: timestamp, finished_at: timestamp });
      const changeSet: RuntimeWorkspaceChangeSet = { schema_version: 1, change_set_id: "wschange_primary", run_id: run.run_id, node_run_id: "node-primary", job_id: "job-primary", origin: "runtime", session_id: "session-primary", workspace_binding_id: "binding-primary", source_root: root, sandbox_root: path.join(root, "sandbox"), status: "pending", changes: [{ relative_path: "report.md", kind: "added", before_sha256: null, after_sha256: "b".repeat(64), before_size_bytes: null, after_size_bytes: 12, mode: 0o644, diff: { status: "available", truncated: false, lines: [{ kind: "added", text: "report", old_line: null, new_line: 1 }] } }], blocked_reason: null, created_at: timestamp, resolved_at: null, resolved_by: null, resolution_comment: null };
      getJsonStorageBackend().writeJson(path.join(RUNTIME_WORKSPACE_CHANGE_SETS_DIR, `${changeSet.change_set_id}.json`), changeSet);
      return { run, artifact, approval, audit, preview, notification, schedule, scheduleRun, changeSet };
    });

    const cutover = runRelationalCutover({ databasePath, dataDir: root, domains: ["artifact-governance"], targetPhase: "relational_primary", updatedBy: "artifact-primary-e2e", runtimeCapabilities: { "artifact-governance": { reader: true, writer: true, isActive: ({ database }) => isArtifactGovernanceRelationalPrimaryAdapterActive({ database }), evidence: "artifact/governance production stores" } } });
    assert.equal(cutover.domains[0]?.phase, "relational_primary");
    const storage = getJsonStorageBackend();
    for (const target of [
      path.join(ARTIFACTS_DIR, records.run.run_id, `${records.artifact.artifact_id}.json`), path.join(APPROVALS_DIR, `${records.approval.approval_id}.json`),
      ...storage.listJsonFiles(path.join(AUDIT_EVENTS_DIR, "default")), path.join(BROWSER_PREVIEWS_DIR, "session-primary", `${records.preview.preview_session_id}.json`),
      path.join(NOTIFICATIONS_DIR, "default", `${records.notification.notification_id}.json`), path.join(USER_SCHEDULES_DIR, "default", `${records.schedule.schedule_id}.json`),
      path.join(USER_SCHEDULE_RUNS_DIR, "default", records.schedule.schedule_id, `${records.scheduleRun.run_id}.json`), path.join(RUNTIME_WORKSPACE_CHANGE_SETS_DIR, `${records.changeSet.change_set_id}.json`),
    ]) if (storage.exists(target)) storage.removeJson(target);

    runWithSystemWorkspaceContext("default", () => {
      assert.equal(listArtifacts(records.run.run_id)[0]?.artifact_id, records.artifact.artifact_id);
      assert.equal(getApproval(records.approval.approval_id)?.summary, records.approval.summary);
      assert.equal(listAuditEvents({ workspaceId: "default" })[0]?.audit_id, records.audit.audit_id);
      assert.equal(verifyWorkspaceAuditChain("default"), true);
      assert.equal(getBrowserPreview("session-primary", records.preview.preview_session_id)?.allowed_origin, records.preview.allowed_origin);
      assert.equal(getNotification("default", records.notification.notification_id)?.title, "Done");
      assert.equal(getUserSchedule("default", records.schedule.schedule_id)?.name, "Daily");
      assert.equal(listUserScheduleRuns("default", records.schedule.schedule_id)[0]?.run_id, records.scheduleRun.run_id);
      assert.equal(findLegacyUserScheduleRun("default", records.schedule.schedule_id, records.scheduleRun.scheduled_for)?.run_id, records.scheduleRun.run_id);
      assert.equal(findLegacyUserScheduleRun("default", records.schedule.schedule_id, "missing"), null);
      assert.equal(deleteUserSchedule("default", records.schedule.schedule_id), true);
      assert.equal(getUserSchedule("default", records.schedule.schedule_id), null);
      assert.equal(deleteUserSchedule("default", records.schedule.schedule_id), false);
      assert.equal(listUserScheduleRuns("default", records.schedule.schedule_id)[0]?.run_id, records.scheduleRun.run_id);
      assert.equal(getRuntimeWorkspaceChangeSet(records.changeSet.change_set_id)?.changes[0]?.relative_path, "report.md");
      assert.equal(closeBrowserPreview("session-primary", records.preview.preview_session_id)?.status, "closed");
      assert.ok(updateNotificationState("default", records.notification.notification_id, "read")?.read_at);
      updateNotificationState("default", records.notification.notification_id, "dismiss");
      assert.equal(reopenNotification("default", records.notification.notification_id)?.dismissed_at, null);
      assert.equal(getNotification("default", records.notification.notification_id)?.read_at, null);
      assert.equal(rejectRuntimeWorkspaceChangeSet({ changeSetId: records.changeSet.change_set_id, actor: "tester" }).status, "rejected");
      assert.equal(storage.exists(path.join(BROWSER_PREVIEWS_DIR, "session-primary", `${records.preview.preview_session_id}.json`)), true);
      assert.equal(storage.exists(path.join(RUNTIME_WORKSPACE_CHANGE_SETS_DIR, `${records.changeSet.change_set_id}.json`)), true);
    });
  } finally {
    setJsonStorageBackend(previousBackend); restore(previousSqlitePath, "MY_MATE_SQLITE_PATH"); restore(previousStorageBackend, "MY_MATE_STORAGE_BACKEND"); restore(previousHelperRuntime, "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME"); overrideDataDir(previousDataDir); fs.rmSync(root, { recursive: true, force: true });
  }
});
