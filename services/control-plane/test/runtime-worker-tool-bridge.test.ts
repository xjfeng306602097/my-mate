import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { createRuntimeWorkerToolBridge } from "../src/runtime-worker-tool-bridge.js";
import { createSession } from "../src/session-store.js";
import { listConversationActions } from "../src/conversation-action-store.js";
import { buildRuntimeWorkerJob } from "../src/runtime-protocol.js";
import { createRuntimeJobRecord, saveRuntimeJobRecord, getRuntimeJobRecord } from "../src/runtime/runtime-job-store.js";
import { resetTestRoot } from "./helpers.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { getConversationAction, completeConversationAction } from "../src/conversation-action-store.js";
import { RuntimeWorkerHub } from "../src/runtime-worker-hub.js";
import { saveWorkerLeaseRecord } from "../src/runtime/worker-lease-store.js";
import { deriveRuntimeWorkerToken } from "../src/runtime-worker-auth.js";
import { createRuntimeMessageBase } from "../src/runtime-protocol.js";
import { getWorkerLeaseRecord } from "../src/runtime/worker-lease-store.js";
import { getMcpHost } from "../src/mcp-host.js";
import { upsertMcpServer } from "../src/mcp-server-store.js";
import { listSessionAttachments, saveSessionAttachment } from "../src/session-attachment-store.js";
import { storeToolImageEvidence } from "../src/conversation-image-evidence.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

async function startHub() {
  const server = http.createServer();
  const hub = new RuntimeWorkerHub();
  hub.attach(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { hub, url: `ws://127.0.0.1:${address.port}/ws/runtime-workers/bridge-worker`, async close() { hub.close(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}

function bridgeJob(session: ReturnType<typeof createSession>) {
  const job = buildRuntimeWorkerJob({ run_id: "transport-run", node_run_id: "transport-node", node_id: "node", node_name: "Browser", node_type: "conversation_turn", agent_runtime: "codex", runtime_agent_ref: "fixture-model", workspace_id: session.workspace_id || "default", allowed_tools: ["browser_navigate"], allowed_skills: [], retry_policy: { attempt: 1, max_attempts: 1 }, input_payload: { conversation_session_id: session.session_id }, trace_context: { run_id: "transport-run", node_run_id: "transport-node", requested_by: "test" } } as never);
  const record = createRuntimeJobRecord({ job, status: "running" });
  record.worker_id = "bridge-worker";
  record.lease_id = "bridge-lease";
  saveRuntimeJobRecord(record);
  saveWorkerLeaseRecord({ lease_id: "bridge-lease", worker_id: "bridge-worker", job_id: job.job_id, target_kind: "docker-worker", run_id: job.run_id, node_run_id: job.node_run_id,
    container_id: null, execution_ref: null, acquired_at: new Date().toISOString(), last_heartbeat_at: new Date().toISOString(), expires_at: null, released_at: null,
    release_reason: null, status: "active", last_error: null, metadata: {} });
  return job;
}

function waitMessage(socket: WebSocket, predicate: (message: Record<string, unknown>) => boolean) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => { socket.off("message", listener); reject(new Error("Worker bridge response timed out.")); }, 5000);
    const listener = (data: WebSocket.RawData) => { const message = JSON.parse(data.toString()) as Record<string, unknown>; if (!predicate(message)) return; clearTimeout(timer); socket.off("message", listener); resolve(message); };
    socket.on("message", listener);
  });
}

test("authenticated Hub routes native Worker browser requests through canonical Desktop execution", async () => {
  resetTestRoot();
  getCapabilityPluginHost().resetForTests(); getCapabilityRegistry().clear(); getCapabilityPluginHost().discover();
  const session = createSession({ title: "Native bridge", created_by: "test" });
  const job = bridgeJob(session);
  job.harness.allowed_tools.push("browser_screenshot");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-bridge-e2e-"));
  const fixture = path.join(root, "codex.mjs");
  fs.writeFileSync(fixture, [
    "import readline from 'node:readline';readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);",
    "if(m.method==='initialize')console.log(JSON.stringify({id:m.id,result:{}}));",
    "if(m.method==='thread/start'){if(m.params.dynamicTools[0]?.name!=='browser_navigate')process.exit(42);console.log(JSON.stringify({id:m.id,result:{thread:{id:'thread'}}}));}",
    "if(m.method==='turn/start'){console.log(JSON.stringify({id:m.id,result:{turn:{id:'turn'}}}));console.log(JSON.stringify({id:500,method:'item/tool/call',params:{tool:'browser_navigate',callId:'native-browser',arguments:{url:'https://example.com',mode:'isolated'}}}));}",
    "if(m.id===500){if(!m.result.success||JSON.parse(m.result.contentItems[0].text).browser_session_id!=='shared-desktop-page')process.exit(43);console.log(JSON.stringify({id:501,method:'item/tool/call',params:{tool:'browser_screenshot',callId:'native-shot',arguments:{browser_session_id:'shared-desktop-page'}}}));}",
    `if(m.id===501){if(!m.result.success||m.result.contentItems[1]?.type!=='inputImage'||m.result.contentItems[1]?.imageUrl!=='data:image/png;base64,${PNG}')process.exit(44);console.log(JSON.stringify({method:'item/completed',params:{item:{id:'answer',type:'agent_message',text:'Canonical browser connected.'}}}));console.log(JSON.stringify({method:'turn/completed',params:{status:'completed'}}));}});`,
  ].join("\n"));
  job.provision.env = { MY_MATE_CODEX_BIN: process.execPath, MY_MATE_CODEX_APP_SERVER_ARGS_JSON: JSON.stringify([fixture]), MY_MATE_WORKSPACE: root };
  const { RuntimeWorkerManagerClient } = await import(new URL("../../runtime-worker/src/manager-client.ts", import.meta.url).href);
  const runtime = await startHub();
  let desktopCalls = 0;
  const bridge = createRuntimeWorkerToolBridge({ job, session, allowedTools: job.harness.allowed_tools, assertActive() {}, onDesktopCapability: async request => {
    desktopCalls++;
    assert.equal(request.session_id, session.session_id);
    const action = getConversationAction(session.session_id, request.action_id)!;
    const evidence = request.capability_id === "browser_screenshot" ? [storeToolImageEvidence({ sessionId: session.session_id, data: PNG, mimeType: "image/png", source: "desktop-browser", label: "Native Worker shared page" })] : [];
    completeConversationAction({ action, result: { ok: true, browser_session_id: "shared-desktop-page", ...(evidence.length ? { image_evidence: evidence } : {}) } });
  } });
  job.tool_bridge = bridge.manifest;
  const record = getRuntimeJobRecord(job.run_id, job.job_id)!; record.job = job; saveRuntimeJobRecord(record);
  runtime.hub.registerJobToolBridge(job, bridge.execute);
  const token = deriveRuntimeWorkerToken("bridge-worker");
  runtime.hub.expectWorker({ workerId: "bridge-worker", token, metadata: {} });
  let finish!: () => void;
  const completed = new Promise<void>(resolve => { finish = resolve; });
  const timer = setTimeout(() => finish(), 8000);
  let terminal = "";
  runtime.hub.setEventHandler(async event => { if (["worker.completed", "worker.failed"].includes(event.kind)) { terminal = event.kind; finish(); } });
  const client = new RuntimeWorkerManagerClient({ managerUrl: runtime.url, workerId: "bridge-worker", token, exitOnRelease: false });
  const oldSpool = process.env.MY_MATE_WORKER_SPOOL_DIR;
  process.env.MY_MATE_WORKER_SPOOL_DIR = path.join(root, "spool");
  try {
    client.start();
    await runtime.hub.waitForWorker("bridge-worker", 3000);
    assert.equal((await runtime.hub.dispatchJob("bridge-worker", job, 3000)).status, "accepted");
    await completed;
    assert.equal(terminal, "worker.completed");
    assert.equal(desktopCalls, 2);
    assert.equal(listConversationActions(session.session_id).length, 2);
    assert.equal(getRuntimeJobRecord(job.run_id, job.job_id)!.tool_bridge_requests!["native-browser"]!.status, "completed");
    assert.equal(getRuntimeJobRecord(job.run_id, job.job_id)!.tool_bridge_requests!["native-shot"]!.status, "completed");
    assert.equal(JSON.stringify(getRuntimeJobRecord(job.run_id, job.job_id)).includes(PNG), false);
  } finally {
    clearTimeout(timer); client.stop(); await runtime.close();
    if (oldSpool === undefined) delete process.env.MY_MATE_WORKER_SPOOL_DIR; else process.env.MY_MATE_WORKER_SPOOL_DIR = oldSpool;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Hub rejects wrong job/session/workspace/lease identities and cancellation leaves no active bridge", async () => {
  resetTestRoot();
  const session = createSession({ title: "Scoped bridge", created_by: "test" });
  const job = bridgeJob(session);
  job.tool_bridge = { bridge_id: "bridge", session_id: session.session_id, workspace_id: job.provision.workspace.workspace_id,
    tools: [{ name: "browser_navigate", description: "Browser", input_schema: { type: "object" } }] };
  const record = getRuntimeJobRecord(job.run_id, job.job_id)!; record.job = job; saveRuntimeJobRecord(record);
  const runtime = await startHub();
  const token = deriveRuntimeWorkerToken("bridge-worker");
  runtime.hub.expectWorker({ workerId: "bridge-worker", token, metadata: {} });
  let calls = 0;
  let started!: () => void;
  let release!: () => void;
  const pendingStarted = new Promise<void>(resolve => { started = resolve; });
  const pendingRelease = new Promise<void>(resolve => { release = resolve; });
  runtime.hub.registerJobToolBridge(job, async (call, assertActive) => {
    calls++;
    if (call.arguments.wait) { started(); await pendingRelease; }
    assertActive();
    return { content: { ok: true }, is_error: false };
  });
  const socket = new WebSocket(runtime.url);
  try {
    await new Promise<void>(resolve => socket.once("open", resolve));
    const registered = waitMessage(socket, msg => msg.kind === "worker.registered");
    socket.send(JSON.stringify({ ...createRuntimeMessageBase(), kind: "worker.register", worker_id: "bridge-worker", token, version: "test", capabilities: [], supported_harnesses: ["codex"], harness_capabilities: {}, metadata: {} }));
    await registered;
    const dispatched = waitMessage(socket, msg => msg.kind === "job.dispatch");
    const ack = runtime.hub.dispatchJob("bridge-worker", job, 3000);
    await dispatched;
    socket.send(JSON.stringify({ ...createRuntimeMessageBase(), kind: "job.ack", worker_id: "bridge-worker", job_id: job.job_id, status: "accepted", reason: null }));
    await ack;
    const request = async (overrides: Record<string, unknown> = {}) => {
      const callId = `call-${Math.random()}`;
      const result = waitMessage(socket, msg => msg.kind === "worker.tool_result" && msg.call_id === callId);
      socket.send(JSON.stringify({ ...createRuntimeMessageBase(), kind: "worker.tool_request", worker_id: "bridge-worker", job_id: job.job_id, run_id: job.run_id, node_run_id: job.node_run_id,
        bridge_id: "bridge", session_id: session.session_id, workspace_id: job.provision.workspace.workspace_id, call_id: callId, tool_name: "browser_navigate", arguments: {}, ...overrides }));
      return (await result).result as { is_error: boolean };
    };
    for (const invalid of [{ session_id: "foreign" }, { workspace_id: "foreign" }, { job_id: "foreign" }, { worker_id: "foreign" }, { bridge_id: "stale" }, { tool_name: "workspace_run_command" }]) assert.equal((await request(invalid)).is_error, true);
    assert.equal(calls, 0);
    const lease = getWorkerLeaseRecord(job.run_id, "bridge-lease")!;
    lease.status = "released"; saveWorkerLeaseRecord(lease);
    assert.equal((await request()).is_error, true);
    lease.status = "active"; saveWorkerLeaseRecord(lease);
    assert.equal((await request()).is_error, false);
    assert.equal(calls, 1);
    const pending = request({ arguments: { wait: true } });
    await pendingStarted;
    runtime.hub.sendControl({ workerId: "bridge-worker", jobId: job.job_id, action: "cancel" });
    release();
    assert.equal((await pending).is_error, true, "Cancellation fences an already pending result.");
    assert.equal((await request()).is_error, true);
    assert.equal(calls, 2);
  } finally { socket.close(); await runtime.close(); }
});

test("Worker bridge invokes task-scoped Computer Use MCP with canonical grants and Desktop ownership", async () => {
  const host = getMcpHost();
  await host.shutdown();
  resetTestRoot();
  const session = createSession({ title: "Computer bridge", created_by: "test" });
  const otherSession = createSession({ title: "Other desktop", created_by: "test" });
  const serverId = "bridge.desktop";
  const name = "mcp_default_bridge_desktop_snapshot";
  upsertMcpServer("default", { server_id: serverId, name: "Bridge Computer Use", transport: "stdio", command: process.execPath,
    args: [path.resolve("test/fixtures/mcp-echo-server.mjs")], environment: { MCP_FIXTURE_AUTOMATION: "${MCP_FIXTURE_AUTOMATION}" },
    secrets: { MCP_FIXTURE_AUTOMATION: "1" }, enabled: true, execution_scope: "desktop" });
  try {
    await host.connect(serverId, "default");
    host.grantCurrentToolScopes(serverId, "default", "test");
    const job = bridgeJob(session);
    job.harness.allowed_tools = [name];
    const record = getRuntimeJobRecord(job.run_id, job.job_id)!; record.job = job; saveRuntimeJobRecord(record);
    const bridge = createRuntimeWorkerToolBridge({ job, session, allowedTools: [name], assertActive() {} });
    assert.equal(bridge.manifest.tools.length, 1);
    const result = await bridge.execute({ call_id: "snapshot", tool_name: name, arguments: {} });
    assert.equal(result.is_error, false, JSON.stringify(result));
    assert.equal((result.content.image_evidence as unknown[]).length, 1);
    const images = (result as typeof result & { images?: Array<{ data: string; mime_type: string }> }).images;
    assert.equal(images?.length, 1, "Native providers receive the actual screenshot, not an inaccessible attachment URL.");
    assert.equal(images![0]!.mime_type, "image/png");
    assert.equal(JSON.stringify(getRuntimeJobRecord(job.run_id, job.job_id)).includes(images![0]!.data), false, "Durable Worker receipts retain opaque refs only.");
    const other = createRuntimeWorkerToolBridge({ job, session: otherSession, allowedTools: [name], assertActive() {} });
    const rejected = await other.execute({ call_id: "other-snapshot", tool_name: name, arguments: {} });
    assert.equal(rejected.is_error, true);
    assert.match(JSON.stringify(rejected.content), /Another conversation|desktop_busy/);
    const resumed = createRuntimeWorkerToolBridge({ job, session, allowedTools: [name], assertActive() {} });
    assert.deepEqual(await resumed.execute({ call_id: "snapshot", tool_name: name, arguments: {} }), result);
    const stored = listSessionAttachments(session.session_id)[0]!;
    saveSessionAttachment({ ...stored, metadata: { ...stored.metadata, sha256: "tampered" } });
    await assert.rejects(resumed.execute({ call_id: "snapshot", tool_name: name, arguments: {} }), /integrity/);
  } finally { await host.shutdown(); }
});

test("Worker bridge executes canonical tools once, preserves schemas and rejects fenced, changed and unknown requests", async () => {
  resetTestRoot();
  const session = createSession({ title: "Bridge", created_by: "test", initial_message: "read clock" });
  const job = buildRuntimeWorkerJob({ run_id: "bridge-run", node_run_id: "bridge-node", node_id: "bridge-node", node_name: "Bridge", node_type: "agent_task", workspace_id: session.workspace_id || "default", allowed_tools: ["system_clock_read"], allowed_skills: [], retry_policy: { attempt: 1, max_attempts: 1 }, input_payload: {}, trace_context: { run_id: "bridge-run", node_run_id: "bridge-node", requested_by: "test" } } as never);
  saveRuntimeJobRecord(createRuntimeJobRecord({ job, status: "running" }));
  let active = true;
  const bridge = createRuntimeWorkerToolBridge({ job, session, allowedTools: ["system_clock_read"], assertActive() { if (!active) throw new Error("fenced"); } });
  assert.deepEqual(bridge.manifest.tools.map(tool => tool.name), ["system_clock_read"]);
  assert.equal(bridge.manifest.session_id, session.session_id);
  const call = { call_id: "native-clock", tool_name: "system_clock_read", arguments: {} };
  const [first, duplicate] = await Promise.all([bridge.execute(call), bridge.execute(call)]);
  assert.equal(first.is_error, false);
  assert.deepEqual(duplicate, first);
  assert.equal(listConversationActions(session.session_id).length, 1);
  await assert.rejects(bridge.execute({ ...call, arguments: { changed: true } }), /conflict/);
  await assert.rejects(bridge.execute({ ...call, call_id: "other", tool_name: "workspace_run_command" }), /authorized/);
  const resumed = createRuntimeWorkerToolBridge({ job, session, allowedTools: ["system_clock_read"], assertActive() {} });
  assert.deepEqual(await resumed.execute(call), first);
  const record = getRuntimeJobRecord(job.run_id, job.job_id)!;
  record.tool_bridge_requests!["unknown-call"] = { digest: record.tool_bridge_requests![call.call_id]!.digest, status: "pending" };
  saveRuntimeJobRecord(record);
  await assert.rejects(resumed.execute({ ...call, call_id: "unknown-call" }), /unknown/);
  active = false;
  await assert.rejects(bridge.execute(call), /fenced/);
});

test("Worker browser calls require canonical Desktop attestation and preserve the session/action identity", async () => {
  resetTestRoot();
  getCapabilityPluginHost().resetForTests();
  getCapabilityRegistry().clear();
  getCapabilityPluginHost().discover();
  const session = createSession({ title: "Browser bridge", created_by: "test" });
  const job = buildRuntimeWorkerJob({ run_id: "browser-bridge", node_run_id: "browser-node", node_id: "browser-node", node_name: "Browser", node_type: "agent_task", workspace_id: session.workspace_id || "default", allowed_tools: ["browser_navigate"], allowed_skills: [], retry_policy: { attempt: 1, max_attempts: 1 }, input_payload: {}, trace_context: { run_id: "browser-bridge", node_run_id: "browser-node", requested_by: "test" } } as never);
  saveRuntimeJobRecord(createRuntimeJobRecord({ job, status: "running" }));
  let desktopCalls = 0;
  const bridge = createRuntimeWorkerToolBridge({ job, session, allowedTools: ["browser_navigate"], assertActive() {}, onDesktopCapability: async request => {
    desktopCalls++;
    assert.equal(request.session_id, session.session_id);
    assert.equal(request.executor, "browser");
    const action = getConversationAction(session.session_id, request.action_id)!;
    assert.equal(action.tool_call_id, `${job.job_id}:native-browser`);
    completeConversationAction({ action, result: { ok: true, browser_session_id: "real-desktop-session", url: request.arguments?.url } });
  } });
  const result = await bridge.execute({ call_id: "native-browser", tool_name: "browser_navigate", arguments: { url: "https://example.com", mode: "isolated" } });
  assert.equal(result.is_error, false);
  assert.equal(result.content.browser_session_id, "real-desktop-session");
  assert.equal(desktopCalls, 1);
  const unattested = createRuntimeWorkerToolBridge({ job, session, allowedTools: ["browser_navigate"], assertActive() {}, onDesktopCapability: async () => {} });
  const rejected = await unattested.execute({ call_id: "unattested", tool_name: "browser_navigate", arguments: { url: "https://unattested.example.com", mode: "isolated" } });
  assert.equal(rejected.is_error, true);
  assert.equal(rejected.content.code, "desktop_capability_unattested");
});

test("Worker bridge preserves canonical web deduplication and navigation bounds across recovery", async () => {
  resetTestRoot();
  getCapabilityPluginHost().resetForTests(); getCapabilityRegistry().clear(); getCapabilityPluginHost().discover();
  const session = createSession({ title: "Web bridge budget", created_by: "test" });
  const job = bridgeJob(session);
  (job.envelope.input_payload as Record<string, unknown>).max_tool_rounds = 2;
  let desktopCalls = 0;
  const input = { job, session, allowedTools: ["browser_navigate"], assertActive() {}, onDesktopCapability: async (request: Parameters<NonNullable<Parameters<typeof createRuntimeWorkerToolBridge>[0]["onDesktopCapability"]>>[0]) => {
    desktopCalls++;
    completeConversationAction({ action: getConversationAction(session.session_id, request.action_id)!, result: { ok: true, browser_session_id: "shared-page" } });
  } };
  const bridge = createRuntimeWorkerToolBridge(input);
  const navigate = (call_id: string, url: string) => ({ call_id, tool_name: "browser_navigate", arguments: { url, mode: "isolated" } });
  assert.equal((await bridge.execute(navigate("first", "https://example.com"))).is_error, false);
  assert.equal((await bridge.execute(navigate("same-page", "https://example.com"))).content.skipped, true);
  assert.equal((await bridge.execute(navigate("second", "https://example.org"))).is_error, false);
  const resumed = createRuntimeWorkerToolBridge(input);
  const bounded = await resumed.execute(navigate("third", "https://example.net"));
  assert.equal(bounded.is_error, true);
  assert.equal(bounded.content.code, "web_research_budget_reached");
  assert.equal(desktopCalls, 2);
});

