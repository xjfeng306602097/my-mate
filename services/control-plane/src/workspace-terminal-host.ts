import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProcessOutput } from "@my-mate/execution-runtime/process-output";
import { spawnIsolated } from "./spawn-isolated.js";
import type { ShellNetwork } from "./workspace-shell-sessions.js";

export const DEFAULT_TERMINAL_MAX_HISTORY = 100;
export const DEFAULT_TERMINAL_MAX_OUTPUT_CHARS = 64_000;
export const DEFAULT_TERMINAL_TIMEOUT_SECONDS = 30;
export const MAX_TERMINAL_TIMEOUT_SECONDS = 300;

export class WorkspaceTerminalError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = "WorkspaceTerminalError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface TerminalEntry {
  entry_id: string;
  command: string;
  cwd: string;
  stdout: string;
  stderr: string;
  exit_code: number | null;
  timed_out: boolean;
  duration_ms: number;
  truncated: boolean;
  executed_at: string;
}

export interface TerminalSessionSnapshot {
  session_id: string;
  cwd: string;
  running: boolean;
  workspace_available: boolean;
  entries: TerminalEntry[];
}

export interface LocalTerminalCommandInput {
  command: string;
  cwd: string;
  workspaceRoot: string;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  maxOutputChars: number;
}

export interface LocalTerminalCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

export type LocalTerminalRunner = (input: LocalTerminalCommandInput) => Promise<LocalTerminalCommandResult>;

export interface DockerTerminalShellAdapter {
  exec(input: {
    sessionId: string;
    userId: string;
    workspaceRoot: string;
    dependencyCache: string;
    network: ShellNetwork;
    command: string;
    cwd?: string;
    timeoutSeconds?: number;
    signal?: AbortSignal;
  }): Promise<ProcessOutput & { exitCode?: number | null; timedOut?: boolean }>;
  closeSession(sessionId: string): Promise<number>;
}

export interface WorkspaceTerminalHostOptions {
  dockerShell?: DockerTerminalShellAdapter | null;
  dockerEnabled?: () => boolean;
  dependencyCacheDir?: string;
  dockerNetwork?: ShellNetwork;
  localRunner?: LocalTerminalRunner;
  env?: () => NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => number;
  maxHistoryEntries?: number;
  maxOutputChars?: number;
  defaultTimeoutSeconds?: number;
  maxTimeoutSeconds?: number;
}

export interface WorkspaceTerminalExecInput {
  sessionId: string;
  workspaceRoot: string;
  command: string;
  timeoutSeconds?: number;
  userId?: string;
  signal?: AbortSignal;
}

interface SessionTerminalState {
  sessionId: string;
  workspaceRoot: string;
  cwd: string;
  previousCwd: string;
  running: boolean;
  history: TerminalEntry[];
  queue: Promise<unknown>;
  activeAbort: AbortController | null;
}

interface ExecErrorShape {
  code?: unknown;
  exitCode?: unknown;
  killed?: unknown;
  signal?: unknown;
  stdout?: unknown;
  stderr?: unknown;
  message?: unknown;
}

function asExecError(error: unknown): ExecErrorShape {
  return error && typeof error === "object" ? (error as ExecErrorShape) : {};
}

function normalizePathForContainment(targetPath: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? targetPath.toLowerCase() : targetPath;
}

function isWithinRoot(root: string, candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  const normalizedRoot = normalizePathForContainment(root, platform);
  const normalizedCandidate = normalizePathForContainment(candidate, platform);
  const relative = path.relative(normalizedRoot, normalizedCandidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function canonicalizeDirectory(dirPath: string, missingCode: string, notDirCode: string): string {
  const resolved = path.resolve(dirPath);
  if (!fs.existsSync(resolved)) {
    throw new WorkspaceTerminalError(missingCode, `Directory does not exist: ${dirPath}`, 409);
  }
  const real = fs.realpathSync(resolved);
  if (!fs.statSync(real).isDirectory()) {
    throw new WorkspaceTerminalError(notDirCode, `Path is not a directory: ${dirPath}`, 409);
  }
  return real;
}

/**
 * Truncates terminal output safely to at most `maxChars` characters.
 */
export function truncateTerminalOutput(
  text: string,
  maxChars: number = DEFAULT_TERMINAL_MAX_OUTPUT_CHARS,
): { text: string; truncated: boolean } {
  const raw = String(text ?? "");
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.trunc(maxChars)) : DEFAULT_TERMINAL_MAX_OUTPUT_CHARS;
  if (raw.length <= limit) {
    return { text: raw, truncated: false };
  }
  if (limit === 0) {
    return { text: "", truncated: true };
  }
  const notice = `\n... [output truncated at ${limit} characters]`;
  if (limit <= notice.length) {
    return { text: raw.slice(0, limit), truncated: true };
  }
  return {
    text: `${raw.slice(0, limit - notice.length)}${notice}`,
    truncated: true,
  };
}

/**
 * Resolves a terminal `cd` target strictly inside `workspaceRoot`, rejecting `..` traversal
 * and symlink escapes outside the authorized workspace boundary.
 */
export function resolveTerminalCwd(workspaceRoot: string, currentCwd: string, targetDir: string): string {
  const canonicalRoot = canonicalizeDirectory(
    workspaceRoot,
    "workspace_unavailable",
    "workspace_not_directory",
  );

  const canonicalCurrent = currentCwd
    ? canonicalizeDirectory(currentCwd, "terminal_cwd_not_found", "terminal_cwd_not_directory")
    : canonicalRoot;

  if (!isWithinRoot(canonicalRoot, canonicalCurrent)) {
    throw new WorkspaceTerminalError(
      "terminal_cwd_outside_workspace",
      "Current terminal directory is outside the authorized workspace root.",
      403,
    );
  }

  let normalizedTarget = String(targetDir ?? "").trim();
  if (/^\/d\s+/iu.test(normalizedTarget)) {
    normalizedTarget = normalizedTarget.replace(/^\/d\s+/iu, "").trim();
  }
  normalizedTarget = stripOuterQuotes(normalizedTarget);

  if (!normalizedTarget || normalizedTarget === "~") {
    return canonicalRoot;
  }

  const lexicalCandidate = path.resolve(canonicalCurrent, normalizedTarget);
  if (!isWithinRoot(canonicalRoot, lexicalCandidate)) {
    throw new WorkspaceTerminalError(
      "terminal_cwd_outside_workspace",
      "Cannot change directory outside the authorized workspace root.",
      403,
    );
  }

  if (!fs.existsSync(lexicalCandidate)) {
    throw new WorkspaceTerminalError(
      "terminal_cwd_not_found",
      `Directory does not exist: ${normalizedTarget}`,
      400,
    );
  }

  const realCandidate = fs.realpathSync(lexicalCandidate);
  if (!isWithinRoot(canonicalRoot, realCandidate)) {
    throw new WorkspaceTerminalError(
      "terminal_cwd_outside_workspace",
      "Cannot follow symlink outside the authorized workspace root.",
      403,
    );
  }

  if (!fs.statSync(realCandidate).isDirectory()) {
    throw new WorkspaceTerminalError(
      "terminal_cwd_not_directory",
      `Not a directory: ${normalizedTarget}`,
      400,
    );
  }

  return realCandidate;
}

/**
 * Local native execution is permitted ONLY outside production and inside the `trusted-local` profile.
 * In `NODE_ENV=production` or any non-`trusted-local` profile, callers must use a Docker workspace shell.
 */
export function isLocalTerminalExecutionAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const production = env.NODE_ENV === "production";
  const profile = env.MY_MATE_EXECUTION_PROFILE || (production ? "restricted" : "trusted-local");
  return !production && profile === "trusted-local";
}

function parseBuiltinCd(command: string): { matched: true; target: string } | { matched: false } {
  const trimmed = command.trim();
  if (!/^cd(?:\s|$)/iu.test(trimmed)) return { matched: false };
  if (/[;&|`$\n\r<>]/u.test(trimmed)) return { matched: false };
  return { matched: true, target: trimmed.slice(2).trim() };
}

function toContainerCwd(canonicalRoot: string, cwd: string): string {
  const rel = path.relative(canonicalRoot, cwd).replaceAll("\\", "/");
  if (!rel || rel === ".") return "/workspace";
  return `/workspace/${rel}`;
}

function runPosixLocalCommand(input: LocalTerminalCommandInput): Promise<LocalTerminalCommandResult> {
  return new Promise((resolve, reject) => {
    execFile(
      "/bin/sh",
      ["-c", input.command],
      {
        cwd: input.cwd,
        env: input.env,
        timeout: input.timeoutMs,
        maxBuffer: Math.max(256 * 1024, input.maxOutputChars * 4),
        signal: input.signal,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
            exitCode: 0,
            timedOut: false,
          });
          return;
        }
        const shape = asExecError(error);
        const isTimeout = Boolean(shape.killed) || shape.code === "ETIMEDOUT" || shape.code === "ABORT_ERR";
        const numericExit = typeof shape.code === "number" ? shape.code : null;
        if (numericExit !== null || isTimeout) {
          resolve({
            stdout: String(stdout ?? shape.stdout ?? ""),
            stderr: String(stderr ?? shape.stderr ?? ""),
            exitCode: numericExit,
            timedOut: isTimeout,
          });
          return;
        }
        reject(error);
      },
    );
  });
}

async function defaultLocalTerminalRunner(
  input: LocalTerminalCommandInput,
  platform: NodeJS.Platform,
): Promise<LocalTerminalCommandResult> {
  if (platform === "win32") {
    const comspec = input.env.ComSpec || "cmd.exe";
    const result = await spawnIsolated(comspec, ["/d", "/s", "/c", input.command], {
      cwd: input.cwd,
      env: input.env,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      maxBuffer: Math.max(256 * 1024, input.maxOutputChars * 4),
    });
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.code,
      timedOut: result.timedOut,
    };
  }
  return runPosixLocalCommand(input);
}

function boundDualStreamOutput(
  stdout: string,
  stderr: string,
  maxOutputChars: number,
): { stdout: string; stderr: string; truncated: boolean } {
  if (stdout.length + stderr.length <= maxOutputChars) {
    return { stdout, stderr, truncated: false };
  }
  const stderrReserve = stderr.length > 0
    ? Math.min(stderr.length, Math.max(1, Math.floor(maxOutputChars / 4)))
    : 0;
  const stdoutBudget = Math.max(0, maxOutputChars - stderrReserve);
  const boundedStdout = truncateTerminalOutput(stdout, stdoutBudget);
  const stderrBudget = Math.max(0, maxOutputChars - boundedStdout.text.length);
  const boundedStderr = truncateTerminalOutput(stderr, stderrBudget);
  return {
    stdout: boundedStdout.text,
    stderr: boundedStderr.text,
    truncated: boundedStdout.truncated || boundedStderr.truncated,
  };
}

export class WorkspaceTerminalHost {
  private readonly sessions = new Map<string, SessionTerminalState>();
  private readonly dockerShell: DockerTerminalShellAdapter | null;
  private readonly dockerEnabled: () => boolean;
  private readonly dependencyCacheDir: string;
  private readonly dockerNetwork: ShellNetwork;
  private readonly localRunner?: LocalTerminalRunner;
  private readonly readEnv: () => NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  readonly maxHistoryEntries: number;
  readonly maxOutputChars: number;
  readonly defaultTimeoutSeconds: number;
  readonly maxTimeoutSeconds: number;

  constructor(options: WorkspaceTerminalHostOptions = {}) {
    this.dockerShell = options.dockerShell ?? null;
    this.dockerEnabled = options.dockerEnabled ?? (() => Boolean(this.dockerShell));
    this.dependencyCacheDir = options.dependencyCacheDir ?? path.join(os.tmpdir(), "my-mate-terminal-cache");
    this.dockerNetwork = options.dockerNetwork ?? "none";
    this.localRunner = options.localRunner;
    this.readEnv = options.env ?? (() => process.env);
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? Date.now;
    this.maxHistoryEntries = Math.max(1, Math.trunc(options.maxHistoryEntries ?? DEFAULT_TERMINAL_MAX_HISTORY));
    this.maxOutputChars = Math.max(1, Math.trunc(options.maxOutputChars ?? DEFAULT_TERMINAL_MAX_OUTPUT_CHARS));
    this.defaultTimeoutSeconds = Math.max(1, Math.trunc(options.defaultTimeoutSeconds ?? DEFAULT_TERMINAL_TIMEOUT_SECONDS));
    this.maxTimeoutSeconds = Math.max(this.defaultTimeoutSeconds, Math.trunc(options.maxTimeoutSeconds ?? MAX_TERMINAL_TIMEOUT_SECONDS));
  }

  private isDockerBackendActive(): boolean {
    return Boolean(this.dockerShell && this.dockerEnabled());
  }

  private getOrInitSession(sessionId: string, canonicalRoot: string): SessionTerminalState {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      if (existing.workspaceRoot !== canonicalRoot) {
        existing.workspaceRoot = canonicalRoot;
        existing.cwd = canonicalRoot;
        existing.previousCwd = canonicalRoot;
      }
      return existing;
    }
    const created: SessionTerminalState = {
      sessionId,
      workspaceRoot: canonicalRoot,
      cwd: canonicalRoot,
      previousCwd: canonicalRoot,
      running: false,
      history: [],
      queue: Promise.resolve(),
      activeAbort: null,
    };
    this.sessions.set(sessionId, created);
    return created;
  }

  private appendEntry(session: SessionTerminalState, entry: TerminalEntry): void {
    if (session.history.length >= this.maxHistoryEntries) {
      session.history.splice(0, session.history.length - this.maxHistoryEntries + 1);
    }
    session.history.push(entry);
  }

  getHistory(sessionId: string, workspaceRoot: string | null): TerminalSessionSnapshot {
    const existing = this.sessions.get(sessionId);
    if (!workspaceRoot) {
      return {
        session_id: sessionId,
        cwd: existing?.cwd || "",
        running: existing?.running || false,
        workspace_available: false,
        entries: existing ? [...existing.history] : [],
      };
    }

    let canonicalRoot: string;
    try {
      canonicalRoot = canonicalizeDirectory(workspaceRoot, "workspace_unavailable", "workspace_not_directory");
    } catch {
      return {
        session_id: sessionId,
        cwd: existing?.cwd || "",
        running: existing?.running || false,
        workspace_available: false,
        entries: existing ? [...existing.history] : [],
      };
    }

    const cwd = existing && existing.workspaceRoot === canonicalRoot ? existing.cwd : canonicalRoot;
    return {
      session_id: sessionId,
      cwd,
      running: existing?.running || false,
      workspace_available: true,
      entries: existing ? [...existing.history] : [],
    };
  }

  async exec(input: WorkspaceTerminalExecInput): Promise<TerminalEntry> {
    const sessionId = String(input.sessionId || "").trim();
    if (!sessionId) {
      throw new WorkspaceTerminalError("invalid_request", "Session ID is required.", 400);
    }
    const rawCommand = String(input.command ?? "");
    const command = rawCommand.trim();
    if (!command) {
      throw new WorkspaceTerminalError("invalid_request", "Command is required.", 400);
    }

    const canonicalRoot = canonicalizeDirectory(
      input.workspaceRoot,
      "workspace_unavailable",
      "workspace_not_directory",
    );
    const session = this.getOrInitSession(sessionId, canonicalRoot);

    const requestedTimeout = input.timeoutSeconds ?? this.defaultTimeoutSeconds;
    const timeoutSeconds = Math.min(
      this.maxTimeoutSeconds,
      Math.max(1, Math.trunc(Number.isFinite(requestedTimeout) ? requestedTimeout : this.defaultTimeoutSeconds)),
    );

    const executeTask = async (): Promise<TerminalEntry> => {
      const startedAt = this.now();
      const abortController = new AbortController();
      const onExternalAbort = () => abortController.abort();
      input.signal?.addEventListener("abort", onExternalAbort, { once: true });
      if (input.signal?.aborted) abortController.abort();

      session.running = true;
      session.activeAbort = abortController;

      try {
        const builtinCd = parseBuiltinCd(command);
        if (builtinCd.matched) {
          const target = builtinCd.target === "-" ? session.previousCwd : builtinCd.target;
          try {
            const nextCwd = resolveTerminalCwd(session.workspaceRoot, session.cwd, target);
            session.previousCwd = session.cwd;
            session.cwd = nextCwd;
            const entry: TerminalEntry = {
              entry_id: `term_${randomUUID()}`,
              command,
              cwd: session.cwd,
              stdout: "",
              stderr: "",
              exit_code: 0,
              timed_out: false,
              duration_ms: Math.max(0, this.now() - startedAt),
              truncated: false,
              executed_at: new Date(this.now()).toISOString(),
            };
            this.appendEntry(session, entry);
            return entry;
          } catch (error) {
            const message = error instanceof Error ? error.message : "Failed to change directory.";
            const bounded = boundDualStreamOutput("", message, this.maxOutputChars);
            const entry: TerminalEntry = {
              entry_id: `term_${randomUUID()}`,
              command,
              cwd: session.cwd,
              stdout: bounded.stdout,
              stderr: bounded.stderr,
              exit_code: 1,
              timed_out: false,
              duration_ms: Math.max(0, this.now() - startedAt),
              truncated: bounded.truncated,
              executed_at: new Date(this.now()).toISOString(),
            };
            this.appendEntry(session, entry);
            return entry;
          }
        }

        let result: LocalTerminalCommandResult;
        if (this.isDockerBackendActive() && this.dockerShell) {
          result = await this.execInDocker(session, {
            command,
            timeoutSeconds,
            userId: input.userId || "user",
            signal: abortController.signal,
          });
        } else {
          const currentEnv = this.readEnv();
          if (!isLocalTerminalExecutionAllowed(currentEnv)) {
            throw new WorkspaceTerminalError(
              "terminal_isolation_unavailable",
              "Workspace terminal local execution is disabled in production or non-trusted-local profiles; configure a Docker workspace shell.",
              403,
            );
          }
          const runnerInput: LocalTerminalCommandInput = {
            command,
            cwd: session.cwd,
            workspaceRoot: session.workspaceRoot,
            timeoutMs: timeoutSeconds * 1_000,
            env: currentEnv,
            signal: abortController.signal,
            maxOutputChars: this.maxOutputChars,
          };
          result = this.localRunner
            ? await this.localRunner(runnerInput)
            : await defaultLocalTerminalRunner(runnerInput, this.platform);
        }

        const bounded = boundDualStreamOutput(result.stdout, result.stderr, this.maxOutputChars);
        const entry: TerminalEntry = {
          entry_id: `term_${randomUUID()}`,
          command,
          cwd: session.cwd,
          stdout: bounded.stdout,
          stderr: bounded.stderr,
          exit_code: result.exitCode,
          timed_out: result.timedOut,
          duration_ms: Math.max(0, this.now() - startedAt),
          truncated: bounded.truncated,
          executed_at: new Date(this.now()).toISOString(),
        };
        this.appendEntry(session, entry);
        return entry;
      } finally {
        input.signal?.removeEventListener("abort", onExternalAbort);
        if (session.activeAbort === abortController) {
          session.activeAbort = null;
        }
        session.running = false;
      }
    };

    const next = session.queue.then(executeTask, executeTask);
    session.queue = next.catch(() => undefined);
    return next;
  }

  private async execInDocker(
    session: SessionTerminalState,
    options: { command: string; timeoutSeconds: number; userId: string; signal: AbortSignal },
  ): Promise<LocalTerminalCommandResult> {
    if (!this.dockerShell) {
      throw new WorkspaceTerminalError(
        "terminal_isolation_unavailable",
        "Docker workspace shell is unavailable.",
        503,
      );
    }
    try {
      const output = await this.dockerShell.exec({
        sessionId: session.sessionId,
        userId: options.userId,
        workspaceRoot: session.workspaceRoot,
        dependencyCache: this.dependencyCacheDir,
        network: this.dockerNetwork,
        command: options.command,
        cwd: toContainerCwd(session.workspaceRoot, session.cwd),
        timeoutSeconds: options.timeoutSeconds,
        signal: options.signal,
      });
      return {
        stdout: String(output.stdout ?? ""),
        stderr: String(output.stderr ?? ""),
        exitCode: typeof output.exitCode === "number" ? output.exitCode : 0,
        timedOut: Boolean(output.timedOut),
      };
    } catch (error) {
      const shape = asExecError(error);
      if (shape.code === "ETIMEDOUT" || shape.code === "ABORT_ERR") {
        return {
          stdout: String(shape.stdout ?? ""),
          stderr: String(shape.stderr ?? (error instanceof Error ? error.message : "Command timed out.")),
          exitCode: null,
          timedOut: true,
        };
      }
      const numericExit = typeof shape.exitCode === "number"
        ? shape.exitCode
        : typeof shape.code === "number"
          ? shape.code
          : null;
      if (numericExit !== null) {
        return {
          stdout: String(shape.stdout ?? ""),
          stderr: String(shape.stderr ?? ""),
          exitCode: numericExit,
          timedOut: false,
        };
      }
      throw error;
    }
  }

  async closeSession(sessionId: string): Promise<{ session_id: string; closed: boolean }> {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      existing.activeAbort?.abort();
      this.sessions.delete(sessionId);
    }
    let dockerClosed = 0;
    if (this.dockerShell) {
      dockerClosed = await this.dockerShell.closeSession(sessionId).catch(() => 0);
    }
    return {
      session_id: sessionId,
      closed: Boolean(existing || dockerClosed > 0),
    };
  }

  async closeAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    for (const id of ids) {
      await this.closeSession(id);
    }
  }
}

let defaultTerminalHost: WorkspaceTerminalHost | null = null;

export function getWorkspaceTerminalHost(): WorkspaceTerminalHost {
  return (defaultTerminalHost ||= new WorkspaceTerminalHost());
}

export function setWorkspaceTerminalHostForTest(host: WorkspaceTerminalHost | null): void {
  defaultTerminalHost = host;
}
