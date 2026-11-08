import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { DATA_DIR, RUNTIME_DOCKER_BIN, RUNTIME_WORKER_FIREWALL_KEEPER_IMAGE } from "./config.js";
import { forceRemoveDockerContainer, type DockerExec } from "./docker-container-lifecycle.js";
import { resolveRuntimeWorkerFirewallTargets, runtimeWorkerFirewallTargetsEnv, runtimeWorkerPinnedHosts, type RuntimeWorkerFirewallResolver } from "./runtime-worker-firewall-keeper.js";
import { writeJsonAtomic } from "./utils.js";

const executeDefault = promisify(execFile) as DockerExec;
const instance = randomUUID();
const options = { timeout: 15_000, windowsHide: true, maxBuffer: 256 * 1024 };
const root = () => path.join(DATA_DIR, "execution-networks");
const keeperPattern = /^my-mate-exec-egress-[a-f0-9-]{36}$/u;

function error(message: string, code = "execution_network_unavailable"): Error { return Object.assign(new Error(message), { code }); }

export interface PreparedExecutionNetwork {
  keeper?: string;
  permission: { network: "none" | "public"; dockerNetwork?: string; firewallReady?: boolean; egressAllowlist?: string[] };
  dockerArgs: string[];
  publicationArgs: string[];
  cleanup(): Promise<void>;
}

/** Removes only containers bearing this generated namespace's ownership label. */
async function removeNetwork(keeper: string, execute: DockerExec): Promise<string[]> {
  if (!keeperPattern.test(keeper)) throw error("Invalid execution namespace owner.");
  const inventory = await execute(RUNTIME_DOCKER_BIN, ["ps", "-aq", "--filter", `label=my-mate.execution-network=${keeper}`], options);
  const containers = inventory.stdout.trim().split(/\s+/u).filter(Boolean);
  if (containers.some(id => !/^[a-f0-9]{12,64}$/u.test(id))) throw error("Invalid owned container inventory.");
  for (const id of containers) await forceRemoveDockerContainer(execute, RUNTIME_DOCKER_BIN, id, options);
  await forceRemoveDockerContainer(execute, RUNTIME_DOCKER_BIN, keeper, options);
  // The directory is derived only from the validated generated name, never a record-supplied path.
  fs.rmSync(path.join(root(), keeper), { recursive: true, force: true });
  return containers;
}

export async function releaseExecutionNetwork(keeper: string | undefined, execute: DockerExec = executeDefault): Promise<void> {
  if (keeper) await removeNetwork(keeper, execute);
}

/** Reclaims interrupted short tasks and services before accepting new work. */
export async function recoverExecutionNetworks(execute: DockerExec = executeDefault): Promise<{ removed: string[]; failed: string[] }> {
  const result: { removed: string[]; failed: string[] } = { removed: [], failed: [] };
  if (!fs.existsSync(root())) return result;
  for (const keeper of fs.readdirSync(root()).filter(name => keeperPattern.test(name))) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(root(), keeper, "owner.json"), "utf8")) as { instance?: string };
      if (record.instance === instance) continue;
      await removeNetwork(keeper, execute);
      result.removed.push(keeper);
    } catch { result.failed.push(keeper); }
  }
  return result;
}

/** Public permissions share a confirmed firewall namespace; the workload never gets NET_ADMIN. */
export async function prepareExecutionNetwork(input: {
  network: "none" | "public";
  publish?: { host: number; container: number };
  signal?: AbortSignal;
  execute?: DockerExec;
}, config: { profile?: string; allowlist?: string; production?: boolean; resolveHost?: RuntimeWorkerFirewallResolver } = {}): Promise<PreparedExecutionNetwork> {
  const publicationArgs = input.publish ? ["-p", `127.0.0.1:${input.publish.host}:${input.publish.container}`] : [];
  const simple: PreparedExecutionNetwork = { permission: { network: input.network }, dockerArgs: [], publicationArgs, cleanup: async () => {} };
  if (input.network === "none") return simple;
  input.signal?.throwIfAborted();
  const production = config.production ?? process.env.NODE_ENV === "production";
  const profile = config.profile ?? process.env.MY_MATE_EXECUTION_PROFILE ?? (production ? "restricted" : "trusted-local");
  if (!["restricted", "trusted-local", "unrestricted"].includes(profile)) throw error("Unknown execution permission profile.", "execution_profile_invalid");
  if (profile === "trusted-local" && production) throw error("The trusted-local profile is unavailable in production.", "execution_profile_unsafe");
  if (profile !== "restricted") {
    if (profile === "unrestricted" && (process.env.MY_MATE_EXECUTION_ALLOW_UNRESTRICTED_EGRESS !== "1" || !process.env.MY_MATE_EXECUTION_UNRESTRICTED_EGRESS_REASON?.trim())) throw error("Unrestricted execution requires explicit acknowledgement and an audit reason.", "unrestricted_egress_not_authorized");
    return simple;
  }
  const allowlist = [...new Set((config.allowlist ?? process.env.MY_MATE_EXECUTION_EGRESS_ALLOWLIST ?? "").split(/[\s,]+/u).filter(Boolean))];
  if (!allowlist.length) throw error("Restricted public execution requires MY_MATE_EXECUTION_EGRESS_ALLOWLIST with exact host:port destinations.");
  const targets = await resolveRuntimeWorkerFirewallTargets({ allowlist, resolveHost: config.resolveHost });
  const keeper = `my-mate-exec-egress-${randomUUID()}`;
  const directory = path.join(root(), keeper);
  fs.mkdirSync(directory, { recursive: true });
  const hosts = path.join(directory, "hosts");
  fs.writeFileSync(hosts, runtimeWorkerPinnedHosts(targets), { mode: 0o644 });
  writeJsonAtomic(path.join(directory, "owner.json"), { instance, keeper, created_at: new Date().toISOString(), profile, allowlist });
  const execute = input.execute || executeDefault;
  const cleanup = async () => {
    try { await removeNetwork(keeper, execute); }
    catch (cause) { throw Object.assign(error("Execution namespace cleanup could not be confirmed.", "execution_network_cleanup_failed"), { cause }); }
  };
  try {
    input.signal?.throwIfAborted();
    await execute(RUNTIME_DOCKER_BIN, ["run", "-d", "--name", keeper, "--label", "my-mate.runtime=execution-egress", "--cap-drop", "ALL", "--cap-add", "NET_ADMIN", "--security-opt", "no-new-privileges", "--user", "root", "--read-only", "--network", "bridge", ...publicationArgs, "-e", `MY_MATE_EGRESS_TCP_TARGETS=${runtimeWorkerFirewallTargetsEnv(targets)}`, "--entrypoint", "/usr/local/bin/runtime-worker-egress-enforcer", RUNTIME_WORKER_FIREWALL_KEEPER_IMAGE], { ...options, signal: input.signal });
    let confirmed = false;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      input.signal?.throwIfAborted();
      try {
        await execute(RUNTIME_DOCKER_BIN, ["exec", keeper, "/usr/local/bin/runtime-worker-egress-enforcer-check"], { ...options, signal: input.signal });
        confirmed = true; break;
      } catch { if (attempt < 19) await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    if (!confirmed) throw error("Execution firewall rules were not confirmed; the workload was not started.");
    input.signal?.throwIfAborted();
    return {
      keeper,
      permission: { network: "public", firewallReady: true, dockerNetwork: `container:${keeper}`, egressAllowlist: allowlist },
      dockerArgs: ["--label", `my-mate.execution-network=${keeper}`, "--mount", `type=bind,source=${hosts},target=/etc/hosts,readonly`],
      publicationArgs: [], cleanup,
    };
  } catch (cause) {
    try { await cleanup(); } catch (cleanupError) { throw new AggregateError([cause, cleanupError], "Execution firewall setup and cleanup failed."); }
    throw cause;
  }
}
