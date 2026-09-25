import assert from "node:assert/strict";
import test from "node:test";
import { runDockerWorkerRegistrationProbe } from "../src/diagnostics/docker-probe.js";
import type { DoctorCommandRunner, DoctorWorkerHub } from "../src/diagnostics/types.js";

test("Docker Worker registration probe allowlists only its Manager without enabling unrestricted egress", async () => {
  const calls: string[][] = [];
  const runner: DoctorCommandRunner = async (_command, args) => {
    calls.push(args);
    return { exitCode: 0, stdout: "container-id", stderr: "" };
  };
  const workerHub: DoctorWorkerHub = {
    expectWorker() {},
    async waitForWorker() { return {}; },
    releaseWorker() {},
  };

  await runDockerWorkerRegistrationProbe({
    runner,
    dockerBin: "docker",
    image: "my-mate-runtime-worker:test",
    publicBaseUrl: "http://127.0.0.1:4010",
    workerHub,
  });

  const run = calls.find((args) => args[0] === "run");
  assert.ok(run);
  assert.ok(run.includes("--add-host"));
  assert.ok(run.includes("host.docker.internal:host-gateway"));
  assert.ok(run.includes("MY_MATE_RUNTIME_WORKER_EGRESS_MODE=allowlist"));
  assert.ok(run.includes("MY_MATE_RUNTIME_WORKER_EGRESS_ALLOWLIST=host.docker.internal:4010"));
  assert.ok(run.includes("MY_MATE_RUNTIME_WORKER_MANAGER_PORT=4010"));
  assert.ok(run.includes("MY_MATE_RUNTIME_WORKER_ALLOW_UNRESTRICTED_EGRESS=0"));
  assert.equal(run.some((argument) => argument.includes("ALLOW_UNRESTRICTED_EGRESS=1")), false);
});
