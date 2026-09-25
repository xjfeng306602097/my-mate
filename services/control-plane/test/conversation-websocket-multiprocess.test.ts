import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { DATA_DIR, overrideDataDir } from "../src/config.js";
import { createJsonStorageBackend, getJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";
import { createSession } from "../src/session-store.js";
import { runRelationalCutover } from "../src/relational-cutover.js";
import { isConversationRelationalPrimaryAdapterActive } from "../src/relational/conversation/primary-store.js";

function restore(value: string | undefined, key: string): void { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
async function listen(server: http.Server): Promise<number> { return await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as import("node:net").AddressInfo).port))); }
function child(sessionId: string, env: NodeJS.ProcessEnv): Promise<{ child: ChildProcess; port: number }> {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const fixture = path.join(root, "test", "fixtures", "conversation-websocket-process.ts");
  const worker = spawn(process.execPath, ["--experimental-sqlite", "--import", "tsx", fixture, sessionId], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    let buffer = ""; worker.stdout.setEncoding("utf8"); worker.stdout.on("data", (chunk) => { buffer += chunk; const line = buffer.split("\n")[0]; if (line) { try { resolve({ child: worker, port: JSON.parse(line).port }); } catch { /* wait */ } } });
    worker.once("error", reject); worker.once("exit", (code) => reject(new Error(`hub exited ${code}: ${buffer}`)));
  });
}

test("two relational-primary WebSocket hubs execute one loopback Provider turn", { timeout: 45_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-ws-receipt-")); const previousBackend = getJsonStorageBackend(); const previousDir = DATA_DIR;
  const saved = ["MY_MATE_SQLITE_PATH", "MY_MATE_STORAGE_BACKEND", "MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME"].map((key) => [key, process.env[key]] as const);
  const db = path.join(root, "_storage", "control-plane.sqlite3"); let calls = 0;
  const provider = http.createServer((_req, res) => { calls += 1; setTimeout(() => { res.statusCode = 200; res.end("ok"); }, 500); });
  try {
    process.env.MY_MATE_DATA_DIR = root; process.env.MY_MATE_SQLITE_PATH = db; process.env.MY_MATE_STORAGE_BACKEND = "sqlite"; process.env.MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME = "python";
    overrideDataDir(root); setJsonStorageBackend(createJsonStorageBackend("sqlite")); const session = createSession({ initial_message: "process race", created_by: "test" });
    const cutover = runRelationalCutover({ databasePath: db, dataDir: root, domains: ["conversation"], targetPhase: "relational_primary", updatedBy: "ws-race", runtimeCapabilities: { conversation: { reader: true, writer: true, isActive: ({ database }) => isConversationRelationalPrimaryAdapterActive({ database }), evidence: "ws race" } } }); assert.equal(cutover.domains[0]?.phase, "relational_primary");
    const providerPort = await listen(provider); const env = { ...process.env, MY_MATE_DATA_DIR: root, MY_MATE_SQLITE_PATH: db, MY_MATE_STORAGE_BACKEND: "sqlite", MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME: "node", MY_MATE_ALLOW_DEV_IDENTITY: "1", MY_MATE_RECEIPT_PROBE_URL: `http://127.0.0.1:${providerPort}` };
    const [left, right] = await Promise.all([child(session.session_id, env), child(session.session_id, env)]);
    const events: unknown[] = []; const connect = (port: number) => new Promise<WebSocket>((resolve, reject) => { const ws = new WebSocket(`ws://127.0.0.1:${port}/api/sessions/${session.session_id}/conversation`); ws.once("open", () => resolve(ws)); ws.once("error", reject); ws.on("message", (data) => events.push(JSON.parse(data.toString()))); });
    const [a, b] = await Promise.all([connect(left.port), connect(right.port)]); t.after(() => { a.close(); b.close(); });
    a.send(JSON.stringify({ type: "conversation.send", request_id: "process-race", content: "once" })); b.send(JSON.stringify({ type: "conversation.send", request_id: "process-race", content: "once" }));
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    assert.equal(calls, 1); assert.equal(events.filter((value) => {
      const event = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
      return event?.type === "conversation.error" && event.request_id === "process-race";
    }).length, 0);
    left.child.kill(); right.child.kill(); await new Promise((resolve) => setTimeout(resolve, 300));
  } finally { await new Promise<void>((resolve) => provider.close(() => resolve())); setJsonStorageBackend(previousBackend); for (const [key, value] of saved) restore(value, key); overrideDataDir(previousDir); try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* child teardown is best effort on Windows */ } }
});
