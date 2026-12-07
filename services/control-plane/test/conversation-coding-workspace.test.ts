import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { executionOutputDirectory } from "../src/execution-output.js";
import {
  applyConversationWorkspaceOperations,
  applyConversationWorkspaceOperationsAsync,
  conversationWorkspaceStatus,
  conversationSandboxFiles,
  readConversationSandboxFile,
  ConversationCodingError,
  finalizeConversationCodingTransaction,
  getConversationCodingTransaction,
  reconcileConversationWorkspaceOperation,
  runConversationWorkspaceCommand,
  searchConversationWorkspace,
  globConversationWorkspace,
} from "../src/conversation-coding-workspace.js";
import {
  applyRuntimeWorkspaceChangeSet,
  getRuntimeWorkspaceChangeSet,
} from "../src/runtime/workspace-change-set.js";
import {
  createJsonStorageBackend,
  getJsonStorageBackend,
  setJsonStorageBackend,
} from "../src/storage-backend.js";
import { executeConversationTool, getConversationToolDefinitions } from "../src/conversation-tools.js";
import { generateProviderConversationReply, terminalWorkspaceInterruption } from "../src/conversation-provider.js";
import { completeConversationAction, createConversationAction, getConversationAction, listConversationActions, markConversationActionApproved, markConversationActionPendingApproval, reconcileConversationAction, saveConversationAction } from "../src/conversation-action-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint, transitionTaskCheckpoint } from "../src/task-checkpoint-store.js";
import { getActiveSessionWorkspaceBinding, registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { postJson, resetTestRoot, startTestServer } from "./helpers.js";
import { CONVERSATION_CODING_WORKSPACES_DIR } from "../src/config.js";

function fixture() {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-conversation-code-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "edit.ts"), "export const value = 1;\n", "utf8");
  fs.writeFileSync(path.join(root, "remove.txt"), "remove\n", "utf8");
  fs.writeFileSync(path.join(root, "move.txt"), "move\n", "utf8");
  const session = createSession({ initial_message: "Edit this project", created_by: "test" });
  registerWorkspaceBinding({
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    desktopInstanceId: "desktop-code-test",
    capabilityId: "capability-code-test",
    rootPath: root,
    access: "sandbox-write",
    scope: "session",
  });
  return { root, session };
}

test("output storage failures finalize the command receipt and release its retry key", async () => {
  const { root, session } = fixture();
  const output = executionOutputDirectory(session.session_id);
  try {
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, "not a directory");
    const failed = await runConversationWorkspaceCommand({ session, idempotencyKey: "output-disk-failure", command: "node", args: ["-e", "process.exit(1)"], execDocker: async () => {
      throw Object.assign(new Error("command failed"), { code: 1, stdout: "x".repeat(32 * 1024), stderr: "failure" });
    } });
    assert.equal(failed.ok, false);
    assert.equal(getConversationCodingTransaction(session.session_id)!.operation_ledger.at(-1)?.status, "failed");
    fs.unlinkSync(output);
    const retried = await runConversationWorkspaceCommand({ session, idempotencyKey: "output-disk-failure", command: "node", args: ["-e", "process.exit(1)"], execDocker: async () => ({ stdout: "recovered", stderr: "" }) });
    assert.equal(retried.ok, true);
    assert.equal(retried.idempotent_replay, false);
  } finally {
    if (fs.existsSync(output) && fs.statSync(output).isFile()) fs.unlinkSync(output);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Workspace search reports a single-file path as correctable arguments, not an unknown execution failure", async () => {
  const { root, session } = fixture();
  try {
    await assert.rejects(searchConversationWorkspace({ session, path: "src/edit.ts", query: "value" }),
      error => error instanceof ConversationCodingError && error.code === "invalid_arguments");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Workspace search skips generated dependency trees and stops at its global scan limit", async () => {
  const { root, session } = fixture();
  try {
    fs.mkdirSync(path.join(root, "node_modules", "dependency"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", "dependency", "package.json"), "generated-search-marker\n", "utf8");
    fs.writeFileSync(path.join(root, "src", "package.json"), "source-search-marker\n", "utf8");

    const sourceOnly = await searchConversationWorkspace({ session, query: "search-marker" }) as {
      results: Array<{ path: string }>;
    };
    assert.deepEqual(sourceOnly.results.map((item) => item.path), ["src/package.json"]);

    fs.mkdirSync(path.join(root, "explicit-source", "node_modules", "dependency"), { recursive: true });
    fs.writeFileSync(path.join(root, "explicit-source", "node_modules", "dependency", "package.json"), "nested-generated-marker\n", "utf8");
    const nestedGenerated = await searchConversationWorkspace({
      session,
      path: "explicit-source",
      query: "nested-generated-marker",
    }) as { results: unknown[] };
    assert.deepEqual(nestedGenerated.results, []);

    const explicitlyRequestedDependency = await searchConversationWorkspace({
      session,
      path: "node_modules",
      query: "generated-search-marker",
    }) as { results: Array<{ path: string }> };
    assert.deepEqual(explicitlyRequestedDependency.results.map((item) => item.path), ["node_modules/dependency/package.json"]);

    const boundedRoot = path.join(root, "bounded");
    fs.mkdirSync(boundedRoot, { recursive: true });
    for (let index = 0; index < 5; index += 1) {
      fs.writeFileSync(path.join(boundedRoot, `file-${index}.txt`), `value ${index}\n`, "utf8");
    }
    const bounded = await searchConversationWorkspace({
      session,
      path: "bounded",
      query: "not-present",
      limits: { maxFiles: 2, maxDirectories: 10 },
    }) as { scanned_files: number; truncated: boolean; results: unknown[] };
    assert.equal(bounded.scanned_files, 2);
    assert.equal(bounded.truncated, true);
    assert.deepEqual(bounded.results, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Workspace search yields to timers and observes cancellation", async () => {
  const { root, session } = fixture();
  try {
    const searchRoot = path.join(root, "large-search");
    fs.mkdirSync(searchRoot, { recursive: true });
    for (let index = 0; index < 300; index += 1) {
      fs.writeFileSync(path.join(searchRoot, `file-${index}.txt`), `search value ${index}\n`, "utf8");
    }
    const controller = new AbortController();
    setImmediate(() => controller.abort(Object.assign(new Error("Search cancelled by test."), {
      code: "test_search_cancelled",
    })));
    await assert.rejects(
      searchConversationWorkspace({
        session,
        path: "large-search",
        query: "not-present",
        signal: controller.signal,
      }),
      (error: unknown) => (error as { code?: string }).code === "test_search_cancelled",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Workspace search timeout preserves its error code through the tool Action lifecycle", async () => {
  const { root, session } = fixture();
  try {
    const timedOut = await executeConversationTool({
      session,
      call: {
        id: "workspace-search-timeout",
        name: "workspace_search",
        arguments: { query: "not-present" },
      },
      searchWorkspace: async (input) => {
        const originalNow = Date.now;
        let calls = 0;
        Date.now = () => calls++ === 0 ? 0 : 60_001;
        try {
          return await searchConversationWorkspace({ ...input, timeoutMs: 60_000 });
        } finally {
          Date.now = originalNow;
        }
      },
    });

    assert.equal(timedOut.is_error, true);
    assert.equal(timedOut.content.code, "conversation_workspace_timed_out");
    assert.equal(getConversationAction(session.session_id, timedOut.action_id)?.status, "failed");
    assert.equal(
      getConversationAction(session.session_id, timedOut.action_id)?.error_code,
      "conversation_workspace_timed_out",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Conversation coding transaction keeps bulk edits sandboxed until reviewed apply", () => {
  const { root, session } = fixture();
  try {
    const beforeHash = "5d8f65d2774e206bc9f7a7a4ad39ca2dc563b5c31e46ab57ef4874961237ce29";
    const result = applyConversationWorkspaceOperations({
      session,
      idempotencyKey: "batch-1",
      operations: [
        { kind: "replace", path: "src/edit.ts", old_text: "value = 1", new_text: "value = 2", expected_sha256: beforeHash },
        { kind: "write", path: "src/new.ts", content: "export const added = true;\n" },
        { kind: "delete", path: "remove.txt" },
        { kind: "move", path: "move.txt", destination: "archive/moved.txt" },
      ],
    });
    assert.equal(result.ok, true);
    assert.equal(fs.readFileSync(path.join(root, "src", "edit.ts"), "utf8"), "export const value = 1;\n");
    assert.equal(fs.existsSync(path.join(root, "src", "new.ts")), false);
    assert.equal(fs.existsSync(path.join(root, "remove.txt")), true);

    const replay = applyConversationWorkspaceOperations({
      session,
      idempotencyKey: "batch-1",
      operations: [{ kind: "write", path: "should-not-exist.txt", content: "duplicate" }],
    });
    assert.equal(replay.idempotent_replay, true);
    const transaction = getConversationCodingTransaction(session.session_id);
    assert.ok(transaction);
    assert.equal(fs.existsSync(path.join(transaction!.sandbox_root, "should-not-exist.txt")), false);

    const status = conversationWorkspaceStatus(session);
    assert.deepEqual(
      (status.changes as Array<{ path: string; kind: string }>).map((change) => [change.path, change.kind]),
      [["archive/moved.txt", "added"], ["move.txt", "deleted"], ["remove.txt", "deleted"], ["src/edit.ts", "modified"], ["src/new.ts", "added"]],
    );
    const changeSet = finalizeConversationCodingTransaction(session);
    assert.equal(changeSet?.origin, "conversation");
    assert.equal(changeSet?.session_id, session.session_id);
    assert.equal(changeSet?.workspace_binding_id?.startsWith("wsbind_"), true);
    assert.equal(getConversationCodingTransaction(session.session_id)?.status, "awaiting_review");

    applyRuntimeWorkspaceChangeSet({ changeSetId: changeSet!.change_set_id, actor: "test-reviewer" });
    assert.equal(fs.readFileSync(path.join(root, "src", "edit.ts"), "utf8"), "export const value = 2;\n");
    assert.equal(fs.readFileSync(path.join(root, "src", "new.ts"), "utf8"), "export const added = true;\n");
    assert.equal(fs.existsSync(path.join(root, "remove.txt")), false);
    assert.equal(fs.readFileSync(path.join(root, "archive", "moved.txt"), "utf8"), "move\n");
    assert.equal(getConversationCodingTransaction(session.session_id)?.status, "closed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Shared Agent sandbox rejects an implicit cross-Agent overwrite and permits an explicit hash handoff", () => {
  const { root, session } = fixture();
  try {
    const firstAgent = createSession({ title: "First Agent" });
    firstAgent.metadata = { ...firstAgent.metadata, coding_workspace_owner_session_id: session.session_id, agent_task_id: "task-first" };
    const secondAgent = createSession({ title: "Second Agent" });
    secondAgent.metadata = { ...secondAgent.metadata, coding_workspace_owner_session_id: session.session_id, agent_task_id: "task-second" };

    applyConversationWorkspaceOperations({
      session: firstAgent,
      idempotencyKey: "first-owner",
      operations: [{ kind: "write", path: "src/shared.ts", content: "export const owner = 'first';\n" }],
    });
    assert.throws(() => applyConversationWorkspaceOperations({
      session: secondAgent,
      idempotencyKey: "implicit-overwrite",
      operations: [{ kind: "write", path: "src/shared.ts", content: "export const owner = 'second';\n" }],
    }), (error: unknown) => (error as { code?: string }).code === "workspace_path_claim_conflict");

    const transaction = getConversationCodingTransaction(session.session_id)!;
    const sharedPath = path.join(transaction.sandbox_root, "src", "shared.ts");
    const expectedSha256 = createHash("sha256").update(fs.readFileSync(sharedPath)).digest("hex");
    applyConversationWorkspaceOperations({
      session: secondAgent,
      idempotencyKey: "explicit-handoff",
      operations: [{ kind: "write", path: "src/shared.ts", content: "export const owner = 'second';\n", expected_sha256: expectedSha256 }],
    });
    assert.equal(fs.readFileSync(sharedPath, "utf8"), "export const owner = 'second';\n");
    assert.equal(getConversationCodingTransaction(session.session_id)?.path_claims["src/shared.ts"]?.agent_task_id, "task-second");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Concurrent async Agent writes under one parent Session reuse a single coding transaction", async () => {
  const { root, session } = fixture();
  try {
    const firstAgent = createSession({ title: "First concurrent Agent" });
    firstAgent.metadata = { ...firstAgent.metadata, coding_workspace_owner_session_id: session.session_id, agent_task_id: "task-concurrent-first" };
    const secondAgent = createSession({ title: "Second concurrent Agent" });
    secondAgent.metadata = { ...secondAgent.metadata, coding_workspace_owner_session_id: session.session_id, agent_task_id: "task-concurrent-second" };

    const [first, second] = await Promise.all([
      applyConversationWorkspaceOperationsAsync({
        session: firstAgent,
        idempotencyKey: "concurrent-first",
        operations: [{ kind: "write", path: "src/first-agent.ts", content: "export const first = true;\n" }],
      }),
      applyConversationWorkspaceOperationsAsync({
        session: secondAgent,
        idempotencyKey: "concurrent-second",
        operations: [{ kind: "write", path: "src/second-agent.ts", content: "export const second = true;\n" }],
      }),
    ]);

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(first.transaction_id, second.transaction_id);
    const transaction = getConversationCodingTransaction(session.session_id);
    assert.ok(transaction);
    assert.equal(transaction!.transaction_id, first.transaction_id);
    assert.equal(transaction!.operation_ledger.length, 2);
    assert.equal(fs.readFileSync(path.join(transaction!.sandbox_root, "src", "first-agent.ts"), "utf8"), "export const first = true;\n");
    assert.equal(fs.readFileSync(path.join(transaction!.sandbox_root, "src", "second-agent.ts"), "utf8"), "export const second = true;\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("An empty Workspace operation path is rejected before it creates a coding transaction", () => {
  const { root, session } = fixture();
  try {
    assert.throws(
      () => applyConversationWorkspaceOperations({
        session,
        idempotencyKey: "empty-operation-path",
        operations: [{ kind: "write", path: "", content: "must not snapshot\n" }],
      }),
      (error: unknown) => (error as { code?: string }).code === "workspace_path_invalid",
    );
    assert.equal(getConversationCodingTransaction(session.session_id), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Workspace configuration templates share the read/write policy while real secrets remain protected", async () => {
  const { root, session } = fixture();
  try {
    const written = applyConversationWorkspaceOperations({ session, idempotencyKey: "frontend-bootstrap", operations: [
      { kind: "write", path: "frontend/package.json", content: "{}\n" },
      { kind: "write", path: "frontend/.env.example", content: "VITE_API_BASE_URL=http://localhost:3000\n" },
      { kind: "write", path: "frontend/.gitignore", content: ".env.local\n" },
    ] });
    assert.equal(written.ok, true);
    const read = await executeConversationTool({ session, call: { id: "read-template", name: "workspace_read_text",
      arguments: { path: "frontend/.env.example" } } });
    assert.equal(read.is_error, false);
    assert.match(String(read.content.content), /VITE_API_BASE_URL/u);
    const listed = await executeConversationTool({ session, call: { id: "list-templates", name: "workspace_list",
      arguments: { path: "frontend" } } });
    assert.equal(listed.is_error, false);
    assert.ok((listed.content.entries as { path: string }[]).some(entry => entry.path === "frontend/.env.example"));
    for (const sensitive of ["frontend/.env", "frontend/.env.local", "frontend/.env.production", "secrets/.env.example", "frontend/key.pem"]) {
      assert.throws(() => applyConversationWorkspaceOperations({ session, idempotencyKey: `deny-${sensitive}`, operations: [
        { kind: "write", path: "frontend/should-not-exist.ts", content: "never\n" },
        { kind: "write", path: sensitive, content: "never\n" },
      ] }), (error: unknown) => (error as { code?: string }).code === "workspace_path_sensitive" && String(error).includes(sensitive));
    }
    const transaction = getConversationCodingTransaction(session.session_id)!;
    assert.equal(fs.existsSync(path.join(transaction.sandbox_root, "frontend/should-not-exist.ts")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Conversation coding batch rolls back earlier operations when a later operation fails", () => {
  const { root, session } = fixture();
  try {
    assert.throws(() => applyConversationWorkspaceOperations({
      session,
      idempotencyKey: "rollback-batch",
      operations: [
        { kind: "write", path: "first.txt", content: "created\n" },
        { kind: "replace", path: "src/edit.ts", old_text: "missing text", new_text: "never" },
      ],
    }), /old_text was not found/u);
    const transaction = getConversationCodingTransaction(session.session_id);
    assert.ok(transaction);
    assert.equal(fs.existsSync(path.join(transaction!.sandbox_root, "first.txt")), false);
    assert.equal(fs.readFileSync(path.join(transaction!.sandbox_root, "src", "edit.ts"), "utf8"), "export const value = 1;\n");
    assert.equal(transaction!.operation_ledger.at(-1)?.status, "failed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Windows missing guarded-write receipt fails the workspace operation without a successful replay", { skip: process.platform !== "win32" }, () => {
  const { root, session } = fixture();
  const childProcess = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");
  const original = childProcess.spawnSync;
  try {
    (childProcess as { spawnSync: typeof childProcess.spawnSync }).spawnSync = (() => (
      { status: 0, signal: null, output: [], pid: 1, stdout: "", stderr: "", error: undefined }
    )) as unknown as typeof childProcess.spawnSync;
    syncBuiltinESMExports();
    const write = () => applyConversationWorkspaceOperations({
      session,
      idempotencyKey: "missing-windows-write-receipt",
      operations: [{ kind: "write", path: "receipt.txt", content: "must not succeed\n" }],
    });
    assert.throws(write, (error: unknown) => (error as { code?: string }).code === "workspace_guarded_write_failed");
    assert.throws(write, (error: unknown) => (error as { code?: string }).code === "workspace_guarded_write_failed");
    const transaction = getConversationCodingTransaction(session.session_id)!;
    assert.equal(transaction.operation_ledger.filter((entry) => entry.idempotency_key === "missing-windows-write-receipt").length, 1);
    assert.equal(transaction.idempotency_index["missing-windows-write-receipt"]?.status, "failed");
    assert.equal(fs.existsSync(path.join(transaction.sandbox_root, "receipt.txt")), false);
  } finally {
    (childProcess as { spawnSync: typeof childProcess.spawnSync }).spawnSync = original;
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("failed Workspace operation idempotency keys can be retried and are replaced by success", () => {
  const { root, session } = fixture();
  try {
    assert.throws(() => applyConversationWorkspaceOperations({
      session,
      idempotencyKey: "retry-after-failure",
      operations: [{ kind: "replace", path: "src/edit.ts", old_text: "missing text", new_text: "never" }],
    }));
    const retried = applyConversationWorkspaceOperations({
      session,
      idempotencyKey: "retry-after-failure",
      operations: [{ kind: "write", path: "recovered.txt", content: "recovered\n" }],
    });
    assert.equal(retried.ok, true);
    assert.equal(retried.idempotent_replay, false);
    const transaction = getConversationCodingTransaction(session.session_id)!;
    assert.equal(transaction.operation_ledger.filter((entry) => entry.idempotency_key === "retry-after-failure").length, 1);
    assert.equal(transaction.operation_ledger.at(-1)?.status, "succeeded");
    assert.equal(fs.readFileSync(path.join(transaction.sandbox_root, "recovered.txt"), "utf8"), "recovered\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Workspace command tools disclose their real persistence and permission boundaries", () => {
  const tool = getConversationToolDefinitions().find(item => item.name === "workspace_run_command");
  assert.ok(tool);
  assert.match(tool.description, /fresh, non-root container/u);
  assert.match(tool.description, /\/tmp is disposable and noexec/u);
  assert.match(tool.description, /inside your writable Workspace scope/u);
  assert.match(tool.description, /public requires Desktop approval/u);
});

test("sandbox files are readable before finalization without applying project changes", async () => {
  const { root, session } = fixture();
  try {
    applyConversationWorkspaceOperations({ session, idempotencyKey: "sandbox-preview", operations: [
      { kind: "write", path: "frontend/index.html", content: "<h1>Ready for review</h1>" },
      { kind: "write", path: "backend/server.py", content: "print('ready')\n" },
    ] });
    const files = conversationSandboxFiles(session);
    assert.deepEqual(files.map((file) => file.relative_path), ["backend/server.py", "frontend/index.html"]);
    const file = readConversationSandboxFile(session, "frontend/index.html", files[0]!.transaction_id);
    assert.equal(file.content.toString(), "<h1>Ready for review</h1>");
    assert.equal(fs.existsSync(path.join(root, "frontend/index.html")), false);
    assert.equal(getConversationCodingTransaction(session.session_id)!.status, "active");
    assert.throws(() => readConversationSandboxFile(session, "../remove.txt", files[0]!.transaction_id));
    assert.throws(() => readConversationSandboxFile(session, "remove.txt", files[0]!.transaction_id), /not a readable generated/);
    assert.throws(() => readConversationSandboxFile(session, ".env", files[0]!.transaction_id));
    assert.throws(() => readConversationSandboxFile(session, "backend/server.py", "stale-transaction"), /no longer available/);
    const scopes = [{ read_globs: ["frontend/**"], write_globs: [], deny_globs: [] }];
    assert.deepEqual(conversationSandboxFiles(session, scopes).map((file) => file.relative_path), ["frontend/index.html"]);
    assert.throws(() => readConversationSandboxFile(session, "backend/server.py", files[0]!.transaction_id, scopes), /frozen read/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pending review previews stay transaction-bound and hash-bound until applied", () => {
  const { root, session } = fixture();
  try {
    applyConversationWorkspaceOperations({ session, idempotencyKey: "review-preview", operations: [
      { kind: "write", path: "review.txt", content: "reviewed\n" },
    ] });
    const changeSet = finalizeConversationCodingTransaction(session)!;
    const transaction = getConversationCodingTransaction(session.session_id)!;
    assert.equal(transaction.status, "awaiting_review");
    assert.deepEqual(conversationSandboxFiles(session).map(file => file.relative_path), ["review.txt"]);
    assert.equal(readConversationSandboxFile(session, "review.txt", transaction.transaction_id).content.toString(), "reviewed\n");
    assert.equal(fs.existsSync(path.join(root, "review.txt")), false);
    assert.throws(() => readConversationSandboxFile(session, "review.txt", "stale"), /no longer available/);
    assert.throws(() => readConversationSandboxFile(session, "review.txt", transaction.transaction_id,
      [{ read_globs: ["src/**"], write_globs: [], deny_globs: [] }]), /frozen read/);
    fs.writeFileSync(path.join(transaction.sandbox_root, "review.txt"), "tampered\n");
    assert.throws(() => readConversationSandboxFile(session, "review.txt", transaction.transaction_id), /changed during preview/);
    fs.writeFileSync(path.join(transaction.sandbox_root, "review.txt"), "reviewed\n");
    applyRuntimeWorkspaceChangeSet({ changeSetId: changeSet.change_set_id, actor: "test" });
    assert.deepEqual(conversationSandboxFiles(session), []);
    assert.throws(() => readConversationSandboxFile(session, "review.txt", transaction.transaction_id), /no longer available/);
  } finally {
    assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("my-mate-conversation-code-"));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sandbox preview includes verified same-content writes without exposing untouched source files", () => {
  const { root, session } = fixture();
  try {
    const original = fs.readFileSync(path.join(root, "src/edit.ts"), "utf8");
    applyConversationWorkspaceOperations({ session, idempotencyKey: "same-content-preview",
      operations: [{ kind: "write", path: "src/edit.ts", content: original }] });
    const transaction = getConversationCodingTransaction(session.session_id)!;
    assert.deepEqual(conversationSandboxFiles(session).map((file) => file.relative_path), ["src/edit.ts"]);
    assert.equal(readConversationSandboxFile(session, "src/edit.ts", transaction.transaction_id).content.toString(), original);
    assert.throws(() => readConversationSandboxFile(session, "remove.txt", transaction.transaction_id), /not a readable generated/);
    assert.equal(fs.readFileSync(path.join(root, "src/edit.ts"), "utf8"), original);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("frozen template deny is disclosed without broadening permission or creating part of a batch", () => {
  const { root, session } = fixture();
  try {
    const workspaceScopes = [{ read_globs: ["**/*"], write_globs: ["**/*"], deny_globs: ["**/.env.*"] }];
    assert.throws(() => applyConversationWorkspaceOperations({ session, idempotencyKey: "denied-template",
      workspaceScopes, operations: [
        { kind: "write", path: "backend/service.py", content: "print('ready')" },
        { kind: "write", path: "backend/.env.example", content: "PORT=8000" },
      ] }), (error: unknown) => error instanceof ConversationCodingError && error.code === "workspace_scope_denied"
        && /frozen path policy.*\*\*\/\.env\.\*/u.test(error.message) && /env.example/u.test(error.message));
    assert.equal(getConversationCodingTransaction(session.session_id), null);
    applyConversationWorkspaceOperations({ session, idempotencyKey: "allowed-template", workspaceScopes,
      operations: [{ kind: "write", path: "backend/env.example", content: "PORT=8000" }] });
    assert.equal(readConversationSandboxFile(session, "backend/env.example", getConversationCodingTransaction(session.session_id)!.transaction_id).content.toString(), "PORT=8000");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("shell command receipts retain nonzero test status instead of running a trailing success echo", async () => {
  const { root, session } = fixture();
  try {
    let effectiveArgs: string[] = [];
    const result = await runConversationWorkspaceCommand({ session, command: "sh", args: ["-c", "missing-test; echo EXIT=$?"],
      idempotencyKey: "failed-shell-test", execDocker: async (_command, args) => {
        effectiveArgs = args;
        throw Object.assign(new Error("missing-test: not found"), { code: 127, stdout: "", stderr: "missing-test: not found" });
      } });
    assert.equal(effectiveArgs.at(-2), "-ec");
    assert.equal(result.ok, false);
    assert.equal(result.exit_code, 127);
    assert.equal(result.error_code, "workspace_command_exit_nonzero");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Conversation sandbox commands are network-isolated and idempotent", async () => {
  const { root, session } = fixture();
  try {
    let calls = 0;
    let capturedArgs: string[] = [];
    const execute = async (_executable: string, args: string[]) => {
      calls += 1;
      capturedArgs = args;
      return { stdout: "tests passed\n", stderr: "" };
    };
    const first = await runConversationWorkspaceCommand({
      session,
      idempotencyKey: "test-command",
      command: "npm",
      args: ["test"],
      timeoutSeconds: 30,
      execDocker: execute,
    });
    const replay = await runConversationWorkspaceCommand({
      session,
      idempotencyKey: "test-command",
      command: "npm",
      args: ["test"],
      execDocker: execute,
    });
    assert.equal(first.ok, true);
    assert.equal((first.effective_execution_contract as { network: { effective: string } }).network.effective, "none");
    assert.equal(replay.idempotent_replay, true);
    assert.equal(calls, 1);
    assert.ok(capturedArgs.includes("none"));
    assert.ok(capturedArgs.includes("--cap-drop"));
    assert.ok(capturedArgs.includes("--read-only"));
    assert.ok(capturedArgs.includes("--tmpfs"));
    assert.ok(capturedArgs.includes("--mount"));
    assert.ok(capturedArgs.includes("NODE_ENV=development"));
    assert.equal(getConversationCodingTransaction(session.session_id)?.operation_ledger.length, 1);

    const publicResult = await runConversationWorkspaceCommand({
      session,
      idempotencyKey: "test-command-public",
      command: "node",
      network: "public",
      env: { NODE_ENV: "production", npm_config_include: "dev" },
      execDocker: execute,
    });
    assert.equal(publicResult.ok, true);
    assert.equal((publicResult.effective_execution_contract as { network: { effective: string; enforcement: string } }).network.effective, "public_unrestricted");
    assert.equal((publicResult.effective_execution_contract as { network: { enforcement: string } }).network.enforcement, "docker_network_unrestricted");
    assert.equal(capturedArgs[capturedArgs.indexOf("--network") + 1], "bridge");
    const nodeEnvironments = capturedArgs.filter(value => value.startsWith("NODE_ENV="));
    assert.deepEqual(nodeEnvironments, ["NODE_ENV=development", "NODE_ENV=production"]);
    assert.ok(capturedArgs.includes("npm_config_include=dev"));
    await assert.rejects(runConversationWorkspaceCommand({
      session, idempotencyKey: "invalid-env-name", command: "node", env: { "BAD-NAME": "not allowed" }, execDocker: execute,
    }), /Command environment contains an invalid entry/u);
    assert.equal(calls, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const backend of ["file", "sqlite"] as const) {
  for (const fails of [false, true]) {
    test(`concurrent ${backend} Workspace command ${fails ? "failure" : "success"} preserves newer receipts and path ownership`, async () => {
      const { root } = fixture();
      const previousBackend = getJsonStorageBackend();
      const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
      process.env.MY_MATE_SQLITE_PATH = path.join(root, "concurrent.sqlite3");
      const storage = createJsonStorageBackend(backend);
      setJsonStorageBackend(storage);
      const session = createSession({ initial_message: "Parallel branch commands", created_by: "test" });
      registerWorkspaceBinding({
        workspaceId: session.workspace_id || "default", sessionId: session.session_id, desktopInstanceId: "parallel-command-test",
        capabilityId: "parallel-command-test", rootPath: root, access: "sandbox-write", scope: "session",
      });
      let release!: () => void;
      let started!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const dispatched = new Promise<void>(resolve => { started = resolve; });
      try {
        const slow = runConversationWorkspaceCommand({
          session, idempotencyKey: "slow", command: "node",
          execDocker: async () => {
            started();
            await pending;
            if (fails) throw Object.assign(new Error("Build failed"), { code: 1, stderr: "Build failed" });
            return { stdout: "Slow done", stderr: "" };
          },
        });
        await dispatched;
        await runConversationWorkspaceCommand({
          session, idempotencyKey: "fast", command: "node",
          execDocker: async () => ({ stdout: "Fast done", stderr: "" }),
        });
        applyConversationWorkspaceOperations({
          session, idempotencyKey: "new-file", operations: [{ kind: "write", path: "new-file.txt", content: "Preserve me" }],
        });
        release();
        assert.equal((await slow).ok, !fails);
        const transaction = getConversationCodingTransaction(session.session_id)!;
        assert.equal(transaction.idempotency_index.fast?.status, "succeeded");
        assert.equal(transaction.idempotency_index["new-file"]?.status, "succeeded");
        assert.equal(transaction.idempotency_index.slow?.status, fails ? "failed" : "succeeded");
        assert.ok(transaction.path_claims["new-file.txt"]);
        let replayed = false;
        const replay = await runConversationWorkspaceCommand({
          session, idempotencyKey: "fast", command: "node",
          execDocker: async () => { replayed = true; return { stdout: "", stderr: "" }; },
        });
        assert.equal(replay.idempotent_replay, true);
        assert.equal(replayed, false);
      } finally {
        release();
        setJsonStorageBackend(previousBackend);
        storage.dispose?.();
        if (previousSqlitePath === undefined) delete process.env.MY_MATE_SQLITE_PATH;
        else process.env.MY_MATE_SQLITE_PATH = previousSqlitePath;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
}

test("Invalid command cwd is rejected before execution, including container-absolute paths and traversal", async () => {
  const { root, session } = fixture();
  let executed = false;
  try {
    for (const cwd of ["/workspace", "../outside", "C:\\outside"]) {
      await assert.rejects(runConversationWorkspaceCommand({ session, idempotencyKey: "invalid-command-cwd", command: "python3", cwd,
        execDocker: async () => { executed = true; return { stdout: "", stderr: "" }; } }),
      error => error instanceof ConversationCodingError && error.code === "workspace_path_invalid");
    }
    assert.equal(executed, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Command test timeouts are ordinary exit feedback; only an actual process timeout interrupts the loop", async () => {
  const { root, session } = fixture();
  try {
    for (const detail of [
      { code: 1, stdout: "Error: timeout document.readyState === 'complete'", stderr: "AssertionError: 1", expected: "workspace_command_exit_nonzero" },
      { code: 1, stdout: "", stderr: "Test timed out waiting for #auth-form", expected: "workspace_command_exit_nonzero" },
      { code: "ETIMEDOUT", stdout: "", stderr: "", expected: "workspace_command_timeout" },
      { code: 1, killed: true, stdout: "", stderr: "", expected: "workspace_command_timeout" },
    ]) {
      const result = await runConversationWorkspaceCommand({
        session, idempotencyKey: `command-timeout-${detail.expected}-${String(detail.killed)}-${detail.stdout.length}-${detail.stderr.length}`, command: "python3",
        execDocker: async () => { throw Object.assign(new Error("Command failed"), detail); },
      });
      assert.equal(result.ok, false);
      assert.equal(result.error_code, detail.expected);
      assert.equal(result.stdout, detail.stdout);
      assert.equal(result.stderr, detail.stderr);
      const interruption = terminalWorkspaceInterruption([{ tool_call_id: "command", tool_name: "workspace_run_command", action_id: "command", is_error: true,
        content: { ...result, code: result.error_code } }]);
      assert.equal(Boolean(interruption), detail.expected === "workspace_command_timeout");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Workspace commands retain large failure receipts and remain retryable", async () => {
  const { root, session } = fixture();
  try {
    const stderr = "test failure\n".repeat(2000);
    const failed = await runConversationWorkspaceCommand({
      session, idempotencyKey: "large-failure", command: "npm", args: ["test"],
      execDocker: async () => { throw Object.assign(new Error("Tests failed"), { code: 1, stdout: "", stderr }); },
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.error_code, "workspace_command_exit_nonzero");
    assert.ok(stderr.endsWith(String(failed.stderr)));
    assert.ok(Buffer.byteLength(String(failed.stderr)) <= 8192);
    const failureRef = failed.stderr_ref as { relative_path: string; sha256: string };
    assert.equal(fs.readFileSync(path.join(executionOutputDirectory(session.session_id), failureRef.relative_path), "utf8"), stderr);
    assert.equal(createHash("sha256").update(stderr).digest("hex"), failureRef.sha256);
    const transaction = getConversationCodingTransaction(session.session_id)!;
    assert.equal(transaction.operation_ledger.at(-1)?.status, "failed");
    assert.ok(transaction.operation_ledger.at(-1)?.result.stderr_ref);
    const retried = await runConversationWorkspaceCommand({
      session, idempotencyKey: "large-failure", command: "npm", args: ["test"],
      execDocker: async () => ({ stdout: "Tests passed", stderr: "" }),
    });
    assert.equal(retried.ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SQLite Workspace command output artifacts exist on the real filesystem", async () => {
  const { root } = fixture();
  const previousBackend = getJsonStorageBackend();
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
  process.env.MY_MATE_SQLITE_PATH = path.join(root, "large-output.sqlite3");
  const storage = createJsonStorageBackend("sqlite");
  setJsonStorageBackend(storage);
  try {
    const session = createSession({ initial_message: "Capture actual test logs", created_by: "test" });
    registerWorkspaceBinding({ workspaceId: session.workspace_id || "default", sessionId: session.session_id,
      desktopInstanceId: "large-output-test", capabilityId: "large-output-test", rootPath: root, access: "sandbox-write", scope: "session" });
    const output = "test output\n".repeat(2000);
    const result = await runConversationWorkspaceCommand({ session, idempotencyKey: "large-sqlite-output", command: "node",
      execDocker: async () => { throw Object.assign(new Error("Tests failed"), { code: 1, stdout: output, stderr: output }); } });
    assert.equal(result.error_code, "workspace_command_exit_nonzero");
    const transaction = getConversationCodingTransaction(session.session_id)!;
    const receipt = transaction.operation_ledger.at(-1)!;
    assert.equal(receipt.status, "failed");
    for (const field of ["stdout", "stderr"]) {
      const reference = receipt.result[`${field}_ref`] as { relative_path: string };
      const filename = path.join(executionOutputDirectory(session.session_id), reference.relative_path);
      assert.equal(fs.readFileSync(filename, "utf8"), output);
    }
  } finally {
    setJsonStorageBackend(previousBackend);
    storage.dispose?.();
    if (previousSqlitePath === undefined) delete process.env.MY_MATE_SQLITE_PATH;
    else process.env.MY_MATE_SQLITE_PATH = previousSqlitePath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Conversation coding ledger is bounded while its idempotency index preserves recent evicted successes", () => {
  const { root, session } = fixture();
  try {
    for (let index = 0; index < 55; index += 1) {
      applyConversationWorkspaceOperations({
        session,
        idempotencyKey: `bounded-ledger-${index}`,
        operations: [{ kind: "write", path: `generated/file-${index}.txt`, content: `${index}\n` }],
      });
    }
    const transaction = getConversationCodingTransaction(session.session_id)!;
    assert.equal(transaction.operation_ledger.length, 50);
    assert.equal(transaction.operation_ledger_overflow.total, 5);
    assert.equal(transaction.operation_ledger_overflow.succeeded, 5);
    assert.equal(transaction.operation_ledger_overflow.file_batch, 5);
    assert.equal(Object.keys(transaction.idempotency_index).length, 55);

    const replay = applyConversationWorkspaceOperations({
      session,
      idempotencyKey: "bounded-ledger-0",
      operations: [{ kind: "write", path: "must-not-run.txt", content: "duplicate\n" }],
    });
    assert.equal(replay.idempotent_replay, true);
    assert.equal(fs.existsSync(path.join(transaction.sandbox_root, "must-not-run.txt")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Large command output retains its complete reference and bounded preview across idempotent replay", async () => {
  const { root, session } = fixture();
  try {
    const stdout = "command-output\n".repeat(2_000);
    let calls = 0;
    const execute = async () => {
      calls += 1;
      return { stdout, stderr: "" };
    };
    const first = await runConversationWorkspaceCommand({
      session,
      idempotencyKey: "large-command-output",
      command: "node",
      execDocker: execute,
    });
    const transaction = getConversationCodingTransaction(session.session_id)!;
    const persisted = transaction.operation_ledger.at(-1)!.result;
    const reference = persisted.stdout_ref as { relative_path: string; bytes: number };
    assert.ok(stdout.endsWith(String(first.stdout)));
    assert.ok(Buffer.byteLength(String(first.stdout)) <= 8192);
    assert.ok(String(persisted.stdout).length < stdout.length);
    assert.equal(reference.bytes, Buffer.byteLength(stdout, "utf8"));
    assert.equal(fs.readFileSync(path.join(executionOutputDirectory(session.session_id), reference.relative_path), "utf8"), stdout);

    const replay = await runConversationWorkspaceCommand({
      session,
      idempotencyKey: "large-command-output",
      command: "node",
      execDocker: execute,
    });
    assert.equal(replay.stdout, first.stdout);
    assert.deepEqual(replay.stdout_ref, first.stdout_ref);
    assert.equal(replay.idempotent_replay, true);
    assert.equal(calls, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Recovered running workspace intent is unknown and never re-executes", async () => {
  const { root, session } = fixture();
  try {
    applyConversationWorkspaceOperations({ session, idempotencyKey: "seed-recovery", operations: [{ kind: "write", path: "seed.txt", content: "seed\n" }] });
    const transaction = getConversationCodingTransaction(session.session_id)!;
    transaction.operation_ledger.push({
      idempotency_key: "crash-before-receipt",
      kind: "command",
      status: "running",
      summary: "node started.",
      result: { ok: false, operation_intent: true },
      created_at: "2026-08-18T00:00:00.000Z",
    });
    transaction.idempotency_index["crash-before-receipt"] = transaction.operation_ledger.at(-1)!;
    const storage = getJsonStorageBackend();
    storage.writeJson(path.join(CONVERSATION_CODING_WORKSPACES_DIR, encodeURIComponent(session.session_id), "current.json"), transaction);
    let calls = 0;
    await assert.rejects(
      runConversationWorkspaceCommand({ session, idempotencyKey: "crash-before-receipt", command: "node", execDocker: async () => { calls += 1; return { stdout: "", stderr: "" }; } }),
      (error: unknown) => (error as { code?: string }).code === "workspace_operation_unknown",
    );
    assert.equal(calls, 0);
    assert.equal(getConversationCodingTransaction(session.session_id)?.idempotency_index["crash-before-receipt"]?.status, "unknown");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Recovered unknown Conversation Action fails closed for idempotent side effects", async () => {
  const { root, session } = fixture();
  try {
    const prior = createConversationAction({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      toolCallId: "crashed-action",
      toolName: "workspace_run_command",
      arguments: { idempotency_key: "crashed-action", command: "node" },
      idempotencyKey: "crashed-action",
      riskLevel: "T2",
    });
    saveConversationAction({ ...prior, status: "unknown", updated_at: new Date().toISOString() });
    let calls = 0;
    const result = await executeConversationTool({
      session,
      call: { id: "retry-crashed-action", name: "workspace_run_command", arguments: { idempotency_key: "crashed-action", command: "node" } },
      runWorkspaceCommand: async () => { calls += 1; return { ok: true }; },
    });
    assert.equal(result.is_error, true);
    assert.equal(result.content.code, "idempotency_action_unknown");
    assert.equal(calls, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Unknown outcomes require explicit reconciliation before replay", async () => {
  const { root, session } = fixture();
  try {
    const prior = createConversationAction({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      toolCallId: "reconcile-action",
      toolName: "workspace_run_command",
      arguments: { idempotency_key: "reconcile-action", command: "node" },
      idempotencyKey: "reconcile-action",
      riskLevel: "T2",
    });
    saveConversationAction({ ...prior, status: "unknown", updated_at: new Date().toISOString() });
    const resolved = reconcileConversationAction({ action: getConversationAction(session.session_id, prior.action_id)!, outcome: "succeeded", response: { operator: "test" } });
    assert.equal(resolved.status, "succeeded");
    assert.equal(resolved.result?.reconciliation && typeof resolved.result.reconciliation === "object", true);

    applyConversationWorkspaceOperations({ session, idempotencyKey: "reconcile-workspace", operations: [{ kind: "write", path: "reconcile.txt", content: "ok\n" }] });
    const transaction = getConversationCodingTransaction(session.session_id)!;
    const entry = transaction.idempotency_index["reconcile-workspace"]!;
    entry.status = "unknown";
    transaction.idempotency_index[entry.idempotency_key] = entry;
    transaction.operation_ledger[transaction.operation_ledger.findIndex((item) => item.idempotency_key === entry.idempotency_key)] = entry;
    const storage = getJsonStorageBackend();
    storage.writeJson(path.join(CONVERSATION_CODING_WORKSPACES_DIR, encodeURIComponent(session.session_id), "current.json"), transaction);
    const reconciled = reconcileConversationWorkspaceOperation({ sessionId: session.session_id, idempotencyKey: "reconcile-workspace", outcome: "failed", response: { operator: "test" } });
    assert.equal(reconciled.idempotency_index["reconcile-workspace"]?.status, "failed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Unknown Conversation Action is exposed as a Human reconciliation gate", async () => {
  const { root, session } = fixture();
  const server = await startTestServer();
  try {
    const prior = createConversationAction({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      toolCallId: "http-reconcile-action",
      toolName: "workspace_run_command",
      arguments: { idempotency_key: "http-reconcile-action", command: "node" },
      idempotencyKey: "http-reconcile-action",
      riskLevel: "T2",
    });
    saveConversationAction({ ...prior, status: "unknown", updated_at: new Date().toISOString() });
    const listed = await fetch(`${server.baseUrl}/api/approvals`);
    const body = await listed.json() as { items: Array<{ approval_id: string; reconciliation_type?: string }> };
    const gate = body.items.find((item) => item.reconciliation_type === "conversation_action");
    assert.ok(gate);
    const resolved = await postJson(`${server.baseUrl}/api/approvals/${gate!.approval_id}/reconcile`, { outcome: "succeeded", response: { observed: true } });
    assert.equal(resolved.status, 200);
    assert.equal((getConversationAction(session.session_id, prior.action_id)!).status, "succeeded");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Agent Workspace scopes block direct writes and isolate command changes", async () => {
  const { root, session } = fixture();
  const scope = [{ read_globs: ["**/*"], write_globs: ["test/**"], deny_globs: [] }];
  try {
    assert.throws(() => applyConversationWorkspaceOperations({
      session,
      idempotencyKey: "scope-direct-denied",
      operations: [{ kind: "write", path: "src/forbidden.ts", content: "forbidden\n" }],
      workspaceScopes: scope,
    }), (error: unknown) => (error as { code?: string }).code === "workspace_scope_denied");

    const mountedWorkspace = (args: string[]) => {
      const mount = args.find((value) => value.startsWith("type=bind,source=") && value.endsWith(",target=/workspace"));
      assert.ok(mount);
      return mount.slice("type=bind,source=".length, -",target=/workspace".length);
    };
    const denied = await runConversationWorkspaceCommand({
      session,
      idempotencyKey: "scope-command-denied",
      command: "npm",
      args: ["test"],
      workspaceScopes: scope,
      execDocker: async (_executable, args) => {
        const commandRoot = mountedWorkspace(args);
        fs.mkdirSync(path.join(commandRoot, "test"), { recursive: true });
        fs.writeFileSync(path.join(commandRoot, "test", "generated.test.ts"), "allowed\n", "utf8");
        fs.writeFileSync(path.join(commandRoot, "src", "edit.ts"), "forbidden\n", "utf8");
        return { stdout: "", stderr: "" };
      },
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.error_code, "workspace_scope_denied");
    const transaction = getConversationCodingTransaction(session.session_id)!;
    assert.equal(fs.existsSync(path.join(transaction.sandbox_root, "test", "generated.test.ts")), false);
    assert.equal(fs.readFileSync(path.join(transaction.sandbox_root, "src", "edit.ts"), "utf8"), "export const value = 1;\n");

    const allowed = await runConversationWorkspaceCommand({
      session,
      idempotencyKey: "scope-command-allowed",
      command: "npm",
      args: ["test"],
      workspaceScopes: scope,
      execDocker: async (_executable, args) => {
        const commandRoot = mountedWorkspace(args);
        fs.mkdirSync(path.join(commandRoot, "test"), { recursive: true });
        fs.writeFileSync(path.join(commandRoot, "test", "generated.test.ts"), "allowed\n", "utf8");
        return { stdout: "tests passed\n", stderr: "" };
      },
    });
    assert.equal(allowed.ok, true);
    assert.deepEqual(allowed.changed_paths, ["test/generated.test.ts"]);
    assert.equal(fs.readFileSync(path.join(transaction.sandbox_root, "test", "generated.test.ts"), "utf8"), "allowed\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Agent Workspace mkdir may create the parent directory of an allowed write glob", () => {
  const { root, session } = fixture();
  const scope = [{ read_globs: ["**/*"], write_globs: ["outputs/r16/**"], deny_globs: [] }];
  try {
    const created = applyConversationWorkspaceOperations({
      session,
      idempotencyKey: "scope-mkdir-parent-allowed",
      operations: [{ kind: "mkdir", path: "outputs/r16" }],
      workspaceScopes: scope,
    });
    assert.equal(created.ok, true);
    const transaction = getConversationCodingTransaction(session.session_id)!;
    assert.equal(fs.existsSync(path.join(transaction.sandbox_root, "outputs", "r16")), true);

    assert.throws(() => applyConversationWorkspaceOperations({
      session,
      idempotencyKey: "scope-mkdir-elsewhere-denied",
      operations: [{ kind: "mkdir", path: "forbidden" }],
      workspaceScopes: scope,
    }), (error: unknown) => (error as { code?: string }).code === "workspace_scope_denied");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Conversation command failures preserve classification and fail the persisted Action", async () => {
  const { root, session } = fixture();
  try {
    const invalid = await executeConversationTool({
      session,
      call: {
        id: "schema-keyword-command",
        name: "workspace_run_command",
        arguments: { idempotency_key: "schema-keyword-command", command: "npm", args: ["test"], maxItems: 200 },
      },
    });
    assert.equal(invalid.is_error, true);
    assert.equal(invalid.content.code, "invalid_arguments");
    assert.match(String(invalid.content.message), /does not accept maxItems/u);

    const unavailable = await runConversationWorkspaceCommand({
      session,
      idempotencyKey: "docker-unavailable",
      command: "npm",
      args: ["test"],
      execDocker: async () => {
        throw Object.assign(new Error("Docker Desktop is not running"), {
          code: "ENOENT",
          stderr: "failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine",
        });
      },
    });
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.error_code, "workspace_command_docker_unavailable");

    const disconnected = await runConversationWorkspaceCommand({ session, idempotencyKey: "docker-daemon-disconnected",
      command: "node", args: ["--version"], execDockerControl: async () => {
        throw Object.assign(new Error("Docker command failed"), { code: 1,
          stderr: "failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine" });
      } });
    assert.equal(disconnected.error_code, "workspace_command_docker_unavailable");
    assert.match(String(disconnected.stderr), /dockerDesktopLinuxEngine/u);

    const failed = await executeConversationTool({
      session,
      call: {
        id: "nonzero-command",
        name: "workspace_run_command",
        arguments: { idempotency_key: "nonzero-command", command: "npm", args: ["test"] },
      },
      runWorkspaceCommand: async () => ({
        ok: false,
        error_code: "workspace_command_exit_nonzero",
        command: "npm",
        exit_code: 7,
        stdout: "",
        stderr: "tests failed",
      }),
    });
    assert.equal(failed.is_error, true);
    assert.equal(failed.content.code, "workspace_command_exit_nonzero");
    assert.equal(getConversationAction(session.session_id, failed.action_id)?.status, "failed");
    assert.equal(getConversationAction(session.session_id, failed.action_id)?.error_code, "workspace_command_exit_nonzero");

    const passed = await executeConversationTool({
      session,
      call: {
        id: "successful-command",
        name: "workspace_run_command",
        arguments: { idempotency_key: "successful-command", command: "npm", args: ["test"] },
      },
      runWorkspaceCommand: async () => ({ ok: true, command: "npm", exit_code: 0, stdout: "PASS\n", stderr: "" }),
    });
    assert.equal(passed.is_error, false);
    assert.equal(getConversationAction(session.session_id, passed.action_id)?.status, "succeeded");
    assert.equal(getConversationAction(session.session_id, passed.action_id)?.result?.exit_code, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Conversation command records an externally stopped Docker container as a resumable runtime interruption", async () => {
  const { root, session } = fixture();
  try {
    const calls: string[][] = [];
    let containerName = "";
    const executeDockerControl = async (_executable: string, args: string[]) => {
      calls.push(args);
      if (args[0] === "create") {
        assert.equal(args.includes("--rm"), false);
        containerName = args[args.indexOf("--name") + 1] || "";
        assert.match(containerName, /^my-mate-command-/u);
        return { stdout: `${containerName}\n`, stderr: "" };
      }
      if (args[0] === "start") return { stdout: "", stderr: "" };
      if (args[0] === "inspect") {
        assert.equal(args.at(-1), containerName);
        return { stdout: JSON.stringify({ Running: false, ExitCode: 137, OOMKilled: false, Error: "" }), stderr: "" };
      }
      if (args[0] === "logs") return { stdout: "COMMAND_STARTED\n", stderr: "" };
      if (args[0] === "rm") return { stdout: containerName, stderr: "" };
      throw new Error(`Unexpected Docker control command: ${args.join(" ")}`);
    };
    const interrupted = await runConversationWorkspaceCommand({
      session,
      idempotencyKey: "externally-stopped-command",
      command: "node",
      args: ["-e", "setTimeout(() => {}, 180000)"],
      timeoutSeconds: 300,
      execDockerControl: executeDockerControl,
    });
    assert.equal(interrupted.ok, false);
    assert.equal(interrupted.error_code, "workspace_runtime_interrupted");
    assert.equal(interrupted.stdout, "COMMAND_STARTED\n");
    assert.deepEqual(calls.map((args) => args[0]), ["create", "start", "inspect", "logs", "rm"]);
    const ledger = getConversationCodingTransaction(session.session_id)?.operation_ledger;
    assert.equal(ledger?.at(-1)?.status, "failed");
    assert.equal(ledger?.at(-1)?.result.error_code, "workspace_runtime_interrupted");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Conversation command collects detached Docker output and removes the completed container", async () => {
  const { root, session } = fixture();
  try {
    const calls: string[][] = [];
    const executeDockerControl = async (_executable: string, args: string[]) => {
      calls.push(args);
      if (args[0] === "create") return { stdout: "container-id\n", stderr: "" };
      if (args[0] === "start") return { stdout: "", stderr: "" };
      if (args[0] === "inspect") {
        return { stdout: JSON.stringify({ Running: false, ExitCode: 0, OOMKilled: false, Error: "" }), stderr: "" };
      }
      if (args[0] === "logs") return { stdout: "PASS\n", stderr: "warning\n" };
      if (args[0] === "rm") return { stdout: "container-id\n", stderr: "" };
      throw new Error(`Unexpected Docker control command: ${args.join(" ")}`);
    };
    const completed = await runConversationWorkspaceCommand({
      session,
      idempotencyKey: "detached-command-success",
      command: "node",
      args: ["--version"],
      execDockerControl: executeDockerControl,
    });
    assert.equal(completed.ok, true);
    assert.equal(completed.stdout, "PASS\n");
    assert.equal(completed.stderr, "warning\n");
    assert.deepEqual(calls.map((args) => args[0]), ["create", "start", "inspect", "logs", "rm"]);
    assert.equal(getConversationCodingTransaction(session.session_id)?.operation_ledger.at(-1)?.status, "succeeded");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Conversation coding reuses one persistent transaction with SQLite storage", async () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-conversation-code-sqlite-"));
  const previousBackend = getJsonStorageBackend();
  const previousSqlitePath = process.env.MY_MATE_SQLITE_PATH;
  process.env.MY_MATE_SQLITE_PATH = path.join(root, "control-plane.sqlite3");
  const sqliteBackend = createJsonStorageBackend("sqlite");
  setJsonStorageBackend(sqliteBackend);
  try {
    const session = createSession({ initial_message: "Persist this coding transaction", created_by: "test" });
    registerWorkspaceBinding({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      desktopInstanceId: "desktop-sqlite-code-test",
      capabilityId: "capability-sqlite-code-test",
      rootPath: root,
      access: "sandbox-write",
      scope: "session",
    });
    const written = applyConversationWorkspaceOperations({
      session,
      idempotencyKey: "sqlite-write",
      operations: [{ kind: "write", path: "generated.txt", content: "persisted\n" }],
    });
    let mountedWorkspace = "";
    const commanded = await runConversationWorkspaceCommand({
      session,
      idempotencyKey: "sqlite-command",
      command: "node",
      args: ["--version"],
      execDocker: async (_executable, args) => {
        const mount = args[args.indexOf("--mount") + 1] || "";
        mountedWorkspace = mount.match(/source=([^,]+),target=\/workspace/u)?.[1] || "";
        return { stdout: "v22\n", stderr: "" };
      },
    });
    assert.equal(commanded.transaction_id, written.transaction_id);
    assert.equal(fs.readFileSync(path.join(mountedWorkspace, "generated.txt"), "utf8"), "persisted\n");
    assert.equal(getConversationCodingTransaction(session.session_id)?.operation_ledger.length, 2);
    const changeSet = finalizeConversationCodingTransaction(session);
    assert.equal(changeSet?.status, "pending");
    assert.equal(changeSet?.changes.length, 1);
    assert.equal(changeSet?.changes[0]?.relative_path, "generated.txt");
    assert.equal(getRuntimeWorkspaceChangeSet(changeSet!.change_set_id)?.change_set_id, changeSet!.change_set_id);
    assert.equal(getConversationCodingTransaction(session.session_id)?.status, "awaiting_review");
  } finally {
    sqliteBackend.dispose?.();
    setJsonStorageBackend(previousBackend);
    if (previousSqlitePath === undefined) delete process.env.MY_MATE_SQLITE_PATH;
    else process.env.MY_MATE_SQLITE_PATH = previousSqlitePath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Conversation coding authorization follows Review First and network escalation policy", async () => {
  const { root, session } = fixture();
  try {
    session.metadata = { ...session.metadata, autonomy_mode: "review_first" };
    const reviewFirst = await executeConversationTool({
      session,
      call: {
        id: "review-first-write",
        name: "workspace_apply_operations",
        arguments: {
          idempotency_key: "review-first-write",
          operations: [{ kind: "write", path: "review-first.txt", content: "pending\n" }],
        },
      },
    });
    assert.equal(reviewFirst.is_error, true);
    assert.equal(reviewFirst.content.code, "desktop_approval_unavailable");
    assert.equal(getConversationCodingTransaction(session.session_id), null);

    session.metadata = { ...session.metadata, autonomy_mode: "assisted" };
    const publicNetwork = await executeConversationTool({
      session,
      call: {
        id: "public-network-command",
        name: "workspace_run_command",
        arguments: {
          idempotency_key: "public-network-command",
          command: "npm",
          args: ["install"],
          network: "public",
        },
      },
    });
    assert.equal(publicNetwork.is_error, true);
    assert.equal(publicNetwork.content.code, "desktop_approval_unavailable");
    assert.equal(getConversationCodingTransaction(session.session_id), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a real resumed tool loop owns an abandoned pending approval but still waits for fresh attestation", async () => {
  const { root, session } = fixture();
  try {
    const args = { idempotency_key: "recover-pending-command", command: "npm", args: ["install"], network: "public" };
    const action = createConversationAction({ workspaceId: session.workspace_id || "default", sessionId: session.session_id,
      toolCallId: "before-restart", toolName: "workspace_run_command", arguments: args, idempotencyKey: args.idempotency_key,
      riskLevel: "T2", executor: "runtime-worker" });
    completeConversationAction({ action, result: { ok: true } });
    markConversationActionPendingApproval(action, { type: "capability.approve", capability_id: action.tool_name,
      executor: "worker", risk_level: "T2", arguments: args });
    let attested = false;
    let executions = 0;
    const result = await executeConversationTool({
      session, call: { id: "after-restart", name: action.tool_name, arguments: args },
      onDesktopCapability: async request => {
        assert.equal(request.action_id, action.action_id);
        assert.equal(executions, 0);
        assert.equal(getConversationAction(session.session_id, action.action_id)?.status, "pending_approval");
        markConversationActionApproved(getConversationAction(session.session_id, action.action_id)!);
        attested = true;
      },
      runWorkspaceCommand: async () => {
        assert.equal(attested, true);
        executions += 1;
        return { ok: true, exit_code: 0, stdout: "Installed", stderr: "" };
      },
    });
    assert.equal(result.is_error, false, JSON.stringify(result.content));
    assert.equal(result.action_id, action.action_id);
    assert.equal(executions, 1);
    assert.equal(listConversationActions(session.session_id).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Conversation coding upgrades a read binding through Desktop and resumes the original write", async () => {
  const { root, session } = fixture();
  try {
    registerWorkspaceBinding({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      desktopInstanceId: "desktop-code-test",
      capabilityId: "capability-read-upgrade-test",
      rootPath: root,
      access: "snapshot-read",
      scope: "session",
    });
    session.metadata = { ...session.metadata, autonomy_mode: "assisted" };
    const progress: string[] = [];
    let authorizationRequests = 0;
    const result = await executeConversationTool({
      session,
      call: {
        id: "authorize-and-write",
        name: "workspace_apply_operations",
        arguments: {
          idempotency_key: "authorize-and-write",
          operations: [{ kind: "write", path: "authorized.txt", content: "sandboxed\n" }],
        },
      },
      onProgress: (event) => { progress.push(event.status); },
      onDesktopCapability: async (request) => {
        assert.equal(request.type, "workspace.authorize");
        assert.equal(request.workspace_access, "sandbox-write");
        authorizationRequests += 1;
        registerWorkspaceBinding({
          workspaceId: session.workspace_id || "default",
          sessionId: session.session_id,
          desktopInstanceId: "desktop-code-test",
          capabilityId: "capability-read-upgrade-test",
          rootPath: root,
          access: "sandbox-write",
          scope: "session",
        });
      },
    });
    assert.equal(result.is_error, false, JSON.stringify(result.content));
    assert.equal(authorizationRequests, 1);
    assert.ok(progress.includes("pending_approval"));
    assert.equal(fs.existsSync(path.join(root, "authorized.txt")), false);
    const transaction = getConversationCodingTransaction(session.session_id);
    assert.ok(transaction);
    assert.equal(fs.readFileSync(path.join(transaction!.sandbox_root, "authorized.txt"), "utf8"), "sandboxed\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Conversation coding requests Desktop authorization when the Session has no Workspace binding", async () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-conversation-code-unbound-"));
  const session = createSession({ initial_message: "Create a file in the current Workspace", created_by: "test" });
  session.metadata = { ...session.metadata, autonomy_mode: "assisted" };
  try {
    let authorizationRequests = 0;
    const result = await executeConversationTool({
      session,
      call: {
        id: "authorize-unbound-write",
        name: "workspace_apply_operations",
        arguments: {
          idempotency_key: "authorize-unbound-write",
          operations: [{ kind: "write", path: "unbound.txt", content: "authorized\n" }],
        },
      },
      onDesktopCapability: async (request) => {
        assert.equal(request.type, "workspace.authorize");
        assert.equal(request.workspace_access, "sandbox-write");
        authorizationRequests += 1;
        registerWorkspaceBinding({
          workspaceId: session.workspace_id || "default",
          sessionId: session.session_id,
          desktopInstanceId: "desktop-code-unbound-test",
          capabilityId: "capability-code-unbound-test",
          rootPath: root,
          access: "sandbox-write",
          scope: "session",
        });
      },
    });
    assert.equal(result.is_error, false, JSON.stringify(result.content));
    assert.equal(authorizationRequests, 1);
    const transaction = getConversationCodingTransaction(session.session_id);
    assert.ok(transaction);
    assert.equal(fs.readFileSync(path.join(transaction!.sandbox_root, "unbound.txt"), "utf8"), "authorized\n");
    assert.equal(fs.existsSync(path.join(root, "unbound.txt")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Conversation coding transaction handles a 100-file change set", () => {
  const { root, session } = fixture();
  try {
    applyConversationWorkspaceOperations({
      session,
      idempotencyKey: "stress-100-files",
      operations: Array.from({ length: 100 }, (_, index) => ({
        kind: "write" as const,
        path: `generated/file-${String(index).padStart(3, "0")}.ts`,
        content: `export const item${index} = ${index};\n`,
      })),
    });
    const changeSet = finalizeConversationCodingTransaction(session);
    assert.equal(changeSet?.changes.length, 100);
    assert.equal(fs.existsSync(path.join(root, "generated")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Conversation Change Set requires Desktop authorization and completes the Task without a synthetic Run", async () => {
  const { root, session } = fixture();
  applyConversationWorkspaceOperations({
    session,
    idempotencyKey: "desktop-review",
    operations: [{ kind: "write", path: "reviewed.txt", content: "approved\n" }],
  });
  const changeSet = finalizeConversationCodingTransaction(session)!;
  session.status = "draft";
  saveSession(session);
  const sourceMessage = createSessionMessage({
    session_id: session.session_id,
    role: "user",
    kind: "text",
    content: { text: "Apply the reviewed workspace changes." },
  });
  const pendingCheckpoint = beginTaskCheckpoint({ session, sourceUserMessageId: sourceMessage.message_id });
  transitionTaskCheckpoint(pendingCheckpoint, {
    status: "waiting_human",
    reason: "waiting_approval",
    detail: "Review and apply or reject the Workspace Change Set.",
    nextAction: "Review and apply or reject the Workspace Change Set.",
  });
  const server = await startTestServer({ desktopBridgeToken: "desktop-code-secret" });
  try {
    const publicApply = await postJson(
      `${server.baseUrl}/api/runtime/workspace-change-sets/${changeSet.change_set_id}/apply`,
      {},
    );
    assert.equal(publicApply.status, 409);
    assert.equal(publicApply.body.code, "desktop_apply_required");
    assert.equal(fs.existsSync(path.join(root, "reviewed.txt")), false);

    const desktopApply = await postJson(
      `${server.baseUrl}/api/internal/desktop/workspace-change-sets/${changeSet.change_set_id}/apply`,
      {
        desktop_instance_id: "desktop-code-test",
        capability_id: "capability-code-test",
      },
      { authorization: "Bearer desktop-code-secret" },
    );
    assert.equal(desktopApply.status, 200);
    assert.equal(desktopApply.body.status, "applied");
    assert.equal(fs.readFileSync(path.join(root, "reviewed.txt"), "utf8"), "approved\n");
    const completedSession = getSession(session.session_id);
    assert.equal(completedSession?.status, "completed", "Applying reviewed files must complete the Task.");
    assert.equal((completedSession?.metadata.workspace_state as Record<string, unknown>)?.stage, "deliver");
    assert.equal((completedSession?.metadata.mission_route_state as Record<string, unknown>)?.selected_template_id, null);
    assert.equal(completedSession?.metadata.execution_shape_recommended, "direct");
    assert.equal(completedSession?.metadata.latest_workspace_change_set_status, "applied");
    const completedCheckpoint = getLatestTaskCheckpoint(session.session_id);
    assert.equal(completedCheckpoint?.status, "completed", "Apply must settle the stale human-review checkpoint.");
    assert.equal(completedCheckpoint?.reason, "turn_completed");
    assert.equal(completedCheckpoint?.next_action, null);

    const detailResponse = await fetch(`${server.baseUrl}/api/sessions/${session.session_id}`);
    const detail = await detailResponse.json() as Record<string, any>;
    assert.equal(detail.session.status, "completed");
    assert.equal(detail.workspace_state.stage, "deliver");
    assert.equal(detail.mission_spec.route.selectedTemplateId, null);
    assert.equal(detail.workspace_change_set.status, "applied");
    assert.equal(detail.task_checkpoint.status, "completed");
    assert.equal(detail.task_checkpoint.next_action, null);
    assert.deepEqual(detail.workspace_change_set.changes.map((change: Record<string, unknown>) => change.relative_path), ["reviewed.txt"]);
    assert.ok(detail.mission_snapshot.stages.some((stage: Record<string, unknown>) =>
      stage.key === "plan" && stage.title === "Direct conversation execution" && stage.status === "done"));
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Session detail retains applied Change Set history for the Workboard", async () => {
  const { root, session } = fixture();
  const server = await startTestServer({ desktopBridgeToken: "desktop-history-secret" });
  try {
    applyConversationWorkspaceOperations({
      session,
      idempotencyKey: "history-first",
      operations: [
        { kind: "write", path: "index.html", content: "<main>first</main>\n" },
        { kind: "write", path: "src/game.js", content: "export const game = 1;\n" },
      ],
    });
    const first = finalizeConversationCodingTransaction(session)!;
    const firstApplied = await postJson(
      `${server.baseUrl}/api/internal/desktop/workspace-change-sets/${first.change_set_id}/apply`,
      { desktop_instance_id: "desktop-code-test", capability_id: "capability-code-test" },
      { authorization: "Bearer desktop-history-secret" },
    );
    assert.equal(firstApplied.status, 200);

    const followUpSession = getSession(session.session_id)!;
    applyConversationWorkspaceOperations({
      session: followUpSession,
      idempotencyKey: "history-second",
      operations: [{
        kind: "replace",
        path: "src/game.js",
        old_text: "game = 1",
        new_text: "game = 2",
      }],
    });
    const second = finalizeConversationCodingTransaction(followUpSession)!;
    const secondApplied = await postJson(
      `${server.baseUrl}/api/internal/desktop/workspace-change-sets/${second.change_set_id}/apply`,
      { desktop_instance_id: "desktop-code-test", capability_id: "capability-code-test" },
      { authorization: "Bearer desktop-history-secret" },
    );
    assert.equal(secondApplied.status, 200);

    const response = await fetch(`${server.baseUrl}/api/sessions/${session.session_id}`);
    const detail = await response.json() as Record<string, any>;
    assert.equal(detail.workspace_change_set.change_set_id, second.change_set_id);
    assert.equal(detail.workspace_change_sets.length, 2);
    assert.equal(detail.workspace_files.length, 2);
    assert.deepEqual(
      detail.workspace_files.map((file: Record<string, unknown>) => file.relative_path),
      ["index.html", "src/game.js"],
    );
    assert.deepEqual(
      detail.workspace_change_sets.flatMap((changeSet: Record<string, any>) =>
        changeSet.changes.map((change: Record<string, unknown>) => change.relative_path),
      ).sort(),
      ["index.html", "src/game.js", "src/game.js"],
    );

    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "first" } });
    createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "second" } });

    const summaryResponse = await fetch(`${server.baseUrl}/api/sessions/${session.session_id}?include=summary`);
    const summary = await summaryResponse.json() as Record<string, any>;
    assert.equal(summaryResponse.status, 200);
    assert.deepEqual(summary.messages, []);
    assert.equal(summary.conversation_summary.endpoint, `/api/sessions/${session.session_id}/messages`);
    const messagesResponse = await fetch(`${server.baseUrl}/api/sessions/${session.session_id}/messages?limit=1`);
    const messages = await messagesResponse.json() as Record<string, any>;
    assert.equal(messagesResponse.status, 200);
    assert.equal(messages.items.length, 1);
    assert.equal(messages.truncated, true);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Session workspace action projection redacts credentials while preserving command evidence", async () => {
  const { root, session } = fixture();
  const action = createConversationAction({
    workspaceId: session.workspace_id || "default",
    sessionId: session.session_id,
    toolCallId: "redaction-action",
    toolName: "workspace_run_command",
    arguments: {
      command: "npm",
      args: ["test"],
      authorization: "Bearer private-value",
      nested: { access_token: "private-token" },
    },
    riskLevel: "T1",
    executor: "runtime-worker",
  });
  completeConversationAction({
    action,
    result: { ok: true, stdout: "tests passed", api_key: "private-key" },
  });
  const server = await startTestServer();
  try {
    const response = await fetch(`${server.baseUrl}/api/sessions/${session.session_id}`);
    assert.equal(response.status, 200);
    const workspace = await response.json() as Record<string, any>;
    const projected = workspace.conversation_actions.find(
      (candidate: Record<string, unknown>) => candidate.action_id === action.action_id,
    );
    assert.ok(projected);
    assert.equal(projected.arguments.command, "npm");
    assert.equal(projected.arguments.authorization, "[redacted]");
    assert.equal(projected.arguments.nested.access_token, "[redacted]");
    assert.equal(projected.result.stdout, "tests passed");
    assert.equal(projected.result.api_key, "[redacted]");
    assert.doesNotMatch(JSON.stringify(workspace.conversation_actions), /private-(?:value|token|key)/u);
    const pageResponse = await fetch(`${server.baseUrl}/api/sessions/${session.session_id}/conversation-actions?limit=1`);
    const page = await pageResponse.json() as Record<string, any>;
    assert.equal(pageResponse.status, 200);
    assert.equal(page.items[0].action_id, action.action_id);
    assert.doesNotMatch(JSON.stringify(page.items), /private-(?:value|token|key)/u);
    assert.equal(page.has_more, false);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("HTTP Conversation tool loop finalizes sandbox edits into one visual Change Set", async () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-conversation-http-code-"));
  fs.writeFileSync(path.join(root, "README.md"), "before\n", "utf8");
  let toolRound = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (body.stream !== true) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "No standalone file operation is required." }],
        usage: { input_tokens: 10, output_tokens: 6 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    toolRound += 1;
    if (toolRound === 1) {
      return new Response([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":20}}}\n\n',
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "coding_write_1",
            name: "workspace_apply_operations",
            input: {
            idempotency_key: "http-repository-edit",
            operations: [{ kind: "replace", path: "README.md", old_text: "before", new_text: "after" }],
            },
          },
        })}\n\n`,
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":10}}\n\n',
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":30}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"The repository update is complete and ready for review."}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\n',
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    const connection = await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "coding-http-provider",
      name: "Coding HTTP Provider",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://coding.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      max_input_tokens: 32768,
      max_output_tokens: 4096,
      max_tool_rounds: 8,
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "coding-secret",
      status: "active",
      metadata: {},
    });
    assert.equal(connection.status, 201);
    const verified = await postJson(`${server.baseUrl}/api/registry/provider-connections/coding-http-provider/test`, {});
    assert.equal(verified.body.verification.status, "verified");
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Repository implementation task",
      provider_connection_id: "coding-http-provider",
      model: "glm-5.2",
      defer_conversation_reply: true,
    });
    const sessionId = String(created.body.session.session_id);
    registerWorkspaceBinding({
      workspaceId: "default",
      sessionId,
      desktopInstanceId: "desktop-http-code",
      capabilityId: "capability-http-code",
      rootPath: root,
      access: "sandbox-write",
      scope: "session",
    });
    const response = await postJson(`${server.baseUrl}/api/sessions/${sessionId}/messages`, {
      content: "Implement the requested repository behavior now.",
      provider_connection_id: "coding-http-provider",
      model: "glm-5.2",
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.equal(fs.readFileSync(path.join(root, "README.md"), "utf8"), "before\n");
    const session = getSession(sessionId)!;
    assert.equal(session.status, "waiting_human");
    assert.equal(typeof session.metadata.latest_workspace_change_set_id, "string");
    assert.equal(getConversationCodingTransaction(sessionId)?.status, "awaiting_review");
    const workspaceResponse = await fetch(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(workspaceResponse.status, 200);
    const workspace = await workspaceResponse.json() as Record<string, any>;
    assert.equal(workspace.latest_run, null);
    assert.equal(workspace.workspace_change_set.change_set_id, session.metadata.latest_workspace_change_set_id);
    assert.equal(workspace.workspace_change_set.status, "pending");
    assert.equal(workspace.workspace_change_set.can_apply, true);
    assert.equal(workspace.workspace_change_set.acceptance_state, "ready");
    assert.equal(workspace.workspace_change_set.acceptance_reason, null);
    const receiptMessage = workspace.messages.find((message: Record<string, any>) =>
      message.role === "orchestrator" &&
      message.kind === "text" &&
      message.content?.workspace_change_set_id === workspace.workspace_change_set.change_set_id
    );
    assert.ok(receiptMessage, "the assistant reply should own the Change Set shown as its turn receipt");
    assert.deepEqual(receiptMessage.content.workspace_change_summary.changes, [{
      relative_path: "README.md",
      kind: "modified",
      added_lines: 1,
      deleted_lines: 1,
    }]);
    assert.deepEqual(
      workspace.workspace_change_set.changes.map((change: Record<string, unknown>) => [change.relative_path, change.kind]),
      [["README.md", "modified"]],
    );
    const actionIds = Array.isArray(receiptMessage.content.action_ids)
      ? receiptMessage.content.action_ids.filter((value: unknown): value is string => typeof value === "string")
      : [];
    assert.equal(actionIds.length, 1, "the assistant turn should retain the executed action id");
    assert.ok(Array.isArray(workspace.conversation_actions), "workspace detail should expose persisted conversation actions");
    const action = workspace.conversation_actions.find((candidate: Record<string, unknown>) => candidate.action_id === actionIds[0]);
    assert.ok(action, "the action id on the assistant turn should resolve to a persisted action");
    assert.equal(action.tool_name, "workspace_apply_operations");
    assert.equal(action.status, "succeeded");
    assert.equal(typeof action.started_at, "string");
    assert.equal(typeof action.updated_at, "string");
    assert.equal(action.arguments?.operations?.[0]?.path, "README.md");
    assert.equal(workspace.ui_plan.phase, "decision");
    assert.equal(workspace.ui_plan.primary_action, "open-task-inbox");
    assert.equal(
      workspace.ui_plan.blocks.find((block: Record<string, any>) => block.component === "result_gallery")?.data?.count,
      1,
    );
    assert.match(JSON.stringify(response.body), /Made the changes in the isolated Workspace|已在隔离工作区完成改动/u);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("one-shot multi-file game request uses Workspace tools and Desktop authorization instead of file clarification", async () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-conversation-game-"));
  let toolRound = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (!Array.isArray(body.tools)) {
      return new Response(JSON.stringify({
        model: "glm-5.2",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "No standalone file operation is required." }],
        usage: { input_tokens: 10, output_tokens: 6 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    toolRound += 1;
    if (toolRound === 1) {
      const input = {
        idempotency_key: "one-shot-game-files",
        operations: [
          { kind: "write", path: "index.html", content: "<!doctype html><canvas id=\"game\"></canvas><script type=\"module\" src=\"game.js\"></script>\n" },
          { kind: "write", path: "styles.css", content: "canvas { display: block; }\n" },
          { kind: "write", path: "game.js", content: "const canvas = document.querySelector('#game');\ncanvas.width = 800;\n" },
          { kind: "write", path: "README.md", content: "# Chrono Salvager\n\nOpen index.html to play.\n" },
        ],
      };
      return new Response([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":120}}}\n\n',
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "game_workspace_write_1", name: "workspace_apply_operations", input } })}\n\n`,
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":80}}\n\n',
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response([
      'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.2","usage":{"input_tokens":180}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Chrono Salvager is implemented and verified in the Workspace Change Set."}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":40}}\n\n',
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "one-shot-game-provider",
      name: "One-shot Game Provider",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://game.example",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      max_input_tokens: 524288,
      max_output_tokens: 65536,
      max_tool_rounds: 8,
      credential_source: "managed",
      credential_env: "GLM_API_KEY",
      api_key: "game-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/one-shot-game-provider/test`, {});
    const prompt = "请在当前 Workspace 从零开发一个完整游戏，合理拆分 index.html、styles.css、多个 JavaScript 模块和 README.md，完成前列出实际创建/修改的文件。";
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: prompt,
      provider_connection_id: "one-shot-game-provider",
      model: "glm-5.2",
      defer_conversation_reply: true,
      autonomy_mode: "assisted",
    });
    const sessionId = String(created.body.session.session_id);
    registerWorkspaceBinding({
      workspaceId: "default",
      sessionId,
      desktopInstanceId: "desktop-one-shot-game",
      capabilityId: "capability-one-shot-game",
      rootPath: root,
      access: "snapshot-read",
      scope: "session",
    });
    let authorizationRequests = 0;
    const result = await server.app.locals.streamConversationTurn({
      sessionId,
      resumeLatestUser: true,
      providerConnectionId: "one-shot-game-provider",
      model: "glm-5.2",
      onDelta: () => {},
      onDesktopCapability: async (request: Record<string, unknown>) => {
        assert.equal(request.type, "workspace.authorize");
        authorizationRequests += 1;
        registerWorkspaceBinding({
          workspaceId: "default",
          sessionId,
          desktopInstanceId: "desktop-one-shot-game",
          capabilityId: "capability-one-shot-game",
          rootPath: root,
          access: "sandbox-write",
          scope: "session",
        });
      },
    });
    assert.equal(authorizationRequests, 1);
    assert.equal(fs.existsSync(path.join(root, "index.html")), false);
    assert.doesNotMatch(String(result.assistantMessage.content.text), /Select an explicit source file|\u9009\u62e9.*\u6587\u4ef6/iu);
    assert.match(String(result.assistantMessage.content.text), /Chrono Salvager/u);
    const transaction = getConversationCodingTransaction(sessionId);
    assert.equal(transaction?.status, "awaiting_review");
    assert.equal((conversationWorkspaceStatus(getSession(sessionId)!).changes as unknown[]).length, 4);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a Workspace write authorization retry in one Conversation Turn still finalizes its Change Set", async () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-conversation-authorization-retry-"));
  let providerRound = 0;
  let sessionId = "";
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "workspace-authorization-retry-model",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (!Array.isArray(body.tools)) {
      return new Response(JSON.stringify({
        model: "workspace-authorization-retry-model",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "No standalone artifact workflow is required." }],
        usage: { input_tokens: 8, output_tokens: 4 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    providerRound += 1;
    if (providerRound <= 2) {
      const input = {
        idempotency_key: "workspace-authorization-retry-v1",
        operations: [{ kind: "write", path: "authorized-result.txt", content: "AUTHORIZATION_RETRY_SUCCEEDED\\n" }],
      };
      return new Response(JSON.stringify({
        model: "workspace-authorization-retry-model",
        stop_reason: "tool_use",
        content: [{
          type: "tool_use",
          id: `workspace-authorization-retry-${providerRound}`,
          name: "workspace_apply_operations",
          input,
        }],
        usage: { input_tokens: 20 + providerRound, output_tokens: 8 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      model: "workspace-authorization-retry-model",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "The Workspace result is ready for review." }],
      usage: { input_tokens: 28, output_tokens: 8 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "workspace-authorization-retry-provider",
      name: "Workspace Authorization Retry Provider",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://workspace-authorization-retry.example",
      models: ["workspace-authorization-retry-model"],
      default_model: "workspace-authorization-retry-model",
      max_tool_rounds: 4,
      credential_source: "managed",
      api_key: "workspace-authorization-retry-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/workspace-authorization-retry-provider/test`, {});
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Write authorized-result.txt in the Workspace and make it ready for review.",
      provider_connection_id: "workspace-authorization-retry-provider",
      model: "workspace-authorization-retry-model",
      defer_conversation_reply: true,
      autonomy_mode: "assisted",
    });
    sessionId = String(created.body.session.session_id);
    registerWorkspaceBinding({
      workspaceId: "default",
      sessionId,
      desktopInstanceId: "desktop-authorization-retry",
      capabilityId: "capability-authorization-retry",
      rootPath: root,
      access: "snapshot-read",
      scope: "session",
    });
    let authorizationRequests = 0;
    let toolExecutions = 0;
    const turnInput: Parameters<typeof generateProviderConversationReply>[0] = {
      session: getSession(sessionId)!,
      messages: [],
      fetchImpl: providerFetch,
      onDesktopCapability: async (request) => {
        assert.equal(request.type, "workspace.authorize");
        authorizationRequests += 1;
      },
      toolExecutor: async (input) => {
        toolExecutions += 1;
        if (toolExecutions === 2) {
          registerWorkspaceBinding({
            workspaceId: "default",
            sessionId,
            desktopInstanceId: "desktop-authorization-retry",
            capabilityId: "capability-authorization-retry",
            rootPath: root,
            access: "sandbox-write",
            scope: "session",
          });
          assert.equal(getActiveSessionWorkspaceBinding(sessionId)?.access, "sandbox-write");
          const action = createConversationAction({
            workspaceId: "default",
            sessionId,
            toolCallId: input.call.id,
            toolName: input.call.name,
            arguments: input.call.arguments,
            riskLevel: "T2",
          });
          const writeResult = applyConversationWorkspaceOperations({
            session: getSession(sessionId)!,
            idempotencyKey: String(input.call.arguments.idempotency_key),
            operations: input.call.arguments.operations as Array<{ kind: "write"; path: string; content: string }>,
          });
          completeConversationAction({ action, result: writeResult });
          return {
            tool_call_id: input.call.id,
            tool_name: input.call.name,
            action_id: action.action_id,
            is_error: false,
            content: writeResult,
          };
        }
        return executeConversationTool(input);
      },
    };
    const blocked = await generateProviderConversationReply(turnInput);
    assert.equal(blocked.evidence.completion_contract?.status, "blocked", "an approval response without a persisted write grant must pause");
    assert.equal(providerRound, 1, "the model cannot retry an unauthorized write automatically");
    registerWorkspaceBinding({ workspaceId: "default", sessionId, desktopInstanceId: "desktop-authorization-retry",
      capabilityId: "capability-authorization-retry", rootPath: root, access: "sandbox-write", scope: "session" });
    const result = await generateProviderConversationReply({ ...turnInput, session: getSession(sessionId)! });
    assert.equal(providerRound, 3, JSON.stringify({
      evidence: result.evidence,
      session: getSession(sessionId),
    }));
    assert.equal(authorizationRequests, 1);
    assert.equal(toolExecutions, 2);
    assert.deepEqual(
      listConversationActions(sessionId)
        .filter((action) => action.tool_name === "workspace_apply_operations")
        .map((action) => [action.status, action.error_code]),
      [["failed", "workspace_write_not_authorized"], ["succeeded", null]],
    );
    assert.equal(result.evidence.completion_contract.status, "satisfied");
    assert.match(result.text, /ready for review/u);
    assert.equal(fs.existsSync(path.join(root, "authorized-result.txt")), false);
    const changeSet = finalizeConversationCodingTransaction(getSession(sessionId)!);
    assert.ok(changeSet, "a satisfied completion contract must generate the pending Change Set");
    assert.equal(getConversationCodingTransaction(sessionId)?.status, "awaiting_review");
    assert.deepEqual(
      (conversationWorkspaceStatus(getSession(sessionId)!).changes as Array<{ path: string }>).map((change) => change.path),
      ["authorized-result.txt"],
    );
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("explicit Workspace file write and readback is not routed to downloadable artifact generation", async () => {
  resetTestRoot();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-conversation-workspace-file-"));
  let toolRound = 0;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (Number(body.max_tokens) === 1) {
      return new Response(JSON.stringify({
        model: "workspace-file-model",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (!Array.isArray(body.tools)) {
      throw new Error("Workspace intent must not enter standalone artifact classification.");
    }
    toolRound += 1;
    if (toolRound === 1) {
      return new Response([
        `data: ${JSON.stringify({ type: "message_start", message: { model: "workspace-file-model", usage: { input_tokens: 20 } } })}\n\n`,
        `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "workspace-file-write", name: "workspace_apply_operations", input: { idempotency_key: "workspace-file-write-v1", operations: [{ kind: "write", path: "recovery.txt", content: "RECOVERY_SUCCEEDED" }] } } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 8 } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (toolRound === 2) {
      return new Response([
        `data: ${JSON.stringify({ type: "message_start", message: { model: "workspace-file-model", usage: { input_tokens: 24 } } })}\n\n`,
        `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "workspace-file-read", name: "workspace_read_text", input: { path: "recovery.txt" } } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 6 } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response([
      `data: ${JSON.stringify({ type: "message_start", message: { model: "workspace-file-model", usage: { input_tokens: 28 } } })}\n\n`,
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "Workspace file write and readback verified." } })}\n\n`,
      `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } })}\n\n`,
      `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({
    doctor: { fetchImpl: providerFetch },
    conversation: { fetchImpl: providerFetch },
  });
  try {
    await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "workspace-file-provider",
      name: "Workspace File Provider",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://workspace-file.example",
      models: ["workspace-file-model"],
      default_model: "workspace-file-model",
      credential_source: "managed",
      api_key: "workspace-file-secret",
      status: "active",
      metadata: {},
    });
    await postJson(`${server.baseUrl}/api/registry/provider-connections/workspace-file-provider/test`, {});
    const prompt = "Use Workspace operations to write recovery.txt with exact content RECOVERY_SUCCEEDED, then read the file back.";
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: prompt,
      provider_connection_id: "workspace-file-provider",
      model: "workspace-file-model",
      defer_conversation_reply: true,
      autonomy_mode: "assisted",
    });
    const sessionId = String(created.body.session.session_id);
    registerWorkspaceBinding({
      workspaceId: "default",
      sessionId,
      desktopInstanceId: "desktop-workspace-file",
      capabilityId: "capability-workspace-file",
      rootPath: root,
      access: "sandbox-write",
      scope: "session",
    });
    const result = await server.app.locals.streamConversationTurn({
      sessionId,
      resumeLatestUser: true,
      providerConnectionId: "workspace-file-provider",
      model: "workspace-file-model",
      onDelta: () => {},
    });
    assert.equal(toolRound, 3);
    assert.match(String(result.assistantMessage.content.text), /readback verified/u);
    assert.equal(getConversationCodingTransaction(sessionId)?.status, "awaiting_review");
    assert.deepEqual(
      (conversationWorkspaceStatus(getSession(sessionId)!).changes as Array<{ path: string }>).map((change) => change.path),
      ["recovery.txt"],
    );
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Workspace search and glob reject paths that escape the Workspace", async () => {
  const { root, session } = fixture();
  try {
    await assert.rejects(searchConversationWorkspace({ session, path: "../..", query: "value" }), (error: unknown) => error instanceof ConversationCodingError);
    await assert.rejects(globConversationWorkspace({ session, path: "../..", patterns: ["**/*"] }), (error: unknown) => error instanceof ConversationCodingError);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
