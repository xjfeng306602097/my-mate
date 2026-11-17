import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..", "..", "..");
const controlPlane = path.join(import.meta.dirname, "fixtures", "runtime-worker-receipt-recovery-control-plane.ts");
const workerDaemon = path.join(root, "services", "runtime-worker", "src", "daemon.ts");

function delay(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = net.createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        server.close((error) => error ? reject(error) : resolve(typeof address === "object" && address ? address.port : 0));
      });
    });
    if (port < 19462 || port > 19466) return port;
  }
}
async function waitFor<T>(read: () => Promise<T | null | undefined>, message: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) { last = error; }
    await delay(75);
  }
  throw new Error(`${message}${last instanceof Error ? `: ${last.message}` : ""}`);
}
async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return await response.json() as T;
}
function stop(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 2_000).unref();
  });
}
function start(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, log: string[]): ChildProcess {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  child.stdout?.on("data", (chunk) => log.push(String(chunk)));
  child.stderr?.on("data", (chunk) => log.push(String(chunk)));
  return child;
}

test("accepted Runtime Worker receipt survives Control Plane replacement without replaying the primary Provider request", { timeout: 120_000 }, async () => {
  const evidenceDir = path.join(root, "tmp", "review-current");
  await mkdir(evidenceDir, { recursive: true });
  const dataDir = await mkdtemp(path.join(evidenceDir, "runtime-worker-receipt-recovery-"));
  const evidencePath = path.join(dataDir, "evidence.json");
  const controlPort = await freePort();
  const providerPort = await freePort();
  const workerPort = await freePort();
  const workerId = `receipt-worker-${randomUUID()}`;
  const runtimeWorkerSecret = `receipt-token-${randomUUID()}`;
  const workerToken = createHmac("sha256", runtimeWorkerSecret).update(workerId).digest("hex");
  const marker = `RECEIPT_PRIMARY_INTENT_${randomUUID()}`;
  const logs: string[] = [];
  const providerRequests: Array<{ path: string; body: string }> = [];
  let releaseProvider!: () => void;
  const providerRelease = new Promise<void>((resolve) => { releaseProvider = resolve; });
  let primaryObserved = false;
  let primaryReleased = false;
  const provider = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    providerRequests.push({ path: request.url || "", body });
    if ((request.url || "").includes("count_tokens")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ input_tokens: 10 }));
      return;
    }
    if (!(request.url || "").startsWith("/v1/messages")) { response.writeHead(404); response.end(); return; }
    const isPrimary = body.includes(marker);
    if (isPrimary) {
      primaryObserved = true;
      await providerRelease;
      primaryReleased = true;
    }
    const message = { id: "receipt-recovery-message", type: "message", role: "assistant", model: "claude-sonnet-4-20250514", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const [event, data] of [
      ["message_start", { type: "message_start", message }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "RECOVERED_RECEIPT_OUTPUT" } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 8 } }],
      ["message_stop", { type: "message_stop" }],
    ]) response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    response.end();
  });
  await new Promise<void>((resolve) => provider.listen(providerPort, "127.0.0.1", resolve));

  const baseEnv = {
    ...process.env,
    MY_MATE_DATA_DIR: dataDir,
    MY_MATE_STORAGE_BACKEND: "sqlite",
    MY_MATE_SQLITE_PATH: path.join(dataDir, "_storage", "control-plane.sqlite3"),
    MY_MATE_STORAGE_SQLITE_HELPER_RUNTIME: "node",
    MY_MATE_PROVIDER_SECRET_KEY: "receipt-recovery-test-secret-key-32-characters",
    MY_MATE_RUNTIME_WORKER_ACK_TIMEOUT_MS: "10000",
    MY_MATE_RUNTIME_WORKER_TOKEN: runtimeWorkerSecret,
      MY_MATE_RUNTIME_WORKER_RECONNECT_DELAY_MS: "100",
      MY_MATE_RUNTIME_WORKER_DEBUG: "1",
    MY_MATE_AGENT_SDK_TIMEOUT_MS: "60000",
    MY_MATE_AGENT_MAX_TURNS: "1",
  };
  const workerWorkspace = path.join(dataDir, "worker-workspace");
  await mkdir(path.join(workerWorkspace, "artifacts"), { recursive: true });
  const providerUrl = `http://127.0.0.1:${providerPort}`;
  const controlUrl = `http://127.0.0.1:${controlPort}`;
  let first: ChildProcess | undefined;
  let second: ChildProcess | undefined;
  let worker: ChildProcess | undefined;
  const evidence: Record<string, unknown> = {
    scope: "conversation RuntimeWorker receipt recovery; DAG reservation/generation coverage remains in targeted AgentDag tests",
    data_dir: dataDir,
    control_plane_port: controlPort,
    worker_port: workerPort,
    provider_port: providerPort,
    primary_intent_marker: marker,
  };
  try {
    first = start(process.execPath, ["--experimental-sqlite", "--import", "tsx", controlPlane, "initial", String(controlPort), workerId, workerToken, providerUrl, "", marker], path.join(root, "services", "control-plane"), baseEnv, logs);
    const initial = await waitFor(() => json<{ session_id: string }>(`${controlUrl}/state`).catch(() => null), "initial Control Plane did not start");
    worker = start(process.execPath, ["--import", "tsx", workerDaemon], path.join(root, "services", "runtime-worker"), {
      ...baseEnv,
      PORT: String(workerPort),
      MY_MATE_MANAGER_WS_URL: `ws://127.0.0.1:${controlPort}/ws/runtime-workers/${encodeURIComponent(workerId)}`,
      MY_MATE_WORKER_ID: workerId,
      MY_MATE_WORKER_TOKEN: workerToken,
      MY_MATE_WORKER_LEASE_ID: "receipt-external-lease",
      ANTHROPIC_API_KEY: "receipt-recovery-fixture-key",
      ANTHROPIC_BASE_URL: providerUrl,
      CLAUDE_CONFIG_DIR: path.join(dataDir, "worker-sdk-config"),
      MY_MATE_WORKSPACE: workerWorkspace,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
    }, logs);
    await waitFor(async () => (await json<{ worker_summary: { connected_workers: number } }>(`${controlUrl}/state`)).worker_summary.connected_workers > 0 ? true : null, "Worker did not register");
    await json(`${controlUrl}/dispatch`, { method: "POST" });
    const acceptedBefore = await waitFor(async () => {
      const state = await json<{ turn_status: string; accepted: Record<string, string> | null; runtime_job: unknown; checkpoint: unknown }>(`${controlUrl}/state`);
      return state.turn_status === "accepted" && state.accepted ? state : null;
    }, "Control Plane did not persist the accepted receipt");
    const originalReceipt = acceptedBefore.accepted;
    assert.ok(originalReceipt, "Accepted receipt must include its durable identity.");
    evidence.pids = { first_control_plane: first.pid, worker: worker.pid };
    evidence.accepted_before_restart = acceptedBefore;
    await waitFor(() => Promise.resolve(primaryObserved ? true : null), "Primary Provider request was not observed before Control Plane termination");
    first.kill("SIGKILL");
    await waitFor(() => Promise.resolve(first && (first.exitCode !== null || first.signalCode !== null) ? true : null), "original Control Plane did not stop");
    second = start(process.execPath, ["--experimental-sqlite", "--import", "tsx", controlPlane, "recover", String(controlPort), workerId, workerToken, providerUrl, initial.session_id, marker], path.join(root, "services", "control-plane"), baseEnv, logs);
    await waitFor(() => json(`${controlUrl}/state`).catch(() => null), "replacement Control Plane did not start");
    await waitFor(async () => (await json<{ worker_summary: { worker_ids: string[] } }>(`${controlUrl}/state`)).worker_summary.worker_ids.includes(workerId) ? true : null, "Worker did not reconnect to replacement Control Plane");
    releaseProvider();
    const completed = await waitFor(async () => {
      const state = await json<{ turn_status: string; accepted: Record<string, string> | null; provision_calls: number; failure: string | null; runtime_job: { status?: string } | null; checkpoint: { status?: string } | null; session_metadata: { runtime_worker_turn?: { job_id?: string; run_id?: string; node_run_id?: string } } | null; assistant_messages: Array<{ text?: string; completion_contract?: { status?: string } }> }>(`${controlUrl}/state`);
      return state.turn_status === "completed" ? state : null;
    }, "replacement Control Plane did not recover terminal Worker result", 60_000);
    const primary = providerRequests.filter((request) => request.body.includes(marker));
    assert.equal(primary.length, 1, "The accepted turn must not replay the primary Provider request.");
    assert.equal(primaryReleased, true);
    assert.deepEqual(completed.accepted, originalReceipt, "Recovered turn must retain its original receipt identity.");
    assert.equal(completed.provision_calls, 0, "Replacement Control Plane must attach to the accepted Worker job instead of provisioning a second dispatch.");
    assert.equal(completed.failure, null);
    assert.equal(completed.runtime_job?.status, "completed", "The original Runtime Worker job must reach a durable terminal status.");
    assert.equal(completed.checkpoint?.status, "completed", "The original conversation checkpoint must reach completed.");
    assert.deepEqual(completed.session_metadata?.runtime_worker_turn, {
      checkpoint_id: (completed.checkpoint as { checkpoint_id?: string } | null)?.checkpoint_id,
      job_id: originalReceipt.jobId,
      run_id: originalReceipt.runId,
      node_run_id: originalReceipt.nodeRunId,
      allowed_tools: [],
      unresolved_tool_call_ids: [],
    }, "Recovered session metadata must retain the original Worker receipt identity.");
    assert.ok(completed.assistant_messages.some((message) => message.text?.includes("RECOVERED_RECEIPT_OUTPUT") && message.completion_contract?.status === "satisfied"), "Recovery must persist one satisfied assistant completion from the Worker result.");
    evidence.pids = { first_control_plane: first.pid, replacement_control_plane: second.pid, worker: worker.pid };
    evidence.completed_after_restart = completed;
    evidence.provider_requests = {
      primary: primary.length,
      auxiliary: providerRequests.length - primary.length,
      total: providerRequests.length,
      paths: providerRequests.map((request) => request.path),
    };
    evidence.ok = true;
  } catch (error) {
    evidence.ok = false;
    evidence.error = error instanceof Error ? error.stack || error.message : String(error);
    throw new Error(`${evidence.error}\n${logs.join("")}`);
  } finally {
    releaseProvider?.();
    await Promise.all([stop(first), stop(second), stop(worker)]);
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
    evidence.logs = logs.join("");
    evidence.cleanup = { first_exit: first?.exitCode ?? null, first_signal: first?.signalCode ?? null, replacement_exit: second?.exitCode ?? null, replacement_signal: second?.signalCode ?? null, worker_exit: worker?.exitCode ?? null, worker_signal: worker?.signalCode ?? null };
    await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
  }
});
