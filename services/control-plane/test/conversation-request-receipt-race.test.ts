import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readConversationRequestReceipt } from "../src/conversation-request-receipt-store.js";
import { resetTestRoot } from "./helpers.js";

function contender(input: { sessionId: string; requestId: string; digest: string; startAt: number; mode?: "terminal" | "read" }): Promise<{ code: number | null; output: string }> {
  const serviceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const fixture = path.join(serviceRoot, "test", "fixtures", "conversation-request-receipt-race-worker.ts");
  const args = ["--experimental-sqlite", "--import", "tsx", fixture, input.sessionId, input.requestId, input.digest, String(input.startAt)];
  if (input.mode) args.push(input.mode);
  const child = spawn(process.execPath, args, {
    cwd: serviceRoot,
    env: { ...process.env, MY_MATE_DATA_DIR: process.env.MY_MATE_DATA_DIR!, MY_MATE_STORAGE_BACKEND: "file-json" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { output += String(chunk); });
  return new Promise((resolve) => child.on("exit", (code) => resolve({ code, output })));
}

test("two Control Plane processes fence one request receipt claimant", { timeout: 20_000 }, async () => {
  resetTestRoot();
  const sessionId = "receipt-race-session";
  const requestId = "receipt-race-request";
  const digest = "b".repeat(64);
  const startAt = Date.now() + 500;
  const [left, right] = await Promise.all([
    contender({ sessionId, requestId, digest, startAt }),
    contender({ sessionId, requestId, digest, startAt }),
  ]);
  assert.equal(left.code, 0, left.output);
  assert.equal(right.code, 0, right.output);
  const results = [left, right].map((result) => JSON.parse(result.output.trim()) as { acquired: boolean; claimed?: boolean });
  assert.equal(results.filter((result) => result.acquired).length, 1, JSON.stringify(results));
  assert.equal(results.filter((result) => result.claimed).length, 1, JSON.stringify(results));
  const receipt = readConversationRequestReceipt({ workspaceId: "default", sessionId, requestId });
  assert.equal(receipt?.status, "accepted");
  assert.equal(receipt?.request_digest, digest);
});

test("a fresh Control Plane process reads a terminal receipt without replaying a Provider turn", { timeout: 20_000 }, async () => {
  resetTestRoot();
  const sessionId = "receipt-restart-session";
  const requestId = "receipt-restart-request";
  const digest = "c".repeat(64);
  const accepted = await contender({ sessionId, requestId, digest, startAt: 0, mode: "terminal" });
  assert.equal(accepted.code, 0, accepted.output);
  const acceptance = JSON.parse(accepted.output.trim()) as { acquired?: boolean; claimed?: boolean; lease_id?: string };
  assert.equal(acceptance.acquired, true);
  assert.equal(acceptance.claimed, true);
  assert.ok(acceptance.lease_id);
  const restarted = await contender({ sessionId, requestId, digest, startAt: 0, mode: "read" });
  assert.equal(restarted.code, 0, restarted.output);
  const receipt = JSON.parse(restarted.output.trim()) as { status?: string; terminal_type?: string; terminal_payload?: { message?: string } };
  assert.equal(receipt.status, "terminal");
  assert.equal(receipt.terminal_type, "conversation.completed");
  assert.equal(receipt.terminal_payload?.message, "terminal receipt persisted");
});
