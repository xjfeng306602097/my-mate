import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { ProcessOutput } from "@my-mate/execution-runtime/process-output";
import { captureProcessOutput } from "@my-mate/execution-runtime/process-output";
import { RUNTIME_DOCKER_BIN, RUNTIME_WORKER_IMAGE } from "./config.js";
import { forceRemoveDockerContainer, type DockerExec } from "./docker-container-lifecycle.js";
import { dockerSandboxCommand } from "./execution-native-sandbox.js";
import { executionOutputDirectory } from "./execution-output.js";
import { buildExecutionPermissionContract, dockerExecutionSecurityArgs } from "./execution-permission-contract.js";
import { prepareExecutionNetwork } from "./execution-network.js";

const execFileAsync = promisify(execFile);
export const SHELL_LABEL = "my-mate.runtime=workspace-shell";
export const SHELL_IDLE_TTL_MS = 15 * 60_000;
export const SHELL_MAX_LIFETIME_MS = 2 * 60 * 60_000;
export const SHELL_MAX_SESSIONS_PER_USER = 4;
const STATE_DIR = "/tmp/.my-mate-shell";

export type ShellNetwork = "none" | "public";
export interface ShellSessionOptions {
  docker?: DockerExec;
  /** Overrides process-output capture (tests). */
  capture?: (args: string[], timeoutMs: number, signal?: AbortSignal) => Promise<ProcessOutput>;
  now?: () => number;
  idleTtlMs?: number;
  maxLifetimeMs?: number;
  maxSessionsPerUser?: number;
}
export interface ShellOpenInput {
  sessionId: string;
  userId: string;
  workspaceRoot: string;
  dependencyCache: string;
  network: ShellNetwork;
  image?: string;
  signal?: AbortSignal;
}
interface ShellSession {
  key: string; sessionId: string; userId: string; container: string; network: ShellNetwork;
  createdAt: number; lastUsedAt: number; busy: Promise<unknown>; releaseNetwork: () => Promise<void>;
  shell?: "bash" | "sh";
}

/** Sourced by every exec so cwd and exported environment survive between calls. */
export function wrapShellScript(script: string): string {
  const save = `mkdir -p ${STATE_DIR}; pwd > ${STATE_DIR}/cwd; export -p > ${STATE_DIR}/env`;
  return `trap '__ms_rc=$?; ${save}; exit $__ms_rc' EXIT\n` +
    `[ -f ${STATE_DIR}/env ] && . ${STATE_DIR}/env 2>/dev/null\n` +
    `[ -f ${STATE_DIR}/cwd ] && cd "$(cat ${STATE_DIR}/cwd)" 2>/dev/null\n${script}\n`;
}

export class WorkspaceShellSessions {
  private readonly sessions = new Map<string, ShellSession>();
  private readonly docker: DockerExec;
  private readonly now: () => number;
  private readonly idleTtlMs: number;
  private readonly maxLifetimeMs: number;
  private readonly maxPerUser: number;
  private readonly captureOverride?: ShellSessionOptions["capture"];
  constructor(options: ShellSessionOptions = {}) {
    this.docker = options.docker || (execFileAsync as unknown as DockerExec);
    this.now = options.now || Date.now;
    this.idleTtlMs = options.idleTtlMs ?? SHELL_IDLE_TTL_MS;
    this.maxLifetimeMs = options.maxLifetimeMs ?? SHELL_MAX_LIFETIME_MS;
    this.maxPerUser = options.maxSessionsPerUser ?? SHELL_MAX_SESSIONS_PER_USER;
    this.captureOverride = options.capture;
  }

  get size(): number { return this.sessions.size; }
  list(): Array<{ container: string; sessionId: string; network: ShellNetwork }> {
    return [...this.sessions.values()].map(({ container, sessionId, network }) => ({ container, sessionId, network }));
  }

  private keyOf(input: ShellOpenInput): string {
    return JSON.stringify([input.sessionId, input.workspaceRoot, input.network, input.image || RUNTIME_WORKER_IMAGE]);
  }

  /** Removes expired sessions; a changed network policy is a different key, never an in-place upgrade. */
  async reap(): Promise<number> {
    let removed = 0;
    for (const session of [...this.sessions.values()]) {
      const t = this.now();
      if (t - session.lastUsedAt > this.idleTtlMs || t - session.createdAt > this.maxLifetimeMs) {
        await this.destroy(session); removed += 1;
      }
    }
    return removed;
  }

  private async destroy(session: ShellSession): Promise<void> {
    this.sessions.delete(session.key);
    try { await forceRemoveDockerContainer(this.docker, RUNTIME_DOCKER_BIN, session.container, { timeout: 15_000, windowsHide: true }); }
    finally { await session.releaseNetwork().catch(() => undefined); }
  }

  private readonly opening = new Map<string, Promise<ShellSession>>();

  async open(input: ShellOpenInput): Promise<ShellSession> {
    await this.reap();
    const key = this.keyOf(input);
    const existing = this.sessions.get(key);
    if (existing) return existing;
    const pending = this.opening.get(key) || this.create(input, key).finally(() => this.opening.delete(key));
    this.opening.set(key, pending);
    return pending;
  }

  private async create(input: ShellOpenInput, key: string): Promise<ShellSession> {
    const owned = [...this.sessions.values()].filter((s) => s.userId === input.userId);
    if (owned.length >= this.maxPerUser) {
      // Prefer evicting this conversation's own stale-policy shells before refusing.
      const stale = owned.find((s) => s.sessionId === input.sessionId);
      if (!stale) throw Object.assign(new Error("Too many open workspace shells for this user."), { code: "workspace_shell_limit" });
      await this.destroy(stale);
    }
    const image = input.image || RUNTIME_WORKER_IMAGE;
    const network = await prepareExecutionNetwork({ network: input.network, execute: this.docker, signal: input.signal });
    const launch = dockerSandboxCommand("sleep", ["infinity"]);
    const contract = buildExecutionPermissionContract({
      ...network.permission,
      production: process.env.NODE_ENV === "production",
      workspaceAccess: "scoped_write",
      nativeSandbox: launch.policy,
      temporaryFilesystem: "/tmp:rw,noexec,nosuid,size=512m",
      cacheWritable: true,
      resources: { memory: "2g", cpus: "2", pids: "512" },
    } as Parameters<typeof buildExecutionPermissionContract>[0]);
    const container = `my-mate-shell-${randomUUID()}`;
    try {
      await this.docker(RUNTIME_DOCKER_BIN, [
        "run", "-d", "--init", "--name", container, "--label", SHELL_LABEL, "--label", `my-mate.shell.session=${encodeURIComponent(input.sessionId)}`,
        ...dockerExecutionSecurityArgs(contract), ...network.dockerArgs, "--workdir", "/workspace",
        "--mount", `type=bind,source=${input.workspaceRoot},target=/workspace`,
        "--mount", `type=bind,source=${input.dependencyCache},target=/home/node/.npm`,
        "--env", "HOME=/home/node", "--env", "NODE_ENV=development",
        "--entrypoint", launch.entrypoint, image, ...launch.args,
      ], { timeout: 60_000, windowsHide: true, signal: input.signal });
    } catch (error) {
      await forceRemoveDockerContainer(this.docker, RUNTIME_DOCKER_BIN, container, { timeout: 15_000 }).catch(() => undefined);
      await network.cleanup().catch(() => undefined);
      throw error;
    }
    const t = this.now();
    const session: ShellSession = { key, sessionId: input.sessionId, userId: input.userId, container, network: input.network,
      createdAt: t, lastUsedAt: t, busy: Promise.resolve(), releaseNetwork: network.cleanup };
    this.sessions.set(key, session);
    return session;
  }

  /** Probed once per container: bash when the image ships it, else POSIX sh. */
  private async probeShell(session: ShellSession): Promise<"bash" | "sh"> {
    try {
      const result = await this.docker(RUNTIME_DOCKER_BIN, ["exec", session.container, "sh", "-c", "command -v bash"], { timeout: 15_000, windowsHide: true });
      return String(result.stdout || "").trim().endsWith("bash") ? "bash" : "sh";
    } catch { return "sh"; }
  }

  /** Runs one script/argv inside the persistent container; execs of one shell are serialized. */
  async exec(input: ShellOpenInput & { command?: string; argv?: string[]; env?: Record<string, string>; cwd?: string; timeoutSeconds?: number }): Promise<ProcessOutput & { container: string; shell?: "bash" | "sh" }> {
    const session = await this.open(input);
    const script = input.argv?.length ? input.argv.map(shellQuote).join(" ") : String(input.command || "");
    if (!script.trim()) throw Object.assign(new Error("A command or argv is required."), { code: "invalid_arguments" });
    const timeoutMs = Math.min(900, Math.max(1, input.timeoutSeconds || 120)) * 1_000;
    const run = async (): Promise<ProcessOutput & { container: string; shell?: "bash" | "sh" }> => {
      session.lastUsedAt = this.now();
      session.shell ??= await this.probeShell(session);
      const launch = session.shell === "bash"
        ? dockerSandboxCommand("bash", ["-lc", wrapShellScript(script)])
        : dockerSandboxCommand("sh", ["-c", wrapShellScript(script)]);
      const args = ["exec", ...(input.cwd ? ["--workdir", input.cwd] : [])];
      for (const [name, value] of Object.entries(input.env || {})) args.push("--env", `${name}=${value}`);
      args.push(session.container, launch.entrypoint, ...launch.args);
      try {
        const output = this.captureOverride
          ? await this.captureOverride(args, timeoutMs, input.signal)
          : await captureProcessOutput({ executable: RUNTIME_DOCKER_BIN, args, directory: executionOutputDirectory(input.sessionId),
              timeout: timeoutMs, signal: input.signal, env: { ...process.env } });
        return { ...output, container: session.container, shell: session.shell };
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        // A timeout or abort leaves an unknown process tree: drop the whole container rather than leak it.
        if (code === "ETIMEDOUT" || code === "ABORT_ERR") await this.destroy(session).catch(() => undefined);
        throw error;
      } finally { session.lastUsedAt = this.now(); }
    };
    const next = session.busy.then(run, run);
    session.busy = next.catch(() => undefined);
    return next;
  }

  async closeSession(sessionId: string): Promise<number> {
    let closed = 0;
    for (const session of [...this.sessions.values()]) {
      if (session.sessionId !== sessionId) continue;
      await session.busy.catch(() => undefined);
      await this.destroy(session); closed += 1;
    }
    return closed;
  }

  async closeAll(): Promise<void> {
    for (const session of [...this.sessions.values()]) await this.destroy(session).catch(() => undefined);
  }
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

/** Startup recovery: this process holds no sessions, so every labelled shell container is an orphan. */
export async function recoverWorkspaceShellContainers(execute: DockerExec = execFileAsync as unknown as DockerExec): Promise<{ removed: string[]; failed: string[] }> {
  const removed: string[] = []; const failed: string[] = [];
  let names: string[];
  try {
    const listed = await execute(RUNTIME_DOCKER_BIN, ["ps", "-a", "--filter", `label=${SHELL_LABEL}`, "--format", "{{.Names}}"], { timeout: 15_000, windowsHide: true });
    names = String(listed.stdout).split(/\r?\n/u).map((n) => n.trim()).filter(Boolean);
  } catch { return { removed, failed }; }
  for (const name of names) {
    try { await forceRemoveDockerContainer(execute, RUNTIME_DOCKER_BIN, name, { timeout: 15_000, windowsHide: true }); removed.push(name); }
    catch { failed.push(name); }
  }
  return { removed, failed };
}

let defaultManager: WorkspaceShellSessions | null = null;
export function getWorkspaceShellSessions(): WorkspaceShellSessions {
  return defaultManager ||= new WorkspaceShellSessions();
}
export function setWorkspaceShellSessionsForTest(manager: WorkspaceShellSessions | null): void { defaultManager = manager; }
