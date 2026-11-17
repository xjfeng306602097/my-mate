import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { compactToolResultContent } from "../src/conversation-provider.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { completeConversationAction, createConversationAction, listConversationActions } from "../src/conversation-action-store.js";
import { createSession } from "../src/session-store.js";
import { createJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { resetTestRoot } from "./helpers.js";
import { dependencyResultFieldDigest } from "../src/dependency-result-content.js";
import { boundedExecutionOutput } from "../src/execution-output.js";
import { readConversationToolResultPage, resolvedToolResultPageFailureActionIds, ConversationToolResultReadError } from "../src/conversation-tool-result-reader.js";

const MAX_PROVIDER_TOOL_CONTENT_BYTES = 20 * 1024;

test("a mistyped digest is resolved only by a verified same-source same-page read", () => {
  resetTestRoot();
  const session = createSession({ title: "Digest correction" });
  const source = persistedResult(session.session_id, { ok: true, content: "Verified source content." });
  const args = { action_id: source.action_id, digest: "sha256:mistyped", page: 1 };
  let failure!: ConversationToolResultReadError;
  assert.throws(() => readConversationToolResultPage({ session, actionId: args.action_id, digest: args.digest, page: 1 }), error => {
    assert.ok(error instanceof ConversationToolResultReadError);
    failure = error;
    assert.equal(error.details.digest, dependencyResultFieldDigest(source.result));
    return true;
  });
  const receipt = completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
    toolCallId: "mistyped", toolName: "tool_result_read", arguments: args, riskLevel: "T0" }),
    result: { ok: false, code: failure.code, ...failure.details }, errorCode: failure.code });
  assert.equal(resolvedToolResultPageFailureActionIds(listConversationActions(session.session_id)).size, 0);
  const correctedArgs = { ...args, digest: String(failure.details.digest) };
  const result = readConversationToolResultPage({ session, actionId: correctedArgs.action_id, digest: correctedArgs.digest, page: 1 });
  completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
    toolCallId: "corrected", toolName: "tool_result_read", arguments: correctedArgs, riskLevel: "T0" }), result });
  const actions = listConversationActions(session.session_id);
  assert.deepEqual([...resolvedToolResultPageFailureActionIds(actions)], [receipt.action_id]);
  assert.equal(resolvedToolResultPageFailureActionIds(actions.filter(action => action.action_id !== source.action_id)).size, 0);
  assert.equal(resolvedToolResultPageFailureActionIds(actions.map(action => action.action_id === receipt.action_id
    ? { ...action, arguments: { ...action.arguments, page: 2 } } : action)).size, 0);
});

test("stored process output is digest-verified, stream-specific and Session-authorized", () => {
  resetTestRoot();
  const session = createSession({ title: "Spilled output" });
  const foreign = createSession({ title: "Foreign" });
  const output = boundedExecutionOutput(session.session_id, { stdout: "full output 中🙂\n".repeat(2000), stderr: "small error" });
  assert.ok(output.stdout_ref);
  const action = persistedResult(session.session_id, { ok: true, ...output });
  const input = { session, actionId: action.action_id, digest: `sha256:${output.stdout_ref.sha256}`, stream: "stdout", page: 1 };
  const first = readConversationToolResultPage(input);
  let restored = "";
  for (let page = 1; page <= Number(first.page_count); page++) restored += readConversationToolResultPage({ ...input, page }).content;
  assert.equal(restored, "full output 中🙂\n".repeat(2000));
  assert.throws(() => readConversationToolResultPage({ ...input, session: foreign }), { code: "tool_result_not_authorized" });
  assert.throws(() => readConversationToolResultPage({ ...input, stream: "stderr" }), { code: "tool_result_not_authorized" });
  assert.throws(() => readConversationToolResultPage({ ...input, digest: `sha256:${"0".repeat(64)}` }), { code: "tool_result_digest_mismatch" });
});

function restartFixture(mode: "write" | "read", dataDir: string, payload?: string) {
  const child = spawnSync(process.execPath, ["--experimental-sqlite", "--import", "tsx", "test/fixtures/conversation-tool-result-restart-worker.ts", mode, ...(payload ? [payload] : [])], {
    cwd: path.resolve(import.meta.dirname, ".."), encoding: "utf8", timeout: 30_000,
    env: { ...process.env, MY_MATE_DATA_DIR: dataDir, MY_MATE_STORAGE_BACKEND: "file-json" },
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout) as Record<string, unknown>;
}

test("tool result pagination survives a real process restart and remains session-bound", () => {
  resetTestRoot();
  const dataDir = path.resolve(process.env.MY_MATE_DATA_DIR!);
  fs.mkdirSync(dataDir, { recursive: true });
  const locator = restartFixture("write", dataDir);
  const read = restartFixture("read", dataDir, JSON.stringify(locator));
  assert.equal(read.recovered, true);
  assert.equal(read.cross_session_denied, true);
});

test("large command results retain their completion receipt, both streams and a full-result locator", async () => {
  resetTestRoot();
  const session = createSession({ title: "Command receipt" });
  const result = { ok: false, exit_code: 1, duration_ms: 42, command: "sh", network: "disabled",
    error_code: "workspace_command_exit_nonzero", error: "Tests failed", idempotent_replay: false,
    stdout: "source output\n".repeat(4_000) + "PASS 20/20\n",
    stderr: "diagnostic\n".repeat(4_000) + "FAIL: missing export\n" };
  const action = persistedResult(session.session_id, result);
  const original = JSON.stringify(result);
  const projected = compactToolResultContent(result, "workspace_run_command", { actionId: action.action_id, sessionId: session.session_id });
  assert.equal(projected.exit_code, 1);
  assert.equal(projected.duration_ms, 42);
  assert.equal(projected.error_code, result.error_code);
  assert.equal(projected.stdout_truncated, true);
  assert.equal(projected.stderr_truncated, true);
  assert.match(String(projected.stdout), /PASS 20\/20/u);
  assert.match(String(projected.stderr), /FAIL: missing export/u);
  assert.equal((projected.result_locator as Record<string, unknown>).action_id, action.action_id);
  assert.ok(Buffer.byteLength(JSON.stringify(projected), "utf8") <= MAX_PROVIDER_TOOL_CONTENT_BYTES);
  assert.equal(JSON.stringify(result), original);
});

test("serialized escaping cannot bypass the hard cap or inject a result locator", () => {
  resetTestRoot();
  const result = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`${i}${"\u0000".repeat(128)}`, "value"]));
  result.result_locator = "x".repeat(100_000);
  const compacted = compactToolResultContent(result);
  assert.ok(Buffer.byteLength(JSON.stringify(compacted), "utf8") <= MAX_PROVIDER_TOOL_CONTENT_BYTES);
  assert.equal(compacted.result_locator, undefined);
});

test("a bounded Agent catalog projection still includes access to the original catalog", () => {
  resetTestRoot();
  const session = createSession({ title: "catalog paging" });
  const result = { agents: Array.from({ length: 4 }, (_, i) => ({ agent_id: `agent-${i}`, name: `Agent ${i}`, description: "long description ".repeat(400), role: "specialist" })) };
  const action = persistedResult(session.session_id, result);
  const compacted = compactToolResultContent(result, "agent_list", { actionId: action.action_id, sessionId: session.session_id });
  assert.equal((compacted.result_locator as Record<string, unknown>).action_id, action.action_id);
  assert.ok(Buffer.byteLength(JSON.stringify(compacted), "utf8") <= MAX_PROVIDER_TOOL_CONTENT_BYTES);
});

function persistedResult(sessionId: string, content: Record<string, unknown>) {
  return completeConversationAction({
    action: createConversationAction({
      workspaceId: "default",
      sessionId,
      toolCallId: "large-result",
      toolName: "workspace_search",
      arguments: { query: "fact" },
      riskLevel: "T0",
    }),
    result: content,
  });
}

test("parallel child returns are capped per reply, not per batch or child execution", () => {
  const longReply = `# Findings\n${"多语言😀".repeat(7000)}\nFULL_REPLY_TAIL`;
  const content = { ok: true, tasks: [
    { task_id: "one", final_reply: longReply, result_ref: { result_id: "full-one" } },
    { task_id: "two", final_reply: longReply, result_ref: { result_id: "full-two" } },
    { task_id: "short", final_reply: "Short natural reply" },
  ], context: { items: [{ text: "Read the clock", result: { utc: "2026-10-10T00:00:00Z" } }], complete: true } };
  const projected = compactToolResultContent(content, "subagent_list");
  const tasks = projected.tasks as Array<Record<string, unknown>>;
  for (const task of tasks.slice(0, 2)) {
    assert.ok(Buffer.byteLength(String(task.final_reply), "utf8") <= 50 * 1024);
    assert.equal(task.final_reply_truncated, true);
    assert.equal(task.final_reply_original_bytes, Buffer.byteLength(longReply, "utf8"));
    assert.doesNotMatch(String(task.final_reply), /\uFFFD/);
    assert.ok(task.result_ref);
  }
  assert.ok(Buffer.byteLength(JSON.stringify(projected), "utf8") > 50 * 1024);
  assert.equal(tasks[2]!.final_reply, "Short natural reply");
  assert.equal(tasks[2]!.final_reply_truncated, false);
  assert.deepEqual(projected.context, content.context);
  assert.equal(projected.context_truncated, undefined);
  assert.match(content.tasks[0]!.final_reply, /FULL_REPLY_TAIL/);
});

test("large public child context is bounded for the model while full context stays authorized and paged", async () => {
  resetTestRoot();
  const session = createSession({ title: "Public context pagination" });
  const content = { ok: true, tasks: [{ task_id: "one", final_reply: "Useful final reply" }],
    context: { items: [{ text: `HEAD\n${"原文😀".repeat(9000)}\nCONTEXT_TAIL` }], complete: true } };
  const action = persistedResult(session.session_id, content);
  const projection = compactToolResultContent(content, "subagent_list", { sessionId: session.session_id, actionId: action.action_id });
  assert.equal(projection.context_truncated, true);
  assert.ok(Buffer.byteLength(String(projection.context_excerpt), "utf8") <= 50 * 1024);
  const locator = projection.result_locator as Record<string, unknown>;
  assert.equal(locator.action_id, action.action_id);
  let recovered = "";
  for (let page = 1; page <= 100; page += 1) {
    const read = await executeConversationTool({ session, call: { id: `public-${page}`, name: "tool_result_read",
      arguments: { action_id: locator.action_id, digest: locator.digest, page, page_bytes: 4096 } } });
    assert.equal(read.is_error, false, JSON.stringify(read.content));
    recovered += String(read.content.content || "");
    if (page === read.content.page_count) break;
  }
  assert.deepEqual(JSON.parse(recovered), content);
  const foreign = createSession({ title: "Foreign reader" });
  const denied = await executeConversationTool({ session: foreign, call: { id: "foreign", name: "tool_result_read",
    arguments: { action_id: locator.action_id, digest: locator.digest, page: 1 } } });
  assert.equal(denied.content.code, "tool_result_not_authorized");
});

test("compacted tool output has a UTF-8 hard limit and a persisted Action locator", () => {
  resetTestRoot();
  const session = createSession({ title: "output budget" });
  const longKey = "键".repeat(30_000);
  const result = {
    ok: true,
    message: "多语言结果 ".repeat(80_000),
    [longKey]: { nested: Array.from({ length: 2_000 }, () => ({ text: "内容".repeat(100) })) },
  };
  const action = persistedResult(session.session_id, result);
  const compacted = compactToolResultContent(result, "workspace_search", { actionId: action.action_id, sessionId: session.session_id });
  const serialized = JSON.stringify(compacted);
  assert.ok(Buffer.byteLength(serialized, "utf8") <= MAX_PROVIDER_TOOL_CONTENT_BYTES);
  assert.equal(compacted.compacted, true);
  assert.equal((compacted.result_locator as Record<string, unknown>).action_id, action.action_id);
  assert.match(String((compacted.result_locator as Record<string, unknown>).digest), /^sha256:[0-9a-f]{64}$/);
  assert.ok(Buffer.byteLength(String(compacted.message), "utf8") <= 1_200);
});

test("tool_result_read pages the original Action result, rejects another Session, and never spills again", async () => {
  resetTestRoot();
  const session = createSession({ title: "result reader" });
  const source = {
    ok: true,
    results: Array.from({ length: 300 }, (_, index) => ({
      id: index,
      fact: index === 150 ? "CRITICAL_MIDDLE_FACT" : "normal",
    })),
  };
  const sourceAction = persistedResult(session.session_id, source);
  const compacted = compactToolResultContent(source, "workspace_search", { actionId: sourceAction.action_id, sessionId: session.session_id });
  const locator = compacted.result_locator as Record<string, unknown>;
  // Recreate the file backend to exercise the persisted Action path used after a process restart.
  setJsonStorageBackend(createJsonStorageBackend("file-json"), "legacy_file_json");
  let recovered = "";
  for (let page = 1; page <= 20; page += 1) {
    const read = await executeConversationTool({
      session,
      call: {
        id: `read-${page}`,
        name: "tool_result_read",
        arguments: { action_id: locator.action_id, digest: locator.digest, page, page_bytes: 2048 },
      },
    });
    assert.equal(read.is_error, false);
    assert.equal(read.content.result_locator, undefined);
    assert.strictEqual(compactToolResultContent(read.content, "tool_result_read"), read.content);
    assert.ok(Buffer.byteLength(JSON.stringify(read.content), "utf8") <= MAX_PROVIDER_TOOL_CONTENT_BYTES);
    recovered += String(read.content.content || "");
    if (recovered.includes("CRITICAL_MIDDLE_FACT")) break;
  }
  assert.match(recovered, /CRITICAL_MIDDLE_FACT/);

  const otherSession = createSession({ title: "unauthorized result reader" });
  const denied = await executeConversationTool({
    session: otherSession,
    call: {
      id: "cross-session",
      name: "tool_result_read",
      arguments: { action_id: locator.action_id, digest: locator.digest, page: 1 },
    },
  });
  assert.equal(denied.is_error, true);
  assert.equal(denied.content.code, "tool_result_not_authorized");

  const invalidPage = await executeConversationTool({
    session,
    call: {
      id: "invalid-page",
      name: "tool_result_read",
      arguments: { action_id: locator.action_id, digest: locator.digest, page: 1.5, page_bytes: Number.NaN },
    },
  });
  assert.equal(invalidPage.is_error, true);
  assert.equal(invalidPage.content.code, "invalid_arguments");
});

test("tool_result_read supports stable 16 KiB pages within its response budget", async () => {
  resetTestRoot();
  const session = createSession({ title: "large result page" });
  const value = { payload: "x".repeat(32 * 1024) };
  const action = persistedResult(session.session_id, value);
  const read = await executeConversationTool({
    session,
    call: {
      id: "large-page",
      name: "tool_result_read",
      arguments: {
        action_id: action.action_id,
        digest: dependencyResultFieldDigest(value),
        page: 1,
        page_bytes: 16 * 1024,
      },
    },
  });
  assert.equal(read.is_error, false);
  assert.ok(Buffer.byteLength(JSON.stringify(read.content.content), "utf8") <= 16 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(read.content), "utf8") <= MAX_PROVIDER_TOOL_CONTENT_BYTES);
});

test("tool_result_read reports the valid page range when a requested page is absent", async () => {
  resetTestRoot();
  const session = createSession({ title: "out of range reader" });
  const value = { source: "single page" };
  const action = persistedResult(session.session_id, value);
  const read = await executeConversationTool({
    session,
    call: {
      id: "out-of-range-page",
      name: "tool_result_read",
      arguments: { action_id: action.action_id, digest: dependencyResultFieldDigest(value), page: 2 },
    },
  });
  assert.equal(read.is_error, true);
  assert.equal(read.content.code, "tool_result_page_out_of_range");
  assert.equal(read.content.requested_page, 2);
  assert.equal(read.content.page_count, 1);
  assert.equal(read.content.valid_page_range, "1-1");
  assert.equal(read.content.page_protocol_version, 2);
  assert.equal(read.content.original_bytes, Buffer.byteLength(JSON.stringify(value), "utf8"));
});

test("tool_result_read uses digest-bound encoded pages despite escaping and page_bytes hints", async () => {
  resetTestRoot();
  const session = createSession({ title: "encoded pages" });
  const value = { payload: "\\".repeat(50_000), unicode: "\u0000\n键".repeat(200) };
  const action = persistedResult(session.session_id, value);
  let recovered = "";
  let offset = 0;
  for (let page = 1; ; page += 1) {
    const read = await executeConversationTool({
      session,
      call: { id: `encoded-${page}`, name: "tool_result_read", arguments: {
        action_id: action.action_id, digest: dependencyResultFieldDigest(value), page,
        page_bytes: page % 2 ? 128 : 16 * 1024,
      } },
    });
    assert.equal(read.is_error, false);
    assert.equal(read.content.page_protocol_version, 2);
    assert.equal(read.content.offset_bytes, offset);
    assert.ok(Number(read.content.encoded_bytes) <= 16 * 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(read.content), "utf8") <= MAX_PROVIDER_TOOL_CONTENT_BYTES);
    recovered += String(read.content.content);
    offset = Number(read.content.next_offset_bytes ?? offset);
    if (page >= Number(read.content.page_count)) break;
  }
  assert.equal(recovered, JSON.stringify(value));
});
