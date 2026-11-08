import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyRuntimeWorkspaceChangeSet,
  finalizeSandboxWorkspace,
  getRuntimeWorkspaceChangeSet,
  inspectSandboxWorkspace,
  prepareSandboxWorkspace,
  prepareSandboxWorkspaceAsync,
  rejectRuntimeWorkspaceChangeSet,
} from "../src/runtime/workspace-change-set.js";
import { RUNTIME_WORKSPACE_CHANGE_SETS_DIR } from "../src/config.js";
import { getJsonStorageBackend } from "../src/storage-backend.js";
import {
  addAgentDagTask,
  createAgentDag,
  saveAgentDag,
  saveAgentResult,
  saveAgentTask,
} from "../src/agent-orchestration-store.js";
import { buildRunRecord, saveRun } from "../src/run-store.js";
import { createSession } from "../src/session-store.js";
import { saveSession } from "../src/session-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { ensureRunWorkspace, finalizeRunWorkspace, runWorkspaceHostPath } from "../src/runtime/run-workspace.js";
import type { AgentBindingSnapshot, AgentRole } from "../src/types.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

function makeWorkspace(): { root: string; sandbox: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-workspace-"));
  const sandbox = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-sandbox-")), "project");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "edit.txt"), "before\n", "utf8");
  fs.writeFileSync(path.join(root, "delete.txt"), "remove me\n", "utf8");
  fs.writeFileSync(path.join(root, ".env"), "SECRET=blocked\n", "utf8");
  return { root, sandbox };
}

function acceptanceBinding(agentId: string, role: AgentRole): AgentBindingSnapshot {
  return {
    schema_version: 2,
    binding_id: `binding-${agentId}`,
    binding_mode: "pinned",
    agent_id: agentId,
    agent_version: 1,
    agent_name: agentId,
    agent_role: role,
    provider_id: "acceptance-provider",
    provider_connection_id: "acceptance-connection",
    connection_revision: "acceptance-revision",
    model_deployment_id: "acceptance-deployment",
    model: "acceptance-model",
    system_prompt: "Complete the assigned acceptance test.",
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 1 },
    skill_policy: { locked_skills: [], denied_skills: [], dynamic_activation: false },
    memory_policy: { enabled: false, automatic_recall: false, write_mode: "disabled" },
    context_policy: { compression_enabled: true, compression_threshold_percent: 80, max_continuation_rounds: 2 },
    runtime_policy: { runtime: "native", sandbox: "auto", timeout_seconds: 60 },
    workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    autonomy_ceiling: "assisted",
    artifact_policy: {},
    delivery_policy: {},
    snapshot_digest: `digest-${agentId}`,
    created_at: new Date().toISOString(),
  };
}

test("sandbox workspace produces an approval-gated change set and applies reviewed files", () => {
  resetTestRoot();
  const { root, sandbox } = makeWorkspace();
  prepareSandboxWorkspace({ sourceRoot: root, sandboxRoot: sandbox });
  assert.equal(fs.existsSync(path.join(sandbox, ".env")), false);

  fs.writeFileSync(path.join(sandbox, "src", "edit.txt"), "after\n", "utf8");
  fs.rmSync(path.join(sandbox, "delete.txt"));
  fs.writeFileSync(path.join(sandbox, "added.txt"), "new\n", "utf8");
  const changeSet = finalizeSandboxWorkspace({
    runId: "run-change-set",
    nodeRunId: "node-change-set",
    jobId: "job-change-set",
    sandboxRoot: sandbox,
  });

  assert.equal(changeSet?.status, "pending");
  assert.deepEqual(
    changeSet?.changes.map((change) => [change.relative_path, change.kind]),
    [["added.txt", "added"], ["delete.txt", "deleted"], ["src/edit.txt", "modified"]],
  );
  const editedDiff = changeSet?.changes.find((change) => change.relative_path === "src/edit.txt")?.diff;
  assert.equal(editedDiff?.status, "available");
  assert.ok(editedDiff?.lines.some((line) => line.kind === "deleted" && line.text === "before"));
  assert.ok(editedDiff?.lines.some((line) => line.kind === "added" && line.text === "after"));
  const applied = applyRuntimeWorkspaceChangeSet({
    changeSetId: changeSet?.change_set_id || "",
    actor: "operator-test",
    comment: "Reviewed in test",
    idempotencyKey: "apply-reviewed-change-set",
  });
  assert.equal(applied.status, "applied");
  assert.equal(fs.readFileSync(path.join(root, "src", "edit.txt"), "utf8"), "after\n");
  assert.equal(fs.existsSync(path.join(root, "delete.txt")), false);
  assert.equal(fs.readFileSync(path.join(root, "added.txt"), "utf8"), "new\n");
  assert.equal(fs.readFileSync(path.join(root, ".env"), "utf8"), "SECRET=blocked\n");
  const replayed = applyRuntimeWorkspaceChangeSet({
    changeSetId: changeSet?.change_set_id || "",
    actor: "operator-test",
    comment: "Reviewed in test",
    idempotencyKey: "apply-reviewed-change-set",
  });
  assert.equal(replayed.status, "applied");
  assert.equal(replayed.idempotency_replayed, true);
  assert.equal(replayed.apply_idempotency?.terminal_response?.ok, true);
  assert.throws(
    () => applyRuntimeWorkspaceChangeSet({
      changeSetId: changeSet?.change_set_id || "",
      actor: "operator-test",
      comment: "Different request",
      idempotencyKey: "apply-reviewed-change-set",
    }),
    /WORKSPACE_CHANGE_SET_IDEMPOTENCY_CONFLICT/u,
  );

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(path.dirname(sandbox), { recursive: true, force: true });
});

test("async sandbox snapshots exclude transient directories and yield during large copies", async () => {
  resetTestRoot();
  const { root, sandbox } = makeWorkspace();
  try {
    for (const directory of [".codex-tmp", ".tmp", ".venv", "tmp", "output", "release"]) {
      fs.mkdirSync(path.join(root, directory), { recursive: true });
      fs.writeFileSync(path.join(root, directory, "excluded.txt"), `${directory}\n`, "utf8");
    }
    const manyFiles = path.join(root, "src", "many-files");
    fs.mkdirSync(manyFiles, { recursive: true });
    for (let index = 0; index < 64; index += 1) {
      fs.writeFileSync(path.join(manyFiles, `file-${index}.txt`), `${index}\n`, "utf8");
    }

    let immediateRan = false;
    const immediate = new Promise<void>((resolve) => setImmediate(() => {
      immediateRan = true;
      resolve();
    }));
    const prepared = prepareSandboxWorkspaceAsync({ sourceRoot: root, sandboxRoot: sandbox });
    await immediate;
    await prepared;

    assert.equal(immediateRan, true);
    for (const directory of [".codex-tmp", ".tmp", ".venv", "tmp", "output", "release"]) {
      assert.equal(fs.existsSync(path.join(sandbox, directory)), false);
    }
    assert.equal(fs.readFileSync(path.join(sandbox, "src", "many-files", "file-63.txt"), "utf8"), "63\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.dirname(sandbox), { recursive: true, force: true });
  }
});

test("Workspace inspection includes Task-generated dist outputs without copying source build or dependency directories", () => {
  resetTestRoot();
  const { root, sandbox } = makeWorkspace();
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules", "dependency"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist", "existing-bundle.js"), "source build output\n", "utf8");
  fs.writeFileSync(path.join(root, "node_modules", "dependency", "index.js"), "source dependency\n", "utf8");
  try {
    prepareSandboxWorkspace({ sourceRoot: root, sandboxRoot: sandbox });
    assert.equal(fs.existsSync(path.join(sandbox, "dist")), false);
    assert.equal(fs.existsSync(path.join(sandbox, "node_modules")), false);

    fs.mkdirSync(path.join(sandbox, "dist"), { recursive: true });
    fs.mkdirSync(path.join(sandbox, "node_modules", "generated-dependency"), { recursive: true });
    fs.writeFileSync(path.join(sandbox, "dist", "index.html"), "<main>Task preview</main>\n", "utf8");
    fs.writeFileSync(path.join(sandbox, "dist", "README.md"), "# Task output\n", "utf8");
    fs.writeFileSync(path.join(sandbox, "node_modules", "generated-dependency", "index.js"), "ignored\n", "utf8");

    const preview = inspectSandboxWorkspace(sandbox);
    assert.deepEqual(preview?.changes.map((change) => [change.relative_path, change.kind]), [
      ["dist/README.md", "added"],
      ["dist/index.html", "added"],
    ]);
    const changeSet = finalizeSandboxWorkspace({
      runId: "run-dist-output",
      nodeRunId: "node-dist-output",
      jobId: "job-dist-output",
      sandboxRoot: sandbox,
    });
    assert.deepEqual(changeSet?.changes.map((change) => change.relative_path), ["dist/README.md", "dist/index.html"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.dirname(sandbox), { recursive: true, force: true });
  }
});

test("Python virtual environments are not deliverables while source symlinks still block publication", () => {
  resetTestRoot();
  const { root, sandbox } = makeWorkspace();
  try {
    prepareSandboxWorkspace({ sourceRoot: root, sandboxRoot: sandbox });
    const libraries = path.join(sandbox, "backend", ".venv", "lib");
    fs.mkdirSync(libraries, { recursive: true });
    fs.writeFileSync(path.join(libraries, "dependency.py"), "dependency = True\n");
    fs.symlinkSync(libraries, path.join(sandbox, "backend", ".venv", "lib64"), "junction");
    fs.writeFileSync(path.join(sandbox, "backend", "app.py"), "application = True\n");
    const preview = inspectSandboxWorkspace(sandbox);
    assert.equal(preview?.blocked_reason, null);
    assert.deepEqual(preview?.changes.map(change => change.relative_path), ["backend/app.py"]);
    fs.symlinkSync(path.join(root, "src"), path.join(sandbox, "linked-source"), "junction");
    assert.match(inspectSandboxWorkspace(sandbox)?.blocked_reason || "", /unsupported symbolic links: linked-source/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.dirname(sandbox), { recursive: true, force: true });
  }
});

test("workspace change application rejects concurrent source edits", () => {
  resetTestRoot();
  const { root, sandbox } = makeWorkspace();
  prepareSandboxWorkspace({ sourceRoot: root, sandboxRoot: sandbox });
  fs.writeFileSync(path.join(sandbox, "src", "edit.txt"), "sandbox edit\n", "utf8");
  const changeSet = finalizeSandboxWorkspace({
    runId: "run-conflict",
    nodeRunId: "node-conflict",
    jobId: "job-conflict",
    sandboxRoot: sandbox,
  });
  fs.writeFileSync(path.join(root, "src", "edit.txt"), "user edit\n", "utf8");

  assert.throws(
    () => applyRuntimeWorkspaceChangeSet({
      changeSetId: changeSet?.change_set_id || "",
      actor: "operator-test",
      idempotencyKey: "conflicting-source-apply",
    }),
    /WORKSPACE_CONFLICT/u,
  );
  const failed = getRuntimeWorkspaceChangeSet(changeSet?.change_set_id || "");
  assert.equal(failed?.status, "apply_failed");
  assert.equal(failed?.apply_idempotency?.status, "failed");
  assert.equal(failed?.apply_idempotency?.terminal_response?.error_code, "workspace_conflict");
  // Replaying the same reviewed request must return the original terminal
  // conflict instead of leaving a permanent in_progress lock.
  assert.throws(
    () => applyRuntimeWorkspaceChangeSet({
      changeSetId: changeSet?.change_set_id || "",
      actor: "operator-test",
      idempotencyKey: "conflicting-source-apply",
    }),
    /WORKSPACE_CONFLICT/u,
  );
  const rejected = rejectRuntimeWorkspaceChangeSet({
    changeSetId: changeSet?.change_set_id || "",
    actor: "operator-test",
    comment: "Source changed",
  });
  assert.equal(rejected.status, "rejected");
  assert.equal(fs.readFileSync(path.join(root, "src", "edit.txt"), "utf8"), "user edit\n");

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(path.dirname(sandbox), { recursive: true, force: true });
});

test("Control Plane startup fails an interrupted Workspace apply closed", async () => {
  resetTestRoot();
  const { root, sandbox } = makeWorkspace();
  prepareSandboxWorkspace({ sourceRoot: root, sandboxRoot: sandbox });
  fs.writeFileSync(path.join(sandbox, "src", "edit.txt"), "interrupted edit\n", "utf8");
  const changeSet = finalizeSandboxWorkspace({
    runId: "run-interrupted-apply",
    nodeRunId: "node-interrupted-apply",
    jobId: "job-interrupted-apply",
    sandboxRoot: sandbox,
  });
  assert.ok(changeSet);
  const actor = "operator-test";
  const comment = "Interrupted review";
  const idempotencyKey = "interrupted-workspace-apply";
  const requestDigest = createHash("sha256").update(JSON.stringify({
    change_set_id: changeSet.change_set_id,
    actor,
    comment,
  })).digest("hex");
  getJsonStorageBackend().writeJson(
    path.join(RUNTIME_WORKSPACE_CHANGE_SETS_DIR, `${encodeURIComponent(changeSet.change_set_id)}.json`),
    {
      ...changeSet,
      apply_idempotency: {
        idempotency_key: idempotencyKey,
        request_digest: requestDigest,
        status: "in_progress",
        terminal_response: null,
        updated_at: "2026-08-15T00:00:00.000Z",
      },
    },
  );

  const server = await startTestServer();
  try {
    const recovered = await getJson(
      `${server.baseUrl}/api/runtime/workspace-change-sets/${changeSet.change_set_id}`,
    );
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.status, "apply_failed");
    assert.equal(recovered.body.apply_idempotency.status, "failed");
    assert.equal(
      recovered.body.apply_idempotency.terminal_response.error_code,
      "workspace_apply_interrupted",
    );
    const replay = await postJson(
      `${server.baseUrl}/api/runtime/workspace-change-sets/${changeSet.change_set_id}/apply`,
      {
        requested_by: actor,
        comment,
        idempotency_key: idempotencyKey,
      },
    );
    assert.equal(replay.status, 409);
    assert.equal(replay.body.code, "workspace_apply_interrupted");
    assert.equal(fs.readFileSync(path.join(root, "src", "edit.txt"), "utf8"), "before\n");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.dirname(sandbox), { recursive: true, force: true });
  }
});

test("workspace change application rolls back earlier files when a later commit fails", () => {
  resetTestRoot();
  const { root, sandbox } = makeWorkspace();
  prepareSandboxWorkspace({ sourceRoot: root, sandboxRoot: sandbox });
  fs.writeFileSync(path.join(sandbox, "delete.txt"), "updated delete file\n", "utf8");
  fs.writeFileSync(path.join(sandbox, "src", "edit.txt"), "updated edit file\n", "utf8");
  const changeSet = finalizeSandboxWorkspace({
    runId: "run-rollback",
    nodeRunId: "node-rollback",
    jobId: "job-rollback",
    sandboxRoot: sandbox,
  });
  const originalRename = fs.renameSync;
  const originalCopy = fs.copyFileSync;
  const failingTarget = path.join(root, "src", "edit.txt");
  let commitRenames = 0;
  (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((source, target) => {
    if (String(source).includes(".my-mate-") && String(source).endsWith(".tmp")) {
      commitRenames += 1;
      if (commitRenames === 2) throw new Error("simulated rename failure");
    }
    return originalRename(source, target);
  }) as typeof fs.renameSync;
  (fs as unknown as { copyFileSync: typeof fs.copyFileSync }).copyFileSync = ((source, target, mode) => {
    if (String(source).endsWith(".tmp") && path.resolve(String(target)) === path.resolve(failingTarget)) {
      throw new Error("simulated copy failure");
    }
    return originalCopy(source, target, mode);
  }) as typeof fs.copyFileSync;
  try {
    assert.throws(
      () => applyRuntimeWorkspaceChangeSet({ changeSetId: changeSet?.change_set_id || "", actor: "operator-test" }),
      /simulated copy failure/u,
    );
    assert.equal(fs.readFileSync(path.join(root, "delete.txt"), "utf8"), "remove me\n");
    assert.equal(fs.readFileSync(path.join(root, "src", "edit.txt"), "utf8"), "before\n");
  } finally {
    (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = originalRename;
    (fs as unknown as { copyFileSync: typeof fs.copyFileSync }).copyFileSync = originalCopy;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.dirname(sandbox), { recursive: true, force: true });
  }
});

test("Run Workspace preserves earlier worker edits and produces one final Change Set", () => {
  resetTestRoot();
  const { root } = makeWorkspace();
  try {
    ensureRunWorkspace({ runId: "run-shared-workspace", sourceRoot: root });
    const sandbox = runWorkspaceHostPath("run-shared-workspace");
    fs.writeFileSync(path.join(sandbox, "src", "edit.txt"), "first worker\n", "utf8");
    ensureRunWorkspace({ runId: "run-shared-workspace", sourceRoot: root });
    assert.equal(fs.readFileSync(path.join(sandbox, "src", "edit.txt"), "utf8"), "first worker\n");
    fs.writeFileSync(path.join(sandbox, "second.txt"), "second worker\n", "utf8");
    const changeSet = finalizeRunWorkspace({
      runId: "run-shared-workspace",
      nodeRunId: "node-final",
      jobId: "job-final",
    });
    assert.deepEqual(
      changeSet?.changes.map((change) => change.relative_path),
      ["second.txt", "src/edit.txt"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("workspace change previews distinguish binary, oversized, and truncated text", () => {
  resetTestRoot();
  const { root, sandbox } = makeWorkspace();
  fs.writeFileSync(path.join(root, "binary.dat"), Buffer.from([0, 1, 2, 3]));
  fs.writeFileSync(path.join(root, "oversized.txt"), "a".repeat(256 * 1024 + 1), "utf8");
  fs.writeFileSync(path.join(root, "long-line.txt"), `${"x".repeat(2_100)}\n`, "utf8");
  prepareSandboxWorkspace({ sourceRoot: root, sandboxRoot: sandbox });

  fs.writeFileSync(path.join(sandbox, "binary.dat"), Buffer.from([0, 9, 8, 7]));
  fs.writeFileSync(path.join(sandbox, "oversized.txt"), "b".repeat(256 * 1024 + 1), "utf8");
  fs.writeFileSync(path.join(sandbox, "long-line.txt"), `${"y".repeat(2_100)}\n`, "utf8");
  const changeSet = finalizeSandboxWorkspace({
    runId: "run-preview-change",
    nodeRunId: "node-preview-change",
    jobId: "job-preview-change",
    sandboxRoot: sandbox,
  });

  const binary = changeSet?.changes.find((change) => change.relative_path === "binary.dat");
  const oversized = changeSet?.changes.find((change) => change.relative_path === "oversized.txt");
  const longLine = changeSet?.changes.find((change) => change.relative_path === "long-line.txt");
  assert.equal(binary?.diff.status, "binary");
  assert.equal(binary?.diff.truncated, false);
  assert.equal(oversized?.diff.status, "too_large");
  assert.equal(oversized?.diff.truncated, true);
  assert.equal(longLine?.diff.status, "available");
  assert.equal(longLine?.diff.truncated, true);
  assert.deepEqual(longLine?.diff.lines.map((line) => line.kind), ["deleted", "added"]);
  assert.ok(longLine?.diff.lines.every((line) => line.text.length <= 2_000));

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(path.dirname(sandbox), { recursive: true, force: true });
});

test("workspace change set API lists and applies pending changes", async () => {
  resetTestRoot();
  const { root, sandbox } = makeWorkspace();
  prepareSandboxWorkspace({ sourceRoot: root, sandboxRoot: sandbox });
  fs.writeFileSync(path.join(sandbox, "src", "edit.txt"), "api edit\n", "utf8");
  const changeSet = finalizeSandboxWorkspace({
    runId: "run-api-change",
    nodeRunId: "node-api-change",
    jobId: "job-api-change",
    sandboxRoot: sandbox,
  });
  const server = await startTestServer();
  try {
    const listed = await getJson(`${server.baseUrl}/api/runtime/workspace-change-sets?status=pending`);
    assert.equal(listed.status, 200);
    assert.ok((listed.body.items as Array<{ change_set_id: string }>).some(
      (item) => item.change_set_id === changeSet?.change_set_id,
    ));
    const applied = await postJson(
      `${server.baseUrl}/api/runtime/workspace-change-sets/${changeSet?.change_set_id}/apply`,
      { comment: "API review" },
    );
    assert.equal(applied.status, 200);
    assert.equal(applied.body.status, "applied");
    assert.equal(fs.readFileSync(path.join(root, "src", "edit.txt"), "utf8"), "api edit\n");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.dirname(sandbox), { recursive: true, force: true });
  }
});

test("Agent DAG Change Sets remain blocked until every required result is verified", async () => {
  resetTestRoot();
  const { root, sandbox } = makeWorkspace();
  const main = acceptanceBinding("acceptance-main", "orchestrator");
  const worker = acceptanceBinding("acceptance-worker", "worker");
  const session = createSession({
    title: "Acceptance-gated Change Set",
    provider_connection_id: main.provider_connection_id,
    model: main.model,
  });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "acceptance-change-set-dag",
    title: "Acceptance Change Set",
    objective: "Apply changes only after verified execution.",
    orchestratorBinding: main,
    createdBy: "test",
  });
  const work = addAgentDagTask({
    dag,
    name: "Implement",
    objective: "Implement and verify the requested file change.",
    binding: worker,
    idempotencyKey: "acceptance-change-set-worker",
  });

  work.task.status = "running";
  work.node.status = "running";
  dag.status = "running";
  saveAgentTask(work.task);
  saveAgentDag(dag);

  prepareSandboxWorkspace({ sourceRoot: root, sandboxRoot: sandbox });
  fs.writeFileSync(path.join(sandbox, "src", "edit.txt"), "acceptance edit\n", "utf8");
  const changeSet = finalizeSandboxWorkspace({
    runId: "run-acceptance-change",
    nodeRunId: "node-acceptance-change",
    jobId: "job-acceptance-change",
    sandboxRoot: sandbox,
    sessionId: session.session_id,
  });
  session.metadata = {
    ...session.metadata,
    latest_workspace_change_set_id: changeSet?.change_set_id,
    workspace_change_set_agent_dag_id: dag.dag_id,
  };
  saveSession(session);

  work.task.status = "blocked";
  work.node.status = "blocked";
  dag.status = "waiting_human";
  saveAgentTask(work.task);
  saveAgentDag(dag);

  const server = await startTestServer();
  try {
    const blocked = await postJson(
      `${server.baseUrl}/api/runtime/workspace-change-sets/${changeSet?.change_set_id}/apply`,
      { comment: "Must not apply blocked work" },
    );
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, "agent_dag_acceptance_incomplete");
    assert.equal(fs.readFileSync(path.join(root, "src", "edit.txt"), "utf8"), "before\n");

    work.task.status = "completed";
    work.node.status = "completed";
    dag.status = "completed";
    saveAgentTask(work.task);
    saveAgentResult({
      task_id: work.task.task_id,
      agent_run_id: "agent-run-acceptance-change",
      status: "completed",
      summary: "Implementation and verification succeeded.",
      output: { changed_file: "src/edit.txt" },
      artifact_refs: [],
      verification: {
        status: "verified",
        reviewer_agent_run_id: null,
        evidence: { checks_passed: true },
      },
      error_code: null,
    });
    saveAgentDag(dag);

    const applied = await postJson(
      `${server.baseUrl}/api/runtime/workspace-change-sets/${changeSet?.change_set_id}/apply`,
      { comment: "All DAG acceptance checks passed" },
    );
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.status, "applied");
    assert.equal(fs.readFileSync(path.join(root, "src", "edit.txt"), "utf8"), "acceptance edit\n");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.dirname(sandbox), { recursive: true, force: true });
  }
});

test("bound local Change Sets require the authenticated Desktop apply boundary", async () => {
  resetTestRoot();
  const { root, sandbox } = makeWorkspace();
  const session = createSession({ initial_message: "Edit project", created_by: "test" });
  const binding = registerWorkspaceBinding({
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    desktopInstanceId: "desktop-apply-test",
    capabilityId: "capability-apply-test",
    rootPath: root,
    access: "sandbox-write",
    scope: "session",
  });
  const run = buildRunRecord({
    intent: "Edit project",
    template_id: "test-template",
    inputs: {},
  });
  run.workspace_binding_id = binding.binding_id;
  saveRun(run);
  prepareSandboxWorkspace({ sourceRoot: root, sandboxRoot: sandbox });
  fs.writeFileSync(path.join(sandbox, "src", "edit.txt"), "desktop edit\n", "utf8");
  const changeSet = finalizeSandboxWorkspace({
    runId: run.run_id,
    nodeRunId: "node-desktop-apply",
    jobId: "job-desktop-apply",
    sandboxRoot: sandbox,
    sessionId: session.session_id,
    workspaceBindingId: binding.binding_id,
  });
  const server = await startTestServer({ desktopBridgeToken: "desktop-apply-secret" });
  try {
    const publicApply = await postJson(
      `${server.baseUrl}/api/runtime/workspace-change-sets/${changeSet?.change_set_id}/apply`,
      {},
    );
    assert.equal(publicApply.status, 409);
    assert.equal(publicApply.body.code, "desktop_apply_required");
    const applied = await postJson(
      `${server.baseUrl}/api/internal/desktop/workspace-change-sets/${changeSet?.change_set_id}/apply`,
      {
        desktop_instance_id: "desktop-apply-test",
        capability_id: "capability-apply-test",
        idempotency_key: "desktop-apply-request-1",
      },
      { authorization: "Bearer desktop-apply-secret" },
    );
    assert.equal(applied.status, 200);
    assert.equal(fs.readFileSync(path.join(root, "src", "edit.txt"), "utf8"), "desktop edit\n");
    const replayed = await postJson(
      `${server.baseUrl}/api/internal/desktop/workspace-change-sets/${changeSet?.change_set_id}/apply`,
      {
        desktop_instance_id: "desktop-apply-test",
        capability_id: "capability-apply-test",
        idempotency_key: "desktop-apply-request-1",
      },
      { authorization: "Bearer desktop-apply-secret" },
    );
    assert.equal(replayed.status, 200);
    assert.equal(replayed.body.idempotency_replayed, true);
    const conflictingReplay = await postJson(
      `${server.baseUrl}/api/internal/desktop/workspace-change-sets/${changeSet?.change_set_id}/apply`,
      {
        desktop_instance_id: "desktop-apply-test",
        capability_id: "capability-apply-test",
        idempotency_key: "desktop-apply-request-1",
        comment: "Different request",
      },
      { authorization: "Bearer desktop-apply-secret" },
    );
    assert.equal(conflictingReplay.status, 409);
    assert.equal(conflictingReplay.body.code, "idempotency_conflict");
    registerWorkspaceBinding({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      desktopInstanceId: "desktop-apply-test",
      capabilityId: "rotated-capability-apply-test",
      rootPath: root,
      access: "sandbox-write",
      scope: "session",
    });
    const unauthorizedReplay = await postJson(
      `${server.baseUrl}/api/internal/desktop/workspace-change-sets/${changeSet?.change_set_id}/apply`,
      {
        desktop_instance_id: "desktop-apply-test",
        capability_id: "capability-apply-test",
        idempotency_key: "desktop-apply-request-1",
      },
      { authorization: "Bearer desktop-apply-secret" },
    );
    assert.equal(unauthorizedReplay.status, 409);
    assert.equal(unauthorizedReplay.body.code, "workspace_binding_invalid");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.dirname(sandbox), { recursive: true, force: true });
  }
});

test("Desktop apply fails closed when the recorded Binding was rotated, even to a matching replacement", async () => {
  resetTestRoot();
  const { root, sandbox } = makeWorkspace();
  const session = createSession({ initial_message: "Edit project", created_by: "test" });
  const bindingInput = {
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    desktopInstanceId: "desktop-replacement-test",
    capabilityId: "capability-replacement-test",
    rootPath: root,
    access: "sandbox-write" as const,
    scope: "session" as const,
  };
  const original = registerWorkspaceBinding(bindingInput);
  const run = buildRunRecord({
    intent: "Edit project",
    template_id: "test-template",
    inputs: {},
  });
  run.workspace_binding_id = original.binding_id;
  saveRun(run);
  prepareSandboxWorkspace({ sourceRoot: root, sandboxRoot: sandbox });
  fs.writeFileSync(path.join(sandbox, "src", "edit.txt"), "replacement binding edit\n", "utf8");
  const changeSet = finalizeSandboxWorkspace({
    runId: run.run_id,
    nodeRunId: "node-replacement-apply",
    jobId: "job-replacement-apply",
    sandboxRoot: sandbox,
    sessionId: session.session_id,
    workspaceBindingId: original.binding_id,
  });
  const server = await startTestServer({ desktopBridgeToken: "desktop-replacement-secret" });
  try {
    registerWorkspaceBinding({ ...bindingInput, capabilityId: "temporary-rotation-capability" });
    const replacement = registerWorkspaceBinding(bindingInput);
    assert.notEqual(replacement.binding_id, original.binding_id);

    const rejected = await postJson(
      `${server.baseUrl}/api/internal/desktop/workspace-change-sets/${changeSet?.change_set_id}/apply`,
      {
        desktop_instance_id: bindingInput.desktopInstanceId,
        capability_id: bindingInput.capabilityId,
      },
      { authorization: "Bearer desktop-replacement-secret" },
    );
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.code, "workspace_binding_invalid");
    assert.equal(fs.readFileSync(path.join(root, "src", "edit.txt"), "utf8"), "before\n");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.dirname(sandbox), { recursive: true, force: true });
  }
});

test("Desktop apply rejects an active replacement Binding with a different capability", async () => {
  resetTestRoot();
  const { root, sandbox } = makeWorkspace();
  const session = createSession({ initial_message: "Edit project", created_by: "test" });
  const bindingInput = {
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    desktopInstanceId: "desktop-mismatch-test",
    capabilityId: "capability-original-test",
    rootPath: root,
    access: "sandbox-write" as const,
    scope: "session" as const,
  };
  const original = registerWorkspaceBinding(bindingInput);
  const run = buildRunRecord({ intent: "Edit project", template_id: "test-template", inputs: {} });
  run.workspace_binding_id = original.binding_id;
  saveRun(run);
  prepareSandboxWorkspace({ sourceRoot: root, sandboxRoot: sandbox });
  fs.writeFileSync(path.join(sandbox, "src", "edit.txt"), "must not apply\n", "utf8");
  const changeSet = finalizeSandboxWorkspace({
    runId: run.run_id,
    nodeRunId: "node-mismatch-apply",
    jobId: "job-mismatch-apply",
    sandboxRoot: sandbox,
    sessionId: session.session_id,
    workspaceBindingId: original.binding_id,
  });
  const server = await startTestServer({ desktopBridgeToken: "desktop-mismatch-secret" });
  try {
    registerWorkspaceBinding({ ...bindingInput, capabilityId: "capability-different-test" });
    const rejected = await postJson(
      `${server.baseUrl}/api/internal/desktop/workspace-change-sets/${changeSet?.change_set_id}/apply`,
      {
        desktop_instance_id: bindingInput.desktopInstanceId,
        capability_id: "capability-different-test",
      },
      { authorization: "Bearer desktop-mismatch-secret" },
    );
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.code, "workspace_binding_invalid");
    assert.equal(fs.readFileSync(path.join(root, "src", "edit.txt"), "utf8"), "before\n");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.dirname(sandbox), { recursive: true, force: true });
  }
});
