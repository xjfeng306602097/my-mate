import { spawn } from "node:child_process";
import { jobObjectLaunch, type JobObjectLimits } from "./windows-job-object.js";

export type IsolationMode = "native" | "job_object" | "container_required";
export type ExecutionProfile = "restricted" | "trusted-local" | "unrestricted";

/**
 * Policy for running a NATIVE host process.
 * - non-Windows: unchanged (Linux/macOS native paths keep their own guards).
 * - Windows + production or a non-trusted profile: fail closed; the caller
 *   must use Docker (Docker Desktop) or WSL instead.
 * - Windows + trusted-local development: Job Object containment.
 */
export function resolveIsolationMode(input: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {}): IsolationMode {
  const platform = input.platform || process.platform;
  const env = input.env || process.env;
  if (platform !== "win32") return "native";
  const production = env.NODE_ENV === "production";
  const profile = env.MY_MATE_EXECUTION_PROFILE || (production ? "restricted" : "trusted-local");
  return production || profile !== "trusted-local" ? "container_required" : "job_object";
}

export interface SpawnIsolatedOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxBuffer?: number;
  /** Observe decoded stdout while the isolated process is still running. */
  onStdout?: (chunk: string) => void;
  limits?: JobObjectLimits;
  mode?: IsolationMode;
  /** Trusted client binary (git): Job Object instead of fail-closed on Windows non-trusted-local. */
  clientTool?: boolean;
}
export interface SpawnIsolatedResult { code: number | null; stdout: string; stderr: string; timedOut: boolean; mode: IsolationMode }

/** Runs one native process under the isolation policy, killing its whole tree on timeout/abort. */
export function spawnIsolated(file: string, args: string[], options: SpawnIsolatedOptions = {}): Promise<SpawnIsolatedResult> {
  let mode = options.mode || resolveIsolationMode();
  if (mode === "container_required" && options.clientTool) mode = "job_object";
  if (mode === "container_required") {
    return Promise.reject(Object.assign(new Error("Native process execution is disabled on Windows outside the trusted-local profile; run it in Docker or WSL."), { code: "native_isolation_unavailable" }));
  }
  const launch = mode === "job_object" ? jobObjectLaunch(file, args, options.limits) : null;
  return new Promise((resolve, reject) => {
    const child = spawn(launch ? launch.executable : file, launch ? launch.args : args, {
      cwd: options.cwd, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      env: { ...(options.env || process.env), ...(launch?.env || {}) },
    });
    const max = options.maxBuffer ?? 8 * 1024 * 1024;
    let stdout = ""; let stderr = ""; let timedOut = false;
    let stdoutBytes = 0;
    let stdoutError: { cause: unknown } | undefined;
    const kill = () => { child.kill(); };
    const timer = options.timeoutMs ? setTimeout(() => { timedOut = true; kill(); }, options.timeoutMs) : null;
    const onAbort = () => kill();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) kill();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < max) stdout += chunk;
      if (stdoutError || timedOut || options.signal?.aborted || !options.onStdout) return;
      try {
        stdoutBytes += Buffer.byteLength(chunk, "utf8");
        if (stdoutBytes > max) throw Object.assign(new Error("Isolated process exceeded its stdout limit."), { code: "native_output_limit" });
        options.onStdout(chunk);
      } catch (cause) {
        stdoutError = { cause };
        kill();
      }
    });
    child.stderr.on("data", (c: Buffer) => { if (stderr.length < max) stderr += c.toString("utf8"); });
    child.once("error", (error) => { if (timer) clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (stdoutError) reject(stdoutError.cause);
      else resolve({ code, stdout, stderr, timedOut, mode });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? "");
  });
}

export interface NativeLaunch { command: string; args: string[]; env: Record<string, string>; mode: IsolationMode }

/**
 * Wraps a launch for APIs that spawn the process themselves (MCP stdio transports).
 * `clientTool` marks trusted client binaries (git): on Windows outside trusted-local
 * they still run in a Job Object rather than failing closed. Everything else fails closed.
 */
export function wrapNativeLaunch(command: string, args: string[], options: { clientTool?: boolean; limits?: JobObjectLimits; mode?: IsolationMode } = {}): NativeLaunch {
  let mode = options.mode || resolveIsolationMode();
  if (mode === "container_required" && options.clientTool) mode = "job_object";
  if (mode === "container_required") {
    throw Object.assign(new Error("Native process execution is disabled on Windows outside the trusted-local profile; run it in Docker or WSL."), { code: "native_isolation_unavailable" });
  }
  if (mode === "native") return { command, args, env: {}, mode };
  const launch = jobObjectLaunch(command, args, options.limits);
  return { command: launch.executable, args: launch.args, env: launch.env, mode };
}
