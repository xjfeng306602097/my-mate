import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";
import test from "node:test";
import { ApiClient } from "../src/client.js";
import { executeExec, readPrompt, type MinimalWebSocket } from "../src/commands/exec.js";

interface GatewayBody { url?: string; auth?: string; body: Record<string, unknown> | null }

class FakeSocket implements MinimalWebSocket {
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  private listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
  constructor(readonly url: string, private readonly script: (socket: FakeSocket, command: Record<string, unknown>) => void) {
    setTimeout(() => { this.readyState = 1; this.emit("open", {}); }, 0);
  }
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) || []), listener]);
  }
  emit(type: string, event: { data?: unknown }): void { for (const l of this.listeners.get(type) || []) l(event); }
  push(event: Record<string, unknown>): void { this.emit("message", { data: JSON.stringify(event) }); }
  send(data: string): void {
    const command = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(command);
    this.script(this, command);
  }
  close(): void { this.readyState = 3; }
}

async function withGateway<T>(fn: (client: ApiClient, bodies: GatewayBody[]) => Promise<T>): Promise<T> {
  const bodies: GatewayBody[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      bodies.push({ url: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ session: { session_id: "sess-1" } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const config = { baseUrl: `http://127.0.0.1:${port}`, apiKey: "tok", configPath: "", workspaceId: "ws1" };
  try { return await fn(new ApiClient(config), bodies); } finally { server.close(); }
}

function harness() {
  const out: string[] = []; const err: string[] = [];
  return { out, err, io: { stdout: (l: string) => out.push(`${l}\n`), stderr: (l: string) => err.push(l), write: (t: string) => out.push(t) } };
}

function run(script: (s: FakeSocket, c: Record<string, unknown>) => void, opts: Record<string, unknown> = {}, sigint?: { fire?: () => void }) {
  return withGateway(async (client, bodies) => {
    const h = harness();
    let socket!: FakeSocket;
    const code = await executeExec(client, { prompt: "do it", ...opts } as never, h.io, {
      config: { baseUrl: "http://x", apiKey: "tok", configPath: "", workspaceId: "ws1" },
      webSocketFactory: (url) => (socket = new FakeSocket(url, script)),
      onSigint: (handler) => { if (sigint) sigint.fire = handler; return () => {}; },
    });
    return { code, ...h, socket, bodies };
  });
}

const complete = (s: FakeSocket, c: Record<string, unknown>) => {
  s.push({ type: "conversation.delta", request_id: c.request_id, delta: "Hel" });
  s.push({ type: "conversation.delta", request_id: c.request_id, delta: "lo" });
  s.push({ type: "conversation.tool", request_id: c.request_id, tool_name: "read_file", status: "succeeded", summary: "read" });
  s.push({ type: "conversation.completed", request_id: c.request_id, assistant_message: { content: { text: "Hello", usage: { output_tokens: 2 } } } });
};

test("exec streams text to stdout and progress to stderr, creates session with autonomy", async () => {
  const r = await run(complete, { connection: "c1", model: "m1" });
  assert.equal(r.code, 0);
  assert.equal(r.out.join(""), "Hello\n");
  assert.ok(r.err.some((l) => l.includes("[tool] read_file")));
  assert.equal(r.bodies[0]!.body?.autonomy_mode, "assisted");
  assert.equal(r.bodies[0]!.body?.provider_connection_id, "c1");
  assert.equal(r.bodies[0]!.auth, "Bearer tok");
  assert.equal(r.socket.url, "ws://x/api/sessions/sess-1/conversation");
  assert.deepEqual(r.socket.sent[0].auth, { token: "tok", workspace_id: "ws1" });
});

test("exec json output prints one summary with usage", async () => {
  const r = await run(complete, { output: "json" });
  const parsed = JSON.parse(r.out.join(""));
  assert.equal(parsed.conversation_id, "sess-1");
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.final_message, "Hello");
  assert.deepEqual(parsed.usage, { output_tokens: 2 });
});

test("exec stream-json emits NDJSON events plus summary", async () => {
  const r = await run(complete, { output: "stream-json" });
  const lines = r.out.join("").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[0].type, "conversation.delta");
  assert.equal(lines.at(-1).type, "summary");
});

test("exec exits 3 and cancels when approval is required", async () => {
  const r = await run((s, c) => s.push({ type: "conversation.tool", request_id: c.request_id, action_id: "a1", tool_name: "shell", risk_level: "high", status: "pending_approval", summary: "rm" }));
  assert.equal(r.code, 3);
  assert.ok(r.socket.sent.some((m) => m.type === "conversation.interrupt"));
  assert.ok(r.err.some((l) => l.includes("Approval required")));
});

test("exec does not tolerate high-risk approval even with --auto-approve-safe", async () => {
  const r = await run((s, c) => s.push({ type: "conversation.tool", request_id: c.request_id, action_id: "a1", tool_name: "shell", risk_level: "high", status: "pending_approval" }), { autoApproveSafe: true });
  assert.equal(r.code, 3);
});

test("exec exits 4 on timeout and sends interrupt", async () => {
  const r = await run(() => {}, { timeout: 0.05 });
  assert.equal(r.code, 4);
  assert.ok(r.socket.sent.some((m) => m.type === "conversation.interrupt"));
});

test("exec exits 130 on SIGINT after sending cancel", async () => {
  const sigint: { fire?: () => void } = {};
  const r = await run((s) => { setTimeout(() => sigint.fire?.(), 5); void s; }, {}, sigint);
  assert.equal(r.code, 130);
  assert.ok(r.socket.sent.some((m) => m.type === "conversation.interrupt"));
});

test("exec exits 1 on conversation error and 2 on usage error", async () => {
  const failed = await run((s, c) => s.push({ type: "conversation.error", request_id: c.request_id, code: "boom", message: "bad" }));
  assert.equal(failed.code, 1);
  const usage = await run(complete, { prompt: "  " });
  assert.equal(usage.code, 2);
});

test("exec --resume skips session creation", async () => {
  const r = await run(complete, { resume: "old-1" });
  assert.equal(r.bodies.filter((b) => b.url === "/api/sessions").length, 0);
  assert.equal(r.socket.url, "ws://x/api/sessions/old-1/conversation");
});

test("readPrompt reads piped stdin for '-' and keeps literal arguments", async () => {
  assert.equal(await readPrompt("-", Readable.from(["hello ", "stdin\n"])), "hello stdin");
  assert.equal(await readPrompt(undefined, Readable.from(["piped"])), "piped");
  assert.equal(await readPrompt("literal", Readable.from(["ignored"])), "literal");
});

test("exec --auto-approve-safe attaches as headless approver and approves via the server risk check", async () => {
  const r = await run((s, c) => {
    if (c.type !== "conversation.send") return;
    s.push({ type: "conversation.tool", request_id: c.request_id, action_id: "a1", tool_name: "workspace_run_command", risk_level: "T0", status: "pending_approval" });
    s.push({ type: "conversation.desktop_action", request_id: c.request_id, action_id: "a1", action_type: "capability.approve", capability_id: "workspace_run_command", risk_level: "T0" });
    setTimeout(() => s.push({ type: "conversation.completed", request_id: c.request_id, assistant_message: { content: { text: "ok" } } }), 30);
  }, { autoApproveSafe: true });
  assert.equal(r.code, 0);
  assert.equal(r.socket.sent[0].type, "conversation.attach");
  assert.equal(r.socket.sent[0].headless_approver, true);
  const approve = r.bodies.find((b) => String(b.url).endsWith("/pending-approvals/a1/approve"));
  assert.deepEqual(approve?.body, { only_if_low_risk: true });
});

test("exec sends tool budgets and binds --cwd before the turn", async () => {
  const r = await run(complete, { maxTurns: 5, maxToolCalls: 9, cwd: process.cwd() });
  assert.equal(r.code, 0);
  const send = r.socket.sent.find((m) => m.type === "conversation.send")!;
  assert.equal(send.max_tool_rounds, 5);
  assert.equal(send.max_tool_calls, 9);
  const bind = r.bodies.find((b) => String(b.url).endsWith("/headless-workspace"));
  assert.ok(bind && typeof bind.body?.path === "string");
});
