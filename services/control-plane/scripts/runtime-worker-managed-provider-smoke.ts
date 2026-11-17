import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DispatchEnvelope } from "../src/types.js";
import type { WorkerEvidence } from "@my-mate/shared-types/runtime-protocol";

const repo = path.resolve(import.meta.dirname, "../../..");
const output = path.resolve(process.env.MY_MATE_MANAGED_SMOKE_OUTPUT || path.join(repo, "output/managed-worker-smoke", randomUUID()));
assert.equal(fs.existsSync(output), false, "Use a fresh evidence directory");
fs.mkdirSync(output, { recursive: true });
process.env.MY_MATE_DATA_DIR = path.join(output, "data");
process.env.MY_MATE_STORAGE_BACKEND = "file-json";
delete process.env.MY_MATE_SQLITE_PATH;
const sourceDb = process.env.MY_MATE_MANAGED_SMOKE_SOURCE_DB;
const connectionId = process.env.MY_MATE_MANAGED_SMOKE_CONNECTION_ID;
assert.ok(sourceDb && connectionId && /^[A-Za-z0-9._-]+$/u.test(connectionId), "Explicit source DB and connection ID are required");
const db = new DatabaseSync(sourceDb, { readOnly: true });
try {
  for (const parent of ["provider-connections", "provider-secrets"]) {
    const row = db.prepare("SELECT json_text FROM json_records WHERE parent_path=? AND name=?").get(parent, `${connectionId}.json`);
    assert.equal(typeof row?.json_text, "string", `Configured ${parent} is required`);
    const directory = path.join(process.env.MY_MATE_DATA_DIR, parent);
    fs.mkdirSync(directory, { recursive: true });
    // Only encrypted envelopes are persisted. Never export the decrypted key.
    fs.writeFileSync(path.join(directory, `${connectionId}.json`), row!.json_text as string);
  }
} finally { db.close(); }
const [{ getProviderConnection }, { getManagedProviderCredential }, { buildRuntimeWorkerJob }, { prepareExecutionNetwork }, { sourceBinding }] = await Promise.all([
  import("../src/provider-connection-store.js"), import("../src/provider-secret-store.js"),
  import("../src/runtime-protocol.js"), import("../src/execution-network.js"),
  import("../../../scripts/desktop-release-binding.mjs"),
]);
const before = sourceBinding(repo);
const connection = getProviderConnection(connectionId)!;
assert.equal(connection?.status, "active");
const credential = getManagedProviderCredential(connectionId);
assert.ok(credential, "Existing managed credential cannot be opened in this environment");
const model = process.env.MY_MATE_MANAGED_SMOKE_MODEL || connection.default_model;
assert.ok(model, "An explicit configured model is required");
assert.equal(process.env.MY_MATE_MANAGED_SMOKE_PROTOCOL, "openai-responses", "Explicitly select the Responses protocol for this native Codex test");
const image = process.env.MY_MATE_RUNTIME_WORKER_IMAGE || "my-mate-runtime-worker:0.1.0";
const endpoint = new URL(connection.base_url!);
assert.equal(endpoint.protocol, "https:");
const allowlist = `${endpoint.hostname}:${endpoint.port || 443}`;
const keyName = connection.credential_env || "OPENAI_API_KEY";
assert.match(keyName, /^[A-Z_][A-Z0-9_]{0,63}$/u);
const redact = (value: unknown) => String(value).replaceAll(credential, "[REDACTED]").replaceAll(process.env.MY_MATE_PROVIDER_SECRET_KEY || "\u0000", "[REDACTED]");
const docker = (args: string[], env = process.env) => {
  assert.equal(JSON.stringify(args).includes(credential), false, "Credential must never appear in Docker argv");
  const r = spawnSync(process.env.MY_MATE_RUNTIME_DOCKER_BIN || "docker", args, { env, encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(redact(r.stderr || r.stdout || r.error));
  return r.stdout.trim();
};
const server = net.createServer();
await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
const port = (server.address() as net.AddressInfo).port;
await new Promise<void>(resolve => server.close(() => resolve()));
const workspace = path.join(output, "workspace");
fs.mkdirSync(workspace);
const token = `token_${randomUUID().replaceAll("-", "")}`;
fs.writeFileSync(path.join(workspace, "live-acceptance-input.json"), JSON.stringify({ verification_token: token, values: [17, 25] }));
const name = `my-mate-managed-smoke-${randomUUID()}`;
const timeout = Number(process.env.MY_MATE_LIVE_TIMEOUT_MS) || 180_000;
const id = randomUUID();
const envelope: DispatchEnvelope = {
  run_id: `run-${id}`, node_run_id: `node-${id}`, template_id: "managed-worker-smoke", template_version: 1,
  workspace_id: "managed-worker-smoke", requested_by: "acceptance", node_id: "read_file", node_name: "Read random verification input", node_type: "agent_task", agent_id: null,
  runtime_agent_ref: model, agent_runtime: "codex", harness_profile: "agent-harness-v1",
  // This is a test-local protocol selection. The user's saved connection is never modified.
  provider_connection: { connection_id: connectionId, agent_runtime: "codex", provider: connection.provider, protocol: "openai-responses", base_url: connection.base_url, model, credential_source: "managed", credential_env: keyName },
  allowed_skills: [], allowed_tools: ["read", "shell"],
  registry_provenance: { agent_id_requested: null, agent_id_resolved: null, agent_status: null, agent_source: "none", runtime_agent_ref_source: "template_binding", skill_bindings: [], tool_bindings: [] },
  intent: "Use a file-reading or shell tool to read live-acceptance-input.json from the workspace. Return only <verification_token>|<sum of values> using the file contents. Do not guess the token and do not modify any file.",
  timeout_seconds: Math.ceil(timeout / 1000), parallelism_budget: 1, retry_policy: { max_attempts: 1, attempt: 1 },
  input_payload: { node_config: {} }, output_contract: { expected_artifacts: ["agent-output"] },
  trace_context: { run_id: `run-${id}`, node_run_id: `node-${id}`, requested_by: "acceptance" },
};
const job = buildRuntimeWorkerJob(envelope, { targetKind: "docker-worker" });
const serialized = JSON.stringify(job);
assert.equal(serialized.includes(credential), false);
fs.writeFileSync(path.join(output, "job.json"), serialized);
let network: Awaited<ReturnType<typeof prepareExecutionNetwork>> | undefined;
let started = false;
const report: Record<string, unknown> = { status: "failed", before, image, connection_id: connectionId, requested_model: model, protocol: "openai-responses", allowlist: [allowlist], job_secret_free: true, credential_transport: "docker_env_name", independent_server_model_attestation: false };
try {
  network = await prepareExecutionNetwork({ network: "public", publish: { host: port, container: 4040 } }, { production: true, profile: "restricted", allowlist });
  assert.ok(network.permission.firewallReady);
  const args = ["run", "-d", "--name", name, "--init", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only", "--pids-limit", "256", "--memory", "1g", "--cpus", "2",
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=128m", "--network", network.permission.dockerNetwork!, ...network.dockerArgs,
    "--mount", `type=bind,source=${workspace},target=/workspace`,
    "-e", "MY_MATE_RUNTIME_WORKER_EGRESS_MODE=firewall_allowlist", "-e", `MY_MATE_RUNTIME_WORKER_EGRESS_ALLOWLIST=${allowlist}`,
    "-e", "MY_MATE_WORKER_SPOOL_DIR=/workspace/.my-mate/worker-spool", "-e", keyName, image];
  docker(args, { ...process.env, [keyName]: credential }); started = true;
  const base = `http://127.0.0.1:${port}`;
  let healthy = false;
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) }); if (r.ok) { healthy = true; break; } } catch {}
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.ok(healthy, "Worker health did not become ready");
  const response = await fetch(`${base}/api/runtime-worker/jobs/run`, { method: "POST", headers: { "content-type": "application/json" }, body: serialized, signal: AbortSignal.timeout(timeout) });
  const body = await response.json() as { evidence?: WorkerEvidence[]; message?: string };
  const trace = redact(JSON.stringify(body, null, 2));
  fs.writeFileSync(path.join(output, "trace.json"), trace);
  assert.equal(response.status, 202, body.message || trace.slice(-2000));
  const native = (body.evidence || []).filter(item => item.source?.synthetic === false);
  const text = native.filter(item => item.kind === "model_text").map(item => item.summary).join("\n");
  assert.ok(text.includes(`${token}|42`), "The model did not return the workspace-derived random token and sum");
  const calls = native.filter(item => item.kind === "tool_call"), results = native.filter(item => item.kind === "tool_result");
  const ids = new Set(calls.map(item => item.trace?.tool_call_id).filter(Boolean));
  assert.ok(results.some(item => ids.has(item.trace?.tool_call_id)), "Missing correlated native tool evidence");
  const usage = native.find(item => item.kind === "usage")?.usage;
  assert.ok(usage && usage.availability !== "unavailable", "Native usage evidence is required");
  Object.assign(report, { status: "passed", output_verified: true, tool_calls: calls.length, tool_results: results.length, tool_correlation_verified: true, usage, trace_sha256: createHash("sha256").update(trace).digest("hex"), firewall_confirmed: true, native_sandbox: "landlock" });
} catch (error) {
  report.error = redact(error instanceof Error ? error.message : error);
  if (started) {
    try { report.worker_diagnostics = redact(docker(["logs", "--tail", "40", name])); } catch { report.worker_diagnostics = "Worker logs unavailable"; }
  }
} finally {
  if (started) {
    try { docker(["rm", "--force", name]); } catch (error) { report.cleanup_error = redact(error); report.status = "failed"; }
  }
  try { await network?.cleanup(); } catch (error) { report.cleanup_error = redact(error); report.status = "failed"; }
  report.after = sourceBinding(repo);
  if (JSON.stringify(report.after) !== JSON.stringify(before)) { report.source_changed = true; report.status = "failed"; }
  report.completed_at = new Date().toISOString();
  fs.writeFileSync(path.join(output, "result.json"), `${JSON.stringify(report, null, 2)}\n`);
}
console.log(JSON.stringify({ status: report.status, output, error: report.error || null }));
if (report.status !== "passed") process.exitCode = 1;
