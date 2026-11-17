import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stripMessageReasoningContent } from "../src/session-message-store.js";
import type { SessionMessageRecord } from "../src/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));

/** createApp is a composition root; its routes and helpers live in these modules. */
function appCompositionSource(): string {
  const src = path.join(here, "..", "src");
  const files = [path.join(src, "app.ts")];
  for (const dir of ["routes", "app-helpers", "app-context"]) {
    for (const name of readdirSync(path.join(src, dir)).filter((file) => file.endsWith(".ts")).sort()) {
      files.push(path.join(src, dir, name));
    }
  }
  return files.map((file) => readFileSync(file, "utf8")).join("\n");
}

function message(content: Record<string, unknown>): SessionMessageRecord {
  return {
    message_id: "m-1",
    session_id: "s-1",
    role: "orchestrator",
    kind: "text",
    content,
    created_at: "2026-08-15T00:00:00.000Z",
    linked_run_id: null,
    linked_node_run_id: null,
  };
}

test("stripMessageReasoningContent removes reasoning_content and keeps everything else", () => {
  const original = message({
    text: "The answer is 42.",
    reasoning_content: "Let me think carefully about the answer.",
    finish_reason: "stop",
  });
  const stripped = stripMessageReasoningContent(original);

  assert.equal(stripped.content.reasoning_content, undefined);
  assert.equal(stripped.content.text, "The answer is 42.");
  assert.equal(stripped.content.finish_reason, "stop");
  assert.equal(stripped.message_id, "m-1");
  // The persisted record must not be mutated: the provider round-trip still
  // reads content.reasoning_content from the original.
  assert.equal(original.content.reasoning_content, "Let me think carefully about the answer.");
});

test("stripMessageReasoningContent returns the same reference when there is nothing to strip", () => {
  const plain = message({ text: "No reasoning here." });
  assert.equal(stripMessageReasoningContent(plain), plain);

  const emptyContent = message({});
  assert.equal(stripMessageReasoningContent(emptyContent), emptyContent);

  // Non-object content is left untouched (the store already normalizes this,
  // but the helper must not throw on a defensive pass).
  const noContent = message({});
  noContent.content = undefined as unknown as Record<string, unknown>;
  assert.equal(stripMessageReasoningContent(noContent), noContent);
});

test("app.js projection strips reasoning_content at the session detail and SSE snapshot boundaries", () => {
  const appSource = appCompositionSource();
  // The helper must be wired into the outbound projection, not the store read
  // path (listSessionMessages stays reasoning-preserving for the provider).
  assert.match(appSource, /stripMessageReasoningContent/);
  // Per-node delegation messages are stripped and capped at 20.
  assert.match(appSource, /listRecentSessionMessages\(childSession\.session_id, 20\)\.map\(stripMessageReasoningContent\)/);
  // The full-conversation session detail message list is stripped.
  assert.match(appSource, /messages: mission\.messages\.map\(stripMessageReasoningContent\)/);
  // The SSE snapshot strips the bounded 12-message first-paint window instead
  // of rebuilding or transporting the historical Conversation.
  assert.match(
    appSource,
    /buildSessionThreadMessages\(sessionId, \{ persistedMessageLimit: 12 \}\)\s*\.slice\(-12\)\s*\.map\(stripMessageReasoningContent\)/,
  );
  // Per-node run events are capped well below the previous 250.
  assert.match(appSource, /listAgentRunEvents\(\{ workspaceId, agentRunId: run\.agent_run_id, limit: 50 \}\)/);
});

test("long-task hot paths keep message accounting incremental and resume iterative", () => {
  const appSource = appCompositionSource();
  const runtimeSource = readFileSync(path.join(here, "..", "src", "conversation-usage-accounting.ts"), "utf8");
  assert.match(appSource, /import \{ buildLongTaskRuntimeState \} from "\.\.?\/conversation-usage-accounting\.js"/u);
  assert.doesNotMatch(runtimeSource, /listSessionMessages\s*\(/u);
  assert.match(runtimeSource, /prior\?\.cumulative_input_tokens/u);
  assert.match(runtimeSource, /providerTurn\?\.evidence/u);

  assert.match(appSource, /createConversationTurnCoordinator\(/u);
  const coordinatorModule = readFileSync(path.join(here, "..", "src", "conversation-turn-coordinator.ts"), "utf8");
  const start = coordinatorModule.indexOf("async function runSessionConversationTurn(");
  const end = coordinatorModule.indexOf("async function ", start + 1);
  assert.ok(start >= 0 && end > start);
  const coordinatorSource = coordinatorModule.slice(start, end);
  assert.match(coordinatorSource, /while \(true\)/u);
  assert.match(coordinatorSource, /authoritativeResumeAttempts/u);
  assert.doesNotMatch(coordinatorSource, /return\s+await\s+runSessionConversationTurn\s*\(/u);
});
