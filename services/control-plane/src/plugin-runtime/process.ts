import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import { wrapNativeLaunch } from "../spawn-isolated.js";
import { PLUGIN_RUNNER_SOURCE } from "./runner-source.js";
import {
  PluginRpcError, permissionFlagName, scrubbedPluginEnv,
  type PluginProcessOptions, type PluginProcessState,
} from "./types.js";

export { PluginRpcError, permissionFlagName, scrubbedPluginEnv } from "./types.js";
export type { PluginProcessOptions, PluginProcessState } from "./types.js";

interface Pending { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
interface Msg { id?: string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code: number; message: string } }

export class PluginProcess {
  state: PluginProcessState = "idle";
  crashes = 0;
  nextStartAt = 0;
  lastError: string | null = null;
  sandboxed = false;
  private child: ChildProcessWithoutNullStreams | null = null;
  private starting: Promise<void> | null = null;
  private pending = new Map<string, Pending>();
  private activeInvocations = 0;
  private seq = 0;
  private buf = "";
  constructor(private readonly o: PluginProcessOptions) {}

  private get max() { return this.o.maxMessageBytes ?? 1024 * 1024; }
  private audit(n: string) { this.o.audit?.(`[plugin ${this.o.pluginId}] ${n}`); }

  private buildArgs(): string[] {
    const args: string[] = [];
    const flag = permissionFlagName();
    fs.mkdirSync(this.o.dataDir, { recursive: true });
    if (flag) {
      args.push(flag, `--allow-fs-read=${this.o.pluginDir}`, `--allow-fs-write=${this.o.dataDir}`);
      this.sandboxed = true;
      this.audit("node permission model enabled: fs read limited to plugin dir, write limited to data dir, no child_process/worker");
    } else {
      this.sandboxed = false;
      this.audit("node permission model unavailable; third-party plugin launch refused");
      throw new PluginRpcError("plugin_isolation_unavailable", "Third-party plugins require Node filesystem permissions.");
    }
    return [...args, "-e", PLUGIN_RUNNER_SOURCE];
  }

  private async start(): Promise<void> {
    const launch = wrapNativeLaunch(process.execPath, this.buildArgs());
    const env = { ...scrubbedPluginEnv(this.o.envAllowlist), MY_MATE_PLUGIN_MAX_MESSAGE_BYTES: String(this.max),
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}), ...launch.env };
    const child = spawn(launch.command, launch.args, { cwd: this.o.dataDir, env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child; this.buf = ""; this.state = "degraded";
    child.stdin.on("error", () => undefined);
    child.stderr.on("data", () => undefined);
    child.stdout.on("data", (c: Buffer) => this.onData(child, c));
    child.once("exit", () => this.onExit(child));
    child.once("error", () => this.onExit(child));
    try {
      await this.rpc("initialize", { plugin_dir: this.o.pluginDir, entrypoint: this.o.entrypoint, manifest: this.o.manifest, granted_capabilities: this.o.grantedCapabilities }, 15000);
    } catch (error) {
      this.lastError = (error as Error).message;
      this.kill(child);
      throw error;
    }
    this.state = "running";
  }

  private onData(child: ChildProcessWithoutNullStreams, chunk: Buffer) {
    if (child !== this.child) return;
    this.buf += chunk.toString("utf8");
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
      if (Buffer.byteLength(line) > this.max) return this.violation(child);
      if (line.trim()) this.onLine(line);
    }
    if (Buffer.byteLength(this.buf) > this.max) this.violation(child);
  }

  private violation(child: ChildProcessWithoutNullStreams) {
    this.lastError = "plugin message exceeded size limit";
    this.audit(this.lastError);
    this.kill(child);
  }

  private onLine(line: string) {
    let msg: Msg;
    try { msg = JSON.parse(line) as Msg; } catch { return; }
    if (msg.method && msg.id !== undefined) { void this.hostCall(msg.id, msg.method, msg.params || {}); return; }
    const p = msg.id === undefined ? undefined : this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id as string); clearTimeout(p.timer);
    if (msg.error) p.reject(new PluginRpcError("plugin_error", msg.error.message)); else p.resolve(msg.result);
  }

  private async hostCall(id: string, method: string, params: Record<string, unknown>) {
    const name = method.replace(/^host\./, "");
    const handler = this.o.hostHandlers?.[name];
    const reply = (m: object) => { try { this.child?.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, ...m }) + "\n"); } catch { /* gone */ } };
    if (!handler) return reply({ error: { code: -32003, message: `host method ${name} is not permitted` } });
    try { reply({ result: (await handler(params)) ?? {} }); } catch (e) { reply({ error: { code: -32000, message: (e as Error).message } }); }
  }

  private kill(child: ChildProcessWithoutNullStreams | null) {
    try { child?.kill("SIGKILL"); } catch { /* already dead */ }
  }

  private onExit(child: ChildProcessWithoutNullStreams) {
    if (child !== this.child) return;
    this.child = null;
    const expected = this.state === "idle";
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new PluginRpcError("plugin_crashed", "plugin process exited")); }
    this.pending.clear();
    if (expected) return;
    this.crashes += 1;
    if (this.crashes >= (this.o.maxCrashes ?? 3)) {
      this.state = "circuit_open";
      this.audit(`circuit open after ${this.crashes} crashes`);
    } else {
      this.state = "degraded";
      this.nextStartAt = Date.now() + (this.o.backoffBaseMs ?? 500) * 2 ** (this.crashes - 1);
      this.audit(`degraded; restart after backoff (crash ${this.crashes})`);
    }
  }

  private rpc(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    const child = this.child;
    if (!child) return Promise.reject(new PluginRpcError("plugin_unavailable", "plugin process is not running"));
    const id = `r${++this.seq}`;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    if (Buffer.byteLength(line) > this.max) return Promise.reject(new PluginRpcError("message_too_large", "request exceeds plugin message size limit"));
    return new Promise((resolve, reject) => {
      const t = timeoutMs ?? this.o.requestTimeoutMs ?? 30000;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new PluginRpcError("timeout", `plugin request timed out after ${t}ms`));
        this.kill(child);
      }, t);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(line + "\n");
    });
  }

  async ensureStarted(): Promise<void> {
    if (this.state === "circuit_open") throw new PluginRpcError("circuit_open", `plugin ${this.o.pluginId} disabled after repeated crashes`);
    if (this.state === "running" && this.child) return;
    if (this.state === "degraded" && !this.starting && Date.now() < this.nextStartAt) throw new PluginRpcError("plugin_degraded", `plugin ${this.o.pluginId} restarting after crash`);
    this.starting ??= this.start().finally(() => { this.starting = null; });
    await this.starting;
  }

  async invoke(capabilityId: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.o.grantedCapabilities.includes(capabilityId)) throw new PluginRpcError("not_granted", `capability ${capabilityId} not granted`);
    if (this.activeInvocations >= (this.o.maxConcurrency ?? 4)) throw new PluginRpcError("busy", "plugin concurrency limit reached");
    this.activeInvocations += 1;
    try {
      await this.ensureStarted();
      return (await this.rpc("invoke", { capability_id: capabilityId, input })) as Record<string, unknown>;
    } finally { this.activeInvocations -= 1; }
  }

  async shutdown(): Promise<void> {
    const child = this.child;
    this.state = "idle";
    if (!child) return;
    try { await this.rpc("shutdown", {}, 1000); } catch { /* force below */ }
    this.kill(child);
  }
}
