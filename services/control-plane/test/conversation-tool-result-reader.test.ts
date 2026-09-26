import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { compactToolResultContent } from "../src/conversation-provider.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { createSession } from "../src/session-store.js";
import { createJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { resetTestRoot } from "./helpers.js";
import { dependencyResultFieldDigest } from "../src/dependency-result-content.js";

const MAX_PROVIDER_TOOL_CONTENT_BYTES = 20 * 1024;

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
