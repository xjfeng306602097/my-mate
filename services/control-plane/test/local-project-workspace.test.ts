import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { publishTaskArtifact, stageTaskArtifact } from "../src/durable-artifact-publisher.js";
import { createSessionAttachment, listSessionAttachments } from "../src/session-attachment-store.js";
import { getSession, saveSession } from "../src/session-store.js";
import { getTaskWorkspace } from "../src/task-workspace-store.js";
import { listSessionWorkspaceBindings } from "../src/workspace-binding-store.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

test("Desktop Projects bind Tasks and publish durable outputs without exposing host roots", async () => {
  resetTestRoot();
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-project-"));
  const server = await startTestServer({ desktopBridgeToken: "desktop-project-secret" });
  // Guarded writes are synchronous in this fixture. Don't leave an idle HTTP
  // socket pooled while the Windows helper runs on the test server's thread.
  const freshConnection = { connection: "close" };
  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Create a durable report",
      created_by: "test",
      defer_conversation_reply: true,
    }, freshConnection);
    const sessionId = created.body.session.session_id as string;
    const bound = await postJson(
      `${server.baseUrl}/api/internal/desktop/workspace-bindings`,
      {
        session_id: sessionId,
        desktop_instance_id: "desktop-project-test",
        capability_id: "project-capability",
        root_path: projectRoot,
        display_name: "Quarterly report",
        description: "Durable task outputs",
        output_relative_path: "deliverables",
        access: "snapshot-read",
        scope: "session",
      },
      { ...freshConnection, authorization: "Bearer desktop-project-secret" },
    );
    assert.equal(bound.status, 201);
    assert.equal(bound.body.project.name, "Quarterly report");
    assert.equal(bound.body.task_workspace.output_relative_path, "deliverables");
    assert.equal("root_path" in bound.body.project, false);

    const projects = await getJson(`${server.baseUrl}/api/projects`, freshConnection);
    assert.equal(projects.body.items.length, 1);
    assert.equal("root_path" in projects.body.items[0], false);

    const taskWorkspace = await getJson(`${server.baseUrl}/api/sessions/${sessionId}/task-workspace`, freshConnection);
    assert.equal(taskWorkspace.body.task_workspace.project.project_id, bound.body.project.project_id);
    assert.equal(getTaskWorkspace(sessionId)?.binding_id, bound.body.binding.binding_id);

    const published = publishTaskArtifact({
      sessionId,
      fileName: "report.md",
      content: Buffer.from("# Durable output\n", "utf8"),
    });
    assert.equal(published?.published_relative_path, "deliverables/report.md");
    assert.equal(fs.readFileSync(path.join(projectRoot, "deliverables", "report.md"), "utf8"), "# Durable output\n");

    const versionOne = publishTaskArtifact({
      sessionId,
      fileName: "report.md",
      content: Buffer.from("# Revised output\n", "utf8"),
      overwrite: false,
    });
    const versionTwo = publishTaskArtifact({
      sessionId,
      fileName: "report.md",
      content: Buffer.from("# Revised again\n", "utf8"),
      overwrite: false,
    });
    assert.equal(versionOne?.published_relative_path, "deliverables/report_v1.md");
    assert.equal(versionTwo?.published_relative_path, "deliverables/report_v2.md");
    assert.equal(fs.readFileSync(path.join(projectRoot, "deliverables", "report.md"), "utf8"), "# Durable output\n");
    assert.equal(fs.readFileSync(path.join(projectRoot, "deliverables", "report_v2.md"), "utf8"), "# Revised again\n");

    const archived = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/archive`, { reason: "Done" }, freshConnection);
    assert.equal(archived.status, 200);
    assert.equal(getTaskWorkspace(sessionId)?.status, "archived");
    assert.equal(fs.existsSync(path.join(projectRoot, "deliverables", "report.md")), true);

    const projectArchived = await postJson(
      `${server.baseUrl}/api/internal/desktop/projects/${bound.body.project.project_id}/archive`,
      {},
      { authorization: "Bearer desktop-project-secret" },
    );
    assert.equal(projectArchived.status, 200);
    assert.equal(projectArchived.body.removed_local_directory, false);
    assert.equal(fs.existsSync(projectRoot), true);
  } finally {
    await server.close();
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test("Assisted generated artifacts stay staged until one Desktop Inbox confirmation", async () => {
  resetTestRoot();
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-assisted-output-"));
  const server = await startTestServer({ desktopBridgeToken: "desktop-artifact-review-secret" });
  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Generate Word and PDF files",
      created_by: "test",
      autonomy_mode: "assisted",
      defer_conversation_reply: true,
    });
    const sessionId = created.body.session.session_id as string;
    const bound = await postJson(
      `${server.baseUrl}/api/internal/desktop/workspace-bindings`,
      {
        session_id: sessionId,
        desktop_instance_id: "desktop-artifact-review",
        capability_id: "artifact-review-capability",
        root_path: projectRoot,
        display_name: "Artifact review",
        output_relative_path: "outputs",
        access: "snapshot-read",
        scope: "session",
      },
      { authorization: "Bearer desktop-artifact-review-secret" },
    );
    assert.equal(bound.status, 201);

    const first = stageTaskArtifact({
      sessionId,
      fileName: "solar-terms.docx",
      content: Buffer.from("word-bytes", "utf8"),
      batchId: "artifact-batch-one",
      overwrite: false,
    });
    const second = stageTaskArtifact({
      sessionId,
      fileName: "solar-terms.pdf",
      content: Buffer.from("pdf-bytes", "utf8"),
      batchId: "artifact-batch-one",
      overwrite: false,
      reservedFileNames: ["solar-terms.docx"],
    });
    assert.ok(first);
    assert.equal(second?.change_set_id, first?.change_set_id);
    assert.equal(fs.existsSync(path.join(projectRoot, "outputs", "solar-terms.docx")), false);
    assert.equal(fs.existsSync(path.join(projectRoot, "outputs", "solar-terms.pdf")), false);

    createSessionAttachment({
      sessionId,
      request: {
        name: "solar-terms.docx",
        storage_uri: `session-output://${sessionId}/solar-terms.docx`,
        kind: "generated_output",
        metadata: {
          publication_status: "pending_review",
          pending_relative_path: first?.pending_relative_path,
          pending_change_set_id: first?.change_set_id,
        },
      },
    });
    createSessionAttachment({
      sessionId,
      request: {
        name: "solar-terms.pdf",
        storage_uri: `session-output://${sessionId}/solar-terms.pdf`,
        kind: "generated_output",
        metadata: {
          publication_status: "pending_review",
          pending_relative_path: second?.pending_relative_path,
          pending_change_set_id: second?.change_set_id,
        },
      },
    });
    const session = getSession(sessionId)!;
    session.status = "waiting_human";
    session.metadata = {
      ...session.metadata,
      requested_artifact_names: ["solar-terms.docx", "solar-terms.pdf"],
      completed_artifact_names: ["solar-terms.docx", "solar-terms.pdf"],
      missing_artifact_names: [],
      pending_artifact_review_names: ["solar-terms.docx", "solar-terms.pdf"],
      latest_workspace_change_set_id: first?.change_set_id,
    };
    saveSession(session);

    const inbox = await getJson(`${server.baseUrl}/api/runtime/workspace-change-sets?status=pending`);
    const review = (inbox.body.items as Array<Record<string, unknown>>).find(
      (item) => item.change_set_id === first?.change_set_id,
    );
    assert.equal(review?.origin, "artifact");
    assert.equal((review?.changes as unknown[]).length, 2);

    const publicApply = await postJson(
      `${server.baseUrl}/api/runtime/workspace-change-sets/${first?.change_set_id}/apply`,
      {},
    );
    assert.equal(publicApply.status, 409);
    assert.equal(publicApply.body.code, "desktop_apply_required");

    const desktopApply = await postJson(
      `${server.baseUrl}/api/internal/desktop/workspace-change-sets/${first?.change_set_id}/apply`,
      {
        desktop_instance_id: "desktop-artifact-review",
        capability_id: "artifact-review-capability",
      },
      { authorization: "Bearer desktop-artifact-review-secret" },
    );
    assert.equal(desktopApply.status, 200);
    assert.equal(desktopApply.body.status, "applied");
    assert.equal(fs.readFileSync(path.join(projectRoot, "outputs", "solar-terms.docx"), "utf8"), "word-bytes");
    assert.equal(fs.readFileSync(path.join(projectRoot, "outputs", "solar-terms.pdf"), "utf8"), "pdf-bytes");
    assert.deepEqual(
      listSessionAttachments(sessionId).map((item) => item.metadata.publication_status),
      ["published", "published"],
    );
    assert.equal(getSession(sessionId)?.status, "completed");
    assert.deepEqual(getSession(sessionId)?.metadata?.pending_artifact_review_names, []);
    const detailResponse = await fetch(`${server.baseUrl}/api/sessions/${sessionId}`);
    const detail = await detailResponse.json() as Record<string, any>;
    assert.equal(detailResponse.status, 200);
    assert.equal(detail.workspace_files.length, 2);
    assert.deepEqual(
      detail.workspace_files.map((file: Record<string, unknown>) => file.origin),
      ["artifact", "artifact"],
    );
  } finally {
    await server.close();
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test("Desktop can move assigned and unassigned Tasks between authorized Projects", async () => {
  resetTestRoot();
  const projectRootA = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-project-a-"));
  const projectRootB = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-project-b-"));
  const server = await startTestServer({ desktopBridgeToken: "desktop-move-secret" });
  const bind = (sessionId: string, rootPath: string, capabilityId: string, projectId = "") =>
    postJson(
      `${server.baseUrl}/api/internal/desktop/workspace-bindings`,
      {
        session_id: sessionId,
        desktop_instance_id: "desktop-move-test",
        capability_id: capabilityId,
        root_path: rootPath,
        display_name: path.basename(rootPath),
        output_relative_path: "outputs",
        ...(projectId ? { project_id: projectId } : {}),
        access: "snapshot-read",
        scope: "session",
      },
      { authorization: "Bearer desktop-move-secret" },
    );
  try {
    const assigned = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Move this task",
      created_by: "test",
      defer_conversation_reply: true,
    });
    const assignedSessionId = assigned.body.session.session_id as string;
    const completedSession = getSession(assignedSessionId)!;
    completedSession.status = "completed";
    saveSession(completedSession);
    const firstBinding = await bind(assignedSessionId, projectRootA, "capability-a");
    assert.equal(firstBinding.status, 201);
    const warmedDetail = await getJson(`${server.baseUrl}/api/sessions/${assignedSessionId}`);
    assert.equal(warmedDetail.body.task_workspace.project.project_id, firstBinding.body.project.project_id);
    const cacheHitResponse = await fetch(`${server.baseUrl}/api/sessions/${assignedSessionId}`);
    const cacheHitDetail = await cacheHitResponse.json() as Record<string, any>;
    assert.equal(cacheHitResponse.headers.get("x-my-mate-session-projection-cache"), "hit");
    assert.equal(cacheHitDetail.session.metadata.local_project_id, firstBinding.body.project.project_id);
    const moved = await bind(assignedSessionId, projectRootB, "capability-b");
    assert.equal(moved.status, 201);
    const reboundDetail = await getJson(`${server.baseUrl}/api/sessions/${assignedSessionId}`);
    assert.equal(reboundDetail.body.task_workspace.project.project_id, moved.body.project.project_id);
    assert.equal(reboundDetail.body.task_workspace.task_workspace_id, moved.body.task_workspace.task_workspace_id);
    assert.equal(reboundDetail.body.session.metadata.local_project_id, moved.body.project.project_id);
    assert.notEqual(moved.body.project.project_id, firstBinding.body.project.project_id);
    assert.equal(getTaskWorkspace(assignedSessionId)?.project_id, moved.body.project.project_id);
    assert.equal(getSession(assignedSessionId)?.metadata?.local_project_id, moved.body.project.project_id);
    const bindingHistory = listSessionWorkspaceBindings(assignedSessionId);
    assert.equal(bindingHistory.filter((binding) => binding.status === "active").length, 1);
    assert.equal(bindingHistory.find((binding) => binding.binding_id === firstBinding.body.binding.binding_id)?.status, "revoked");

    const unassigned = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Archive this task",
      created_by: "test",
      defer_conversation_reply: true,
    });
    const unassignedSessionId = unassigned.body.session.session_id as string;
    const assignedToB = await bind(
      unassignedSessionId,
      projectRootB,
      "capability-b",
      moved.body.project.project_id,
    );
    assert.equal(assignedToB.status, 201);
    assert.equal(getTaskWorkspace(unassignedSessionId)?.project_id, moved.body.project.project_id);

    const recovered = await bind(
      unassignedSessionId,
      projectRootB,
      "capability-b",
      "project-missing-after-storage-migration",
    );
    assert.equal(recovered.status, 201);
    assert.equal(recovered.body.project.project_id, moved.body.project.project_id);
    assert.equal(getTaskWorkspace(unassignedSessionId)?.project_id, moved.body.project.project_id);

    const rejected = await bind(
      unassignedSessionId,
      projectRootB,
      "wrong-capability",
      moved.body.project.project_id,
    );
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.code, "local_project_capability_mismatch");
    assert.equal(getTaskWorkspace(unassignedSessionId)?.project_id, moved.body.project.project_id);
    assert.equal("root_path" in moved.body.project, false);
  } finally {
    await server.close();
    fs.rmSync(projectRootA, { recursive: true, force: true });
    fs.rmSync(projectRootB, { recursive: true, force: true });
  }
});
