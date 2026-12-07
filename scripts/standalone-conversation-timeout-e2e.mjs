import http from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

// The repository root has no runtime dependencies; resolve ws from the Control
// Plane package exactly like standalone-multi-agent-e2e.mjs does.
const { WebSocket } = createRequire(new URL("../services/control-plane/package.json", import.meta.url))("ws");

const root = path.resolve(import.meta.dirname, "..");
const controlPlaneRoot = path.join(root, "services", "control-plane");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const outputDir = path.join(root, "output", "standalone-conversation-timeout-e2e", stamp);
const dataDir = path.join(root, "tmp", "standalone-conversation-timeout-e2e", stamp);
const controlPlanePort = 6392;
const providerModel = "standalone-timeout-model";
const connectionId = `standalone-timeout-${Date.now()}`;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Provider did not bind a loopback port.");
  return address.port;
}

function providerServer() {
  const state = { catalog: 0, probes: 0, hungRequests: 0, closedHungRequests: 0 };
  const server = http.createServer((request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/v1/models") {
      state.catalog += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: providerModel }] }));
      return;
    }
    if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    let body = "";
    request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      let payload = {};
      try { payload = JSON.parse(body); } catch {}
      if (payload.stream === false) {
        state.probes += 1;
        const hasToolResult = Array.isArray(payload.messages) && payload.messages.some((message) => message?.role === "tool");
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(hasToolResult
          ? { model: providerModel, choices: [{ message: { role: "assistant", content: "continuation ok" }, finish_reason: "stop" }] }
          : { model: providerModel, choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "probe-call", type: "function", function: { name: "my_mate_connection_probe", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }));
        return;
      }
      state.hungRequests += 1;
      request.once("close", () => {
        state.closedHungRequests += 1;
      });
      // Deliberately leave the conversation response open. The test asserts
      // Control Plane convergence when the Provider ignores cancellation.
    });
  });
  return { server, state };
}

async function requestJson(baseUrl, route, options = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) },
    signal: options.signal || AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  const body = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`${route} returned ${response.status}: ${JSON.stringify(body).slice(0, 800)}`);
  return body;
}

async function waitForHealth(baseUrl) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
    } catch {}
    await delay(150);
  }
  throw new Error("Standalone Control Plane did not become healthy.");
}

async function waitForCheckpoint(baseUrl, sessionId) {
  const deadline = Date.now() + 20_000;
  let latest = null;
  while (Date.now() < deadline) {
    latest = await requestJson(baseUrl, `/api/sessions/${encodeURIComponent(sessionId)}/checkpoints/latest`);
    if (["resumable", "failed", "waiting_human"].includes(latest.status)) return latest;
    await delay(150);
  }
  throw new Error(`Checkpoint did not converge: ${JSON.stringify(latest)}`);
}

async function main() {
  await mkdir(outputDir, { recursive: true });
  const provider = providerServer();
  const providerPort = await listen(provider.server);
  const baseUrl = `http://127.0.0.1:${controlPlanePort}`;
  const logs = [];
  const child = spawn(process.execPath, ["--experimental-sqlite", "--import", "tsx", "src/server.ts"], {
    cwd: controlPlaneRoot,
    windowsHide: true,
    env: {
      ...process.env,
      PORT: String(controlPlanePort),
      MY_MATE_DATA_DIR: dataDir,
      MY_MATE_ALLOW_DEV_IDENTITY: "1",
      MY_MATE_INTERNAL_AUTH_SECRET: "",
      MY_MATE_DESKTOP_RUNTIME: "1",
      MY_MATE_DESKTOP_STARTUP_CONVERSATION_RECOVERY: "0",
      MY_MATE_PROVIDER_SECRET_KEY: "standalone-provider-secret-key-with-32-bytes",
      MY_MATE_RUNTIME_DISPATCHER: "local",
      MY_MATE_EXECUTION_ADAPTER: "local",
      MY_MATE_ENABLE_LOCAL_EXECUTION: "true",
      MY_MATE_PROVIDER_FIRST_RESPONSE_TIMEOUT_MS: "5000",
      MY_MATE_CONVERSATION_TIMEOUT_MS: "30000",
      MY_MATE_STARTUP_RECOVERY_GRACE_MS: "1000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));
  try {
    await waitForHealth(baseUrl);
    await requestJson(baseUrl, "/api/registry/provider-connections", {
      method: "POST",
      body: JSON.stringify({
        connection_id: connectionId,
        name: "Standalone timeout Provider",
        agent_runtime: "codex",
        provider: "standalone-timeout",
        protocol: "openai-compatible",
        base_url: `http://127.0.0.1:${providerPort}`,
        models: [providerModel],
        default_model: providerModel,
        credential_source: "managed",
        credential_env: "OPENAI_API_KEY",
        api_key: "standalone-test-key",
        status: "active",
        metadata: { test_fixture: "standalone-conversation-timeout-e2e" },
      }),
    });
    const tested = await requestJson(baseUrl, `/api/registry/provider-connections/${encodeURIComponent(connectionId)}/test`, { method: "POST", body: "{}" });
    if (tested.verification?.status !== "verified") throw new Error(`Provider verification failed: ${tested.verification?.detail || "unknown"}`);
    const created = await requestJson(baseUrl, "/api/sessions", {
      method: "POST",
      body: JSON.stringify({
        initial_message: "Run a bounded Provider timeout verification.",
        provider_connection_id: connectionId,
        model: providerModel,
        defer_conversation_reply: true,
      }),
    });
    const sessionId = created.session.session_id;
    const socket = new WebSocket(`${baseUrl.replace("http", "ws")}/api/sessions/${encodeURIComponent(sessionId)}/conversation`);
    const events = [];
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Conversation WebSocket did not connect.")), 5_000);
      socket.once("open", () => { clearTimeout(timeout); resolve(); });
      socket.once("error", reject);
    });
    socket.on("message", (message) => {
      try { events.push(JSON.parse(String(message))); } catch {}
    });
    const startedAt = Date.now();
    socket.send(JSON.stringify({ type: "conversation.send", request_id: "standalone-timeout-request", resume_latest_user: true }));
    const checkpoint = await waitForCheckpoint(baseUrl, sessionId);
    const terminalDeadline = Date.now() + 5_000;
    while (Date.now() < terminalDeadline && !events.some((event) => event.type === "conversation.error" || event.type === "conversation.completed" || event.type === "conversation.interrupted")) await delay(100);
    const session = await requestJson(baseUrl, `/api/sessions/${encodeURIComponent(sessionId)}`);
    const result = {
      ok: checkpoint.status === "resumable" && checkpoint.reason === "provider_interrupted" && checkpoint.last_error_code === "conversation_provider_timeout" && session.session.status === "waiting_human" && events.some((event) => event.type === "conversation.error" || event.type === "conversation.interrupted"),
      elapsed_ms: Date.now() - startedAt,
      session_id: sessionId,
      session_status: session.session.status,
      checkpoint: {
        status: checkpoint.status,
        reason: checkpoint.reason,
        last_error_code: checkpoint.last_error_code,
        next_action: checkpoint.next_action,
      },
      terminal_event: events.find((event) => event.type === "conversation.error" || event.type === "conversation.completed" || event.type === "conversation.interrupted") || null,
      provider: provider.state,
      provider_verification: tested.verification,
      data_dir: dataDir,
      control_plane_url: baseUrl,
    };
    await writeFile(path.join(outputDir, "report.json"), `${JSON.stringify(result, null, 2)}\n`, "utf8");
    await writeFile(path.join(outputDir, "control-plane.log"), logs.join(""), "utf8");
    console.log(JSON.stringify(result, null, 2));
    socket.close();
    if (!result.ok) process.exitCode = 1;
  } finally {
    if (child.exitCode === null && !child.killed) child.kill();
    if (child.exitCode === null) await new Promise((resolve) => child.once("exit", resolve));
    await new Promise((resolve) => provider.server.close(resolve));
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exitCode = 1;
});
