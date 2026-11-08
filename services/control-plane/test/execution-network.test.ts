import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DATA_DIR } from "../src/config.js";
import { prepareExecutionNetwork, recoverExecutionNetworks } from "../src/execution-network.js";
import { buildExecutionPermissionContract } from "../src/execution-permission-contract.js";
import { resetTestRoot } from "./helpers.js";

const config = { profile: "restricted", production: true, allowlist: "api.example.test:443", resolveHost: async () => [{ address: "203.0.113.10", family: 4 as const }] };
function docker(failCheck = false, failCleanup = false) {
  const calls: string[][] = [];
  const execute = async (_bin: string, args: string[]) => {
    calls.push(args);
    if (args[0] === "exec" && failCheck) throw new Error("rules not ready");
    if (args[0] === "rm" && failCleanup) throw new Error("daemon disconnected");
    return { stdout: args[0] === "run" ? "abc123" : "", stderr: "" };
  };
  return { execute, calls };
}

test("restricted public execution pins DNS, checks rules, moves published ports to keeper and exposes an enforced contract", async () => {
  resetTestRoot(); const { execute, calls } = docker();
  const network = await prepareExecutionNetwork({ network: "public", publish: { host: 18080, container: 3000 }, execute }, config);
  const contract = buildExecutionPermissionContract({ ...network.permission, production: true, workspaceAccess: "scoped_write", temporaryFilesystem: "/tmp:rw", resources: { memory: "1g", cpus: "1", pids: "64" } });
  assert.equal(contract.network.effective, "firewall_allowlist");
  assert.equal(contract.network.dockerNetwork, `container:${network.keeper}`);
  assert.ok(calls[0]!.includes("127.0.0.1:18080:3000"));
  assert.equal(calls[1]![0], "exec"); assert.deepEqual(network.publicationArgs, []);
  assert.ok(!network.dockerArgs.includes("NET_ADMIN"));
  const mount = network.dockerArgs.at(-1)!;
  assert.match(fs.readFileSync(mount.slice("type=bind,source=".length).split(",target=")[0]!, "utf8"), /203.0.113.10 api.example.test/u);
  await network.cleanup(); assert.equal(fs.existsSync(path.join(DATA_DIR, "execution-networks", network.keeper!)), false);
});

test("production profile errors, missing destinations, DNS failures and cancellation launch no container", async () => {
  resetTestRoot(); const { execute, calls } = docker();
  for (const override of [{ profile: "trusted-local" }, { profile: "unknown" }, { allowlist: "" }, { resolveHost: async () => [] }]) {
    await assert.rejects(prepareExecutionNetwork({ network: "public", execute }, { ...config, ...override }));
  }
  await assert.rejects(prepareExecutionNetwork({ network: "public", execute, signal: AbortSignal.abort() }, config));
  assert.equal(calls.length, 0);
});

test("unconfirmed rules prevent workload launch and remove the owned keeper", async () => {
  resetTestRoot(); const { execute, calls } = docker(true);
  await assert.rejects(prepareExecutionNetwork({ network: "public", execute }, config), /not confirmed/u);
  assert.equal(calls.filter(call => call[0] === "run").length, 1);
  assert.ok(calls.some(call => call[0] === "rm"));
});

test("restart recovery retries failed cleanup and never removes an unlabelled container", async () => {
  resetTestRoot(); const { execute } = docker();
  const network = await prepareExecutionNetwork({ network: "public", execute }, config);
  const recordPath = path.join(DATA_DIR, "execution-networks", network.keeper!, "owner.json");
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  record.instance = "previous-process"; fs.writeFileSync(recordPath, JSON.stringify(record));
  const failed = await recoverExecutionNetworks(docker(false, true).execute);
  assert.deepEqual(failed.failed, [network.keeper]); assert.equal(fs.existsSync(recordPath), true);
  const retry = docker();
  assert.deepEqual((await recoverExecutionNetworks(retry.execute)).removed, [network.keeper]);
  assert.ok(retry.calls[0]!.includes(`label=my-mate.execution-network=${network.keeper}`));
  assert.deepEqual(retry.calls.filter(call => call[0] === "rm").map(call => call.at(-1)), [network.keeper]);
});
