import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RuntimeWorkerHub } from "../src/runtime-worker-hub.js";
import type { RuntimeWorkerRecord } from "../src/runtime/runtime-worker-store.js";
import { buildRuntimeWorkerJob } from "../src/runtime-protocol.js";
import type { DispatchEnvelope } from "../src/types.js";

const image = process.env.MY_MATE_RUNTIME_WORKER_IMAGE || "my-mate-runtime-worker:0.1.0";
const suffix = `${process.pid}-${Date.now()}`;
const network = `my-mate-provisioner-firewall-${suffix}`;
const manager = `my-mate-provisioner-manager-${suffix}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-provisioner-firewall-"));
process.env.MY_MATE_DATA_DIR = dataDir;

interface SmokeWorkerHub {
  expectWorker(input: {
    workerId: string;
    token: string;
    metadata?: Record<string, unknown>;
    expectedAt?: string;
  }): RuntimeWorkerRecord;
  waitForWorker(workerId: string, timeoutMs: number): Promise<RuntimeWorkerRecord>;
  releaseWorker(workerId: string, reason: string): void;
}

function docker(args: string[], expectSuccess: boolean | null = true): string {
  const result = spawnSync("docker", args, { encoding: "utf8", windowsHide: true });
  const output = `${result.stdout || ""}${result.stderr || ""}`.trim();
  if (expectSuccess === true && result.status !== 0) throw new Error(`docker ${args.join(" ")} failed: ${output}`);
  if (expectSuccess === false && result.status === 0) throw new Error(`docker ${args.join(" ")} unexpectedly succeeded: ${output}`);
  return output;
}

function absent(kind: "container" | "network", name: string): void {
  const output = docker([kind, "inspect", name], false);
  if (!/\b(?:no such|not found)\b/iu.test(output)) {
    throw new Error(`docker ${kind} inspect ${name} failed for a reason other than absence: ${output}`);
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForManagerConnection(): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (docker(["logs", manager], true).includes("worker-connected")) return;
    await wait(100);
  }
  throw new Error("Provisioned worker did not reach the firewall-pinned Manager WebSocket.");
}

function workerRecord(workerId: string): RuntimeWorkerRecord {
  const now = new Date().toISOString();
  return {
    worker_id: workerId,
    status: "connected",
    version: "smoke",
    capabilities: [],
    supported_harnesses: ["codex"],
    active_job_id: null,
    expected_at: null,
    registered_at: now,
    last_heartbeat_at: now,
    disconnected_at: null,
    released_at: null,
    metadata: {},
  };
}

function buildSmokeJob() {
  const envelope: DispatchEnvelope = {
    run_id: `run-firewall-provisioner-${suffix}`,
    node_run_id: `node-firewall-provisioner-${suffix}`,
    template_id: "runtime-worker-firewall-smoke",
    template_version: 1,
    workspace_id: "runtime-worker-firewall-smoke",
    requested_by: "runtime-worker-firewall-smoke",
    intent: "Verify DockerWorkerProvisioner firewall namespace wiring.",
    node_id: "runtime_worker_firewall_smoke",
    node_name: "Runtime Worker Firewall Smoke",
    node_type: "agent_task",
    agent_id: "runtime-worker-firewall-smoke",
    runtime_agent_ref: "runtime-worker-firewall-smoke",
    agent_runtime: "codex",
    harness_profile: null,
    allowed_skills: [],
    allowed_tools: [],
    registry_provenance: {
      agent_id_requested: "runtime-worker-firewall-smoke",
      agent_id_resolved: "runtime-worker-firewall-smoke",
      agent_status: "active",
      agent_source: "registry",
      runtime_agent_ref_source: "registry",
      skill_bindings: [],
      tool_bindings: [],
    },
    timeout_seconds: 60,
    parallelism_budget: 1,
    retry_policy: { max_attempts: 1, attempt: 1 },
    input_payload: { node_config: { image } },
    output_contract: {},
    trace_context: {
      run_id: `run-firewall-provisioner-${suffix}`,
      node_run_id: `node-firewall-provisioner-${suffix}`,
      requested_by: "runtime-worker-firewall-smoke",
    },
  };
  return buildRuntimeWorkerJob(envelope, {
    jobId: `job-firewall-provisioner-${suffix}`,
    targetKind: "docker-worker",
  });
}

async function main(): Promise<void> {
  const { DockerWorkerProvisioner, buildWorkerProvisionRequest } = await import("../src/node-provisioner.js");
  let containerName = "";
  let keeperName = "";
  const workerHub: SmokeWorkerHub = {
    expectWorker(input) {
      return workerRecord(input.workerId);
    },
    async waitForWorker(workerId, _timeoutMs) {
      await waitForManagerConnection();
      return workerRecord(workerId);
    },
    releaseWorker() {},
  };
  try {
    docker(["image", "inspect", image]);
    docker(["network", "create", network]);
    docker([
      "run", "-d", "--rm", "--name", manager, "--network", network, "--network-alias", "manager.smoke.test",
      "--entrypoint", "node", image,
      "-e", "const{WebSocketServer}=require('ws');new WebSocketServer({port:4010}).on('connection',()=>console.log('worker-connected'));setInterval(()=>{},1e6)",
    ]);
    await wait(500);
    const managerIp = docker(["inspect", "--format", "{{range.NetworkSettings.Networks}}{{.IPAddress}}{{end}}", manager]);
    if (!/^\d+\.\d+\.\d+\.\d+$/u.test(managerIp)) throw new Error(`Manager did not receive an IPv4 address: ${managerIp}`);

    const provisioner = new DockerWorkerProvisioner(workerHub as unknown as RuntimeWorkerHub, {
      image,
      firewallKeeperImage: image,
      network,
      egressMode: "firewall_allowlist",
      egressAllowlist: ["manager.smoke.test:4010"],
      resolveFirewallHost: async (host: string) => {
        if (host !== "manager.smoke.test") throw new Error(`Unexpected firewall host: ${host}`);
        return [{ address: managerIp, family: 4 }];
      },
      registerTimeoutMs: 20_000,
      healthTimeoutMs: 20_000,
    });
    const provisioned = await provisioner.provisionWorker(buildWorkerProvisionRequest({
      requestId: `request-firewall-provisioner-${suffix}`,
      job: buildSmokeJob(),
      managerBaseUrl: "http://manager.smoke.test:4010",
    }));
    if (provisioned.status !== "ready") throw new Error(`Provisioner did not return ready: ${JSON.stringify(provisioned)}`);
    containerName = String(provisioned.lease.metadata.container_name || "");
    keeperName = String(provisioned.lease.metadata.firewall_keeper_name || "");
    const keeperId = String(provisioned.lease.metadata.firewall_keeper_id || "");
    if (!containerName || !keeperName || !keeperId) throw new Error("Provisioner lease did not retain firewall resource ownership.");
    const networkMode = docker(["inspect", "--format", "{{.HostConfig.NetworkMode}}", containerName]);
    if (networkMode !== `container:${keeperName}` && networkMode !== `container:${keeperId}`) throw new Error(`Worker did not join keeper namespace: ${networkMode}`);
    const cleanup = await provisioner.releaseWorker(provisioned.lease, "smoke_complete");
    if (cleanup.status !== "succeeded") throw new Error(`Provisioner cleanup failed: ${cleanup.error || "unknown error"}`);
    absent("container", containerName);
    absent("container", keeperName);
    console.log(JSON.stringify({
      status: "passed",
      image,
      manager_websocket_reached: true,
      worker_network_mode: networkMode,
      cleanup: "worker_and_keeper_removed",
    }, null, 2));
  } finally {
    for (const name of [containerName, keeperName, manager]) if (name) docker(["rm", "-f", name], null);
    docker(["network", "rm", network], null);
    for (const name of [containerName, keeperName, manager]) if (name) absent("container", name);
    absent("network", network);
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // node:sqlite keeps the process-local database handle open until exit.
    }
  }
}

void main();
