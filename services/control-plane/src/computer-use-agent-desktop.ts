import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DATA_DIR, REPO_ROOT, SERVICE_ROOT } from "./config.js";

export const AGENT_DESKTOP_COMMAND_LIST = [
  // Read / observe
  "snapshot",
  "status",
  "permissions",
  "list-apps",
  "list-windows",
  "screenshot",
  "wait",
  "skills",
  // Semantic ref actions (headless-capable)
  "click",
  "set-value",
  "toggle",
  "select",
  "clear",
  "scroll",
  // Physical / headed actions
  "type",
  "press",
  "right-click",
  "double-click",
  "drag",
  "focus-window",
  "launch-app",
  // Lifecycle / orchestration
  "session",
  "trace",
  "batch",
] as const;

export type AgentDesktopCommand = (typeof AGENT_DESKTOP_COMMAND_LIST)[number];

export const AGENT_DESKTOP_COMMANDS: ReadonlySet<AgentDesktopCommand> = new Set<AgentDesktopCommand>(
  AGENT_DESKTOP_COMMAND_LIST,
);

export const HEADED_REQUIRED_COMMANDS: ReadonlySet<AgentDesktopCommand> = new Set<AgentDesktopCommand>([
  "type",
  "right-click",
  "double-click",
  "drag",
  "focus-window",
]);

const AGENT_DESKTOP_REF_PATTERN = /^@[a-z0-9_-]{4,32}:e\d+$/iu;
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const SHELL_META_PATTERN = /[;\s|&`$<>()\\'"\0\r\n]/u;
const HOST_MANAGED_FLAG_PATTERN = /^--(?:session|agent[-_]id|home|agent[-_]desktop[-_]home)(?:=|$)/iu;
const DISALLOWED_BATCH_FILE_FLAGS = new Set(["-f", "--file", "-i", "--input", "--stdin", "-"]);
const REF_TAKING_COMMANDS: ReadonlySet<AgentDesktopCommand> = new Set<AgentDesktopCommand>([
  "click",
  "set-value",
  "toggle",
  "select",
  "clear",
  "scroll",
  "right-click",
  "double-click",
  "drag",
]);
const FIRST_REF_ONLY_COMMANDS: ReadonlySet<AgentDesktopCommand> = new Set<AgentDesktopCommand>([
  "set-value",
  "select",
]);

const SAFE_ENV_KEYS_UPPER = new Set([
  "PATH",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "LOCALAPPDATA",
  "APPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USER",
  "LOGNAME",
  "USERNAME",
  "COMPUTERNAME",
  "OS",
  "NUMBER_OF_PROCESSORS",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XDG_RUNTIME_DIR",
  "XDG_SESSION_TYPE",
  "XDG_CURRENT_DESKTOP",
  "DBUS_SESSION_BUS_ADDRESS",
  "AT_SPI_BUS_ADDRESS",
  "XAUTHORITY",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "NO_COLOR",
  "__CF_USER_TEXT_ENCODING",
  "APPLE_SSH_ADD_BEHAVIOR",
]);

const MAX_ARGS = 256;
const MAX_ARG_LENGTH = 16_384;
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_EXEC_BUFFER_BYTES = 16 * 1024 * 1024;

export type AgentDesktopErrorCode =
  | "computer_use_consent_required"
  | "computer_use_locked_by_other_session"
  | "computer_use_invalid_session"
  | "computer_use_invalid_command"
  | "computer_use_invalid_args"
  | "computer_use_headed_required"
  | "computer_use_invalid_batch"
  | "computer_use_invalid_ref"
  | "computer_use_binary_not_found"
  | "computer_use_exec_failed";

function defaultErrorMessage(code: AgentDesktopErrorCode): string {
  switch (code) {
    case "computer_use_consent_required":
      return "Computer Use requires explicit global consent before dispatching agent-desktop commands.";
    case "computer_use_locked_by_other_session":
      return "Desktop control is currently locked by another session.";
    case "computer_use_invalid_session":
      return "Invalid session or agent identifier for agent-desktop dispatch.";
    case "computer_use_invalid_command":
      return "Command is not in the agent-desktop allowlist.";
    case "computer_use_invalid_args":
      return "Arguments contain forbidden host-managed flags or invalid characters.";
    case "computer_use_headed_required":
      return "Command requires explicit headed: true opt-in for physical foreground input.";
    case "computer_use_invalid_batch":
      return "Batch payload is malformed or attempts a forbidden session lifecycle mutation.";
    case "computer_use_invalid_ref":
      return "Snapshot element ref must be a valid scoped ref matching @<scope>:e<n>.";
    case "computer_use_binary_not_found":
      return "agent-desktop binary was not found on PATH or standard install locations.";
    case "computer_use_exec_failed":
      return "agent-desktop execution failed.";
  }
}

export class AgentDesktopError extends Error {
  readonly code: AgentDesktopErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: AgentDesktopErrorCode, message?: string, details?: Record<string, unknown>) {
    super(message ?? defaultErrorMessage(code));
    this.name = "AgentDesktopError";
    this.code = code;
    this.details = details;
  }
}

export function isValidAgentDesktopRef(ref: string): boolean {
  if (typeof ref !== "string") return false;
  return AGENT_DESKTOP_REF_PATTERN.test(ref);
}

export interface FindAgentDesktopBinaryOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  extraDirs?: string[];
  existsCheck?: (candidatePath: string) => boolean;
}

function defaultExistsCheck(candidatePath: string): boolean {
  try {
    return fs.statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

function stripSurroundingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function findAgentDesktopBinary(options: FindAgentDesktopBinaryOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const existsCheck = options.existsCheck ?? defaultExistsCheck;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const binaryNames = platform === "win32" ? ["agent-desktop.exe"] : ["agent-desktop"];

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (candidate: string): void => {
    const cleaned = candidate.trim();
    if (!cleaned || cleaned.includes("\0") || seen.has(cleaned)) return;
    seen.add(cleaned);
    candidates.push(cleaned);
  };
  const addDir = (dir: string | undefined): void => {
    if (!dir) return;
    const cleanedDir = stripSurroundingQuotes(dir);
    if (!cleanedDir || cleanedDir.includes("\0")) return;
    for (const binaryName of binaryNames) {
      addCandidate(pathApi.join(cleanedDir, binaryName));
    }
  };

  // 1. Explicit binary override
  const explicitBin = env.MY_MATE_AGENT_DESKTOP_BIN?.trim();
  if (explicitBin) {
    addCandidate(stripSurroundingQuotes(explicitBin));
  }

  // 2. Caller extra dirs & bundled binary dirs
  if (options.extraDirs) {
    for (const dir of options.extraDirs) addDir(dir);
  }
  if (env.MY_MATE_BUNDLED_BIN_DIR?.trim()) {
    addDir(env.MY_MATE_BUNDLED_BIN_DIR);
  }
  if (platform === process.platform) {
    addDir(path.join(SERVICE_ROOT, "bin"));
    addDir(path.join(REPO_ROOT, "apps", "desktop", "resources", "bin"));
    addDir(path.join(REPO_ROOT, "bin"));
  }

  // 3. Standard per-user and system install locations
  const homeDir =
    (platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE) ||
    (options.env === undefined && platform === process.platform ? os.homedir() : "");
  if (homeDir) {
    addDir(pathApi.join(homeDir, ".local", "bin"));
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || (homeDir ? pathApi.join(homeDir, "AppData", "Local") : "");
    if (localAppData) {
      addDir(pathApi.join(localAppData, "Programs", "agent-desktop"));
    }
  } else {
    addDir("/opt/homebrew/bin");
    addDir("/usr/local/bin");
  }

  // 4. PATH entries
  const rawPath = env.PATH ?? env.Path ?? "";
  if (rawPath) {
    for (const entry of rawPath.split(pathDelimiter)) {
      addDir(entry);
    }
  }

  for (const candidate of candidates) {
    if (existsCheck(candidate)) {
      return candidate;
    }
  }
  return null;
}

export interface AgentDesktopExecOptions {
  env: Record<string, string>;
  timeoutMs: number;
}

export interface AgentDesktopExecResult {
  stdout: string;
  stderr: string;
  exitCode?: number;
}

export type AgentDesktopExecImpl = (
  binary: string,
  argv: string[],
  options: AgentDesktopExecOptions,
) => Promise<AgentDesktopExecResult>;

export type AgentDesktopFindBinaryImpl = (options?: FindAgentDesktopBinaryOptions) => string | null;

export interface AgentDesktopBridgeOptions {
  dataDir?: string;
  agentDesktopHome?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  extraDirs?: string[];
  defaultTimeoutMs?: number;
  initialGlobalConsent?: boolean;
  defaultAgentId?: string;
  execImpl?: AgentDesktopExecImpl;
  findBinaryImpl?: AgentDesktopFindBinaryImpl;
}

export interface AgentDesktopReadiness {
  ready: boolean;
  engine: "agent-desktop";
  platform: NodeJS.Platform;
  binary_path: string | null;
  requires_python: false;
  global_consent: boolean;
  active_lock_session_id: string | null;
  detail: string;
}

export interface AgentDesktopDispatchRequest {
  sessionId: string;
  agentId?: string;
  command: string;
  args?: readonly string[];
  headed?: boolean;
  timeoutMs?: number;
}

export interface AgentDesktopDispatchResult {
  ok: boolean;
  command: AgentDesktopCommand;
  headed: boolean;
  session_id: string;
  data: unknown;
  raw_stdout: string;
  warnings: string[];
}

function defaultExecImpl(
  binary: string,
  argv: string[],
  options: AgentDesktopExecOptions,
): Promise<AgentDesktopExecResult> {
  const homeDir = options.env.AGENT_DESKTOP_HOME;
  if (homeDir) {
    fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  }
  return new Promise<AgentDesktopExecResult>((resolve, reject) => {
    execFile(
      binary,
      argv,
      {
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: MAX_EXEC_BUFFER_BYTES,
        windowsHide: true,
        shell: false,
      },
      (error, stdout, stderr) => {
        const out = typeof stdout === "string" ? stdout : String(stdout ?? "");
        const err = typeof stderr === "string" ? stderr : String(stderr ?? "");
        if (!error) {
          resolve({ stdout: out, stderr: err, exitCode: 0 });
          return;
        }
        const execError = error as NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null };
        if (!execError.killed && !execError.signal && typeof execError.code === "number") {
          resolve({ stdout: out, stderr: err, exitCode: execError.code });
          return;
        }
        reject(error);
      },
    );
  });
}

function validateIdentifier(value: string, label: string): string {
  if (typeof value !== "string") {
    throw new AgentDesktopError("computer_use_invalid_session", `${label} must be a non-empty string.`);
  }
  const normalized = value.trim();
  if (!normalized || normalized.includes("..") || !SAFE_ID_PATTERN.test(normalized)) {
    throw new AgentDesktopError(
      "computer_use_invalid_session",
      `${label} must match ${SAFE_ID_PATTERN.source} without path traversal.`,
    );
  }
  return normalized;
}

function validateCommand(command: string): AgentDesktopCommand {
  if (typeof command !== "string" || !command || SHELL_META_PATTERN.test(command)) {
    throw new AgentDesktopError(
      "computer_use_invalid_command",
      "Command must be a single allowlisted agent-desktop subcommand without shell metacharacters.",
    );
  }
  if (!AGENT_DESKTOP_COMMANDS.has(command as AgentDesktopCommand)) {
    throw new AgentDesktopError(
      "computer_use_invalid_command",
      `Unsupported agent-desktop command: "${command}".`,
    );
  }
  return command as AgentDesktopCommand;
}

function assertNoHostManagedFlags(args: readonly string[]): void {
  if (args.length > MAX_ARGS) {
    throw new AgentDesktopError("computer_use_invalid_args", `Too many arguments (max ${MAX_ARGS}).`);
  }
  for (const arg of args) {
    if (typeof arg !== "string") {
      throw new AgentDesktopError("computer_use_invalid_args", "All arguments must be strings.");
    }
    if (arg.length > MAX_ARG_LENGTH || arg.includes("\0")) {
      throw new AgentDesktopError("computer_use_invalid_args", "Argument exceeds length limit or contains NUL byte.");
    }
    const trimmed = arg.trim();
    if (trimmed.startsWith("-") && /[\r\n]/u.test(trimmed)) {
      throw new AgentDesktopError("computer_use_invalid_args", "Flag arguments cannot contain newlines.");
    }
    if (HOST_MANAGED_FLAG_PATTERN.test(trimmed)) {
      throw new AgentDesktopError(
        "computer_use_invalid_args",
        `Argument "${trimmed}" cannot override host-managed flag.`,
      );
    }
  }
}

function validateRefsInArgs(command: AgentDesktopCommand, args: readonly string[]): void {
  // Explicitly validate any --ref <value> or --ref=<value> flag on any command.
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--ref") {
      const value = args[i + 1];
      if (!value || !isValidAgentDesktopRef(value)) {
        throw new AgentDesktopError(
          "computer_use_invalid_ref",
          `Invalid --ref value "${value ?? ""}"; expected scoped ref @<scope>:e<n>.`,
        );
      }
      i += 1;
      continue;
    }
    if (arg.startsWith("--ref=")) {
      const value = arg.slice("--ref=".length);
      if (!isValidAgentDesktopRef(value)) {
        throw new AgentDesktopError(
          "computer_use_invalid_ref",
          `Invalid --ref value "${value}"; expected scoped ref @<scope>:e<n>.`,
        );
      }
    }
  }

  if (!REF_TAKING_COMMANDS.has(command)) return;

  let checkedRefCount = 0;
  const maxRefsToValidate = FIRST_REF_ONLY_COMMANDS.has(command) ? 1 : command === "drag" ? 2 : Number.POSITIVE_INFINITY;

  for (let i = 0; i < args.length && checkedRefCount < maxRefsToValidate; i += 1) {
    const arg = args[i];
    if (arg === "--ref") {
      i += 1;
      continue;
    }
    if (arg.startsWith("@")) {
      if (!isValidAgentDesktopRef(arg)) {
        throw new AgentDesktopError(
          "computer_use_invalid_ref",
          `Invalid snapshot element ref "${arg}" for "${command}"; bare or cross-session refs are not allowed.`,
        );
      }
      checkedRefCount += 1;
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const FORBIDDEN_BATCH_STEP_KEYS = new Set([
  "session",
  "session_id",
  "sessionId",
  "agent_id",
  "agentId",
  "home",
  "agent_desktop_home",
]);

function validateBatchStep(step: unknown, headed: boolean): void {
  let rawCommand = "";
  let stepArgs: string[] = [];

  if (typeof step === "string") {
    const tokens = step.trim().split(/\s+/u).filter(Boolean);
    if (tokens.length === 0) {
      throw new AgentDesktopError("computer_use_invalid_batch", "Batch step cannot be empty.");
    }
    rawCommand = tokens[0];
    stepArgs = tokens.slice(1);
  } else if (Array.isArray(step)) {
    if (step.length === 0 || step.some((item) => typeof item !== "string")) {
      throw new AgentDesktopError("computer_use_invalid_batch", "Array batch step must contain non-empty strings.");
    }
    rawCommand = step[0] as string;
    stepArgs = (step as string[]).slice(1);
  } else if (isPlainRecord(step)) {
    for (const key of Object.keys(step)) {
      if (FORBIDDEN_BATCH_STEP_KEYS.has(key)) {
        throw new AgentDesktopError(
          "computer_use_invalid_args",
          `Batch step cannot override host-managed property "${key}".`,
        );
      }
    }
    const candidate = step.command ?? step.cmd ?? step.action ?? step.op ?? step.tool;
    if (typeof candidate !== "string" || !candidate.trim()) {
      throw new AgentDesktopError("computer_use_invalid_batch", "Batch step object must specify a string command.");
    }
    rawCommand = candidate.trim();
    if (step.args !== undefined) {
      if (!Array.isArray(step.args) || step.args.some((item) => typeof item !== "string")) {
        throw new AgentDesktopError("computer_use_invalid_batch", "Batch step args must be an array of strings.");
      }
      stepArgs = step.args as string[];
    }
    if (typeof step.ref === "string" && !isValidAgentDesktopRef(step.ref)) {
      throw new AgentDesktopError(
        "computer_use_invalid_ref",
        `Invalid ref "${step.ref}" inside batch step "${rawCommand}".`,
      );
    }
  } else {
    throw new AgentDesktopError("computer_use_invalid_batch", "Unsupported batch step entry.");
  }

  const normalizedCommand = rawCommand.trim();
  if (
    normalizedCommand === "session" ||
    normalizedCommand.startsWith("session:") ||
    normalizedCommand.startsWith("session.") ||
    normalizedCommand === "batch"
  ) {
    throw new AgentDesktopError(
      "computer_use_invalid_batch",
      `Batch cannot contain lifecycle mutation command "${normalizedCommand}".`,
    );
  }
  if (SHELL_META_PATTERN.test(normalizedCommand) || !AGENT_DESKTOP_COMMANDS.has(normalizedCommand as AgentDesktopCommand)) {
    throw new AgentDesktopError(
      "computer_use_invalid_batch",
      `Batch step command "${normalizedCommand}" is not allowlisted.`,
    );
  }
  const typedCommand = normalizedCommand as AgentDesktopCommand;
  if (HEADED_REQUIRED_COMMANDS.has(typedCommand) && !headed) {
    throw new AgentDesktopError(
      "computer_use_headed_required",
      `Batch step "${typedCommand}" requires headed: true opt-in.`,
    );
  }
  assertNoHostManagedFlags(stepArgs);
  validateRefsInArgs(typedCommand, stepArgs);
}

function validateBatchArgs(args: readonly string[], headed: boolean): void {
  if (args.length === 0) {
    throw new AgentDesktopError("computer_use_invalid_batch", "batch requires at least one step definition.");
  }

  for (const arg of args) {
    const trimmed = arg.trim();
    const lowered = trimmed.toLowerCase();
    const eqIndex = trimmed.indexOf("=");
    const flagName = eqIndex >= 0 ? lowered.slice(0, eqIndex) : lowered;
    if (DISALLOWED_BATCH_FILE_FLAGS.has(flagName)) {
      throw new AgentDesktopError(
        "computer_use_invalid_batch",
        `Batch argument "${trimmed}" is disallowed because external files or stdin cannot be policy-checked.`,
      );
    }

    const candidatePayload = trimmed.startsWith("-") && eqIndex >= 0 ? trimmed.slice(eqIndex + 1).trim() : trimmed;
    const loweredPayload = candidatePayload.toLowerCase();
    if (
      loweredPayload === "session" ||
      loweredPayload.startsWith("session ") ||
      loweredPayload.startsWith("session\t") ||
      loweredPayload.startsWith("session:") ||
      loweredPayload.startsWith("session.")
    ) {
      throw new AgentDesktopError(
        "computer_use_invalid_batch",
        "Batch cannot contain session lifecycle mutations.",
      );
    }

    if (candidatePayload.startsWith("[") || candidatePayload.startsWith("{")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(candidatePayload);
      } catch {
        throw new AgentDesktopError("computer_use_invalid_batch", "Batch JSON payload could not be parsed.");
      }
      let steps: unknown[];
      if (Array.isArray(parsed)) {
        steps = parsed;
      } else if (isPlainRecord(parsed)) {
        const listCandidate = parsed.commands ?? parsed.steps ?? parsed.actions ?? parsed.ops;
        if (Array.isArray(listCandidate)) {
          steps = listCandidate;
        } else {
          steps = [parsed];
        }
      } else {
        throw new AgentDesktopError("computer_use_invalid_batch", "Batch JSON payload must be an array or object.");
      }
      if (steps.length === 0) {
        throw new AgentDesktopError("computer_use_invalid_batch", "Batch JSON payload cannot be empty.");
      }
      for (const step of steps) {
        validateBatchStep(step, headed);
      }
    }
  }
}

function buildSafeEnv(sourceEnv: NodeJS.ProcessEnv, agentDesktopHome: string): Record<string, string> {
  const safeEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (upper === "AGENT_DESKTOP_HOME") continue;
    if (SAFE_ENV_KEYS_UPPER.has(upper)) {
      safeEnv[key] = value;
    }
  }
  safeEnv.AGENT_DESKTOP_HOME = agentDesktopHome;
  return safeEnv;
}

function clampTimeout(value: number | undefined, fallback: number): number {
  const raw = value ?? fallback;
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(raw)));
}

function parseStdoutData(rawStdout: string): unknown {
  const trimmed = rawStdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return trimmed;
  }
}

export class AgentDesktopBridge {
  readonly agentDesktopHome: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly extraDirs?: string[];
  private readonly defaultTimeoutMs: number;
  private readonly defaultAgentId: string;
  private readonly execImpl: AgentDesktopExecImpl;
  private readonly findBinaryImpl: AgentDesktopFindBinaryImpl;

  private globalConsent: boolean;
  private activeLockSessionId: string | null = null;

  constructor(options: AgentDesktopBridgeOptions = {}) {
    const baseDataDir = options.dataDir || DATA_DIR;
    this.agentDesktopHome = options.agentDesktopHome
      ? path.resolve(options.agentDesktopHome)
      : path.resolve(baseDataDir, "computer-use", "agent-desktop-home");
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.extraDirs = options.extraDirs;
    this.defaultTimeoutMs = clampTimeout(options.defaultTimeoutMs, DEFAULT_TIMEOUT_MS);
    this.defaultAgentId = validateIdentifier(options.defaultAgentId ?? "my-mate-agent", "defaultAgentId");
    this.globalConsent = options.initialGlobalConsent === true;
    this.execImpl = options.execImpl ?? defaultExecImpl;
    this.findBinaryImpl = options.findBinaryImpl ?? findAgentDesktopBinary;
  }

  setGlobalConsent(granted: boolean): void {
    this.globalConsent = Boolean(granted);
  }

  hasGlobalConsent(): boolean {
    return this.globalConsent;
  }

  getActiveLockSessionId(): string | null {
    return this.activeLockSessionId;
  }

  acquireLock(sessionId: string): void {
    const normalized = validateIdentifier(sessionId, "sessionId");
    if (this.activeLockSessionId !== null && this.activeLockSessionId !== normalized) {
      throw new AgentDesktopError(
        "computer_use_locked_by_other_session",
        `Desktop control is currently owned by session "${this.activeLockSessionId}". Release it before session "${normalized}" can act.`,
        { active_lock_session_id: this.activeLockSessionId, requested_session_id: normalized },
      );
    }
    this.activeLockSessionId = normalized;
  }

  releaseLock(sessionId: string): boolean {
    if (typeof sessionId !== "string") return false;
    const normalized = sessionId.trim();
    if (!normalized || this.activeLockSessionId !== normalized) {
      return false;
    }
    this.activeLockSessionId = null;
    return true;
  }

  probeReadiness(): AgentDesktopReadiness {
    const binaryPath = this.findBinaryImpl({
      env: this.env,
      platform: this.platform,
      extraDirs: this.extraDirs,
    });
    const ready = binaryPath !== null;
    let detail: string;
    if (!binaryPath) {
      detail =
        "agent-desktop binary not found; install vercel-labs/agent-desktop or set MY_MATE_AGENT_DESKTOP_BIN (zero Python required).";
    } else if (!this.globalConsent) {
      detail = `agent-desktop binary found at ${binaryPath} (zero Python required); awaiting explicit global consent.`;
    } else if (this.activeLockSessionId) {
      detail = `agent-desktop ready at ${binaryPath} (zero Python required); exclusive lock held by session ${this.activeLockSessionId}.`;
    } else {
      detail = `agent-desktop ready at ${binaryPath} (zero Python required).`;
    }

    return {
      ready,
      engine: "agent-desktop",
      platform: this.platform,
      binary_path: binaryPath,
      requires_python: false,
      global_consent: this.globalConsent,
      active_lock_session_id: this.activeLockSessionId,
      detail,
    };
  }

  async dispatch(request: AgentDesktopDispatchRequest): Promise<AgentDesktopDispatchResult> {
    if (!this.globalConsent) {
      throw new AgentDesktopError("computer_use_consent_required");
    }

    const sessionId = validateIdentifier(request.sessionId, "sessionId");
    const agentId = validateIdentifier(request.agentId ?? this.defaultAgentId, "agentId");

    if (this.activeLockSessionId !== null && this.activeLockSessionId !== sessionId) {
      throw new AgentDesktopError(
        "computer_use_locked_by_other_session",
        `Desktop control is currently owned by session "${this.activeLockSessionId}". Release it before session "${sessionId}" can act.`,
        { active_lock_session_id: this.activeLockSessionId, requested_session_id: sessionId },
      );
    }

    const command = validateCommand(request.command);
    const headed = request.headed === true;

    if (HEADED_REQUIRED_COMMANDS.has(command) && !headed) {
      throw new AgentDesktopError(
        "computer_use_headed_required",
        `Command "${command}" performs foreground physical input and requires headed: true.`,
      );
    }

    const rawArgs = request.args ?? [];
    if (!Array.isArray(rawArgs)) {
      throw new AgentDesktopError("computer_use_invalid_args", "args must be an array of strings.");
    }
    assertNoHostManagedFlags(rawArgs);
    validateRefsInArgs(command, rawArgs);
    if (command === "batch") {
      validateBatchArgs(rawArgs, headed);
    }

    const binaryPath = this.findBinaryImpl({
      env: this.env,
      platform: this.platform,
      extraDirs: this.extraDirs,
    });
    if (!binaryPath) {
      throw new AgentDesktopError("computer_use_binary_not_found");
    }

    // Acquire exclusive desktop lock only after policy validation passes and binary is available.
    this.acquireLock(sessionId);

    const argv = ["--session", sessionId, "--agent-id", agentId, command, ...rawArgs];
    const execEnv = buildSafeEnv(this.env, this.agentDesktopHome);
    const timeoutMs = clampTimeout(request.timeoutMs, this.defaultTimeoutMs);

    let result: AgentDesktopExecResult;
    try {
      result = await this.execImpl(binaryPath, argv, { env: execEnv, timeoutMs });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new AgentDesktopError(
        "computer_use_exec_failed",
        `agent-desktop command "${command}" failed: ${reason}`,
        { command, session_id: sessionId },
      );
    }

    const rawStdout = typeof result.stdout === "string" ? result.stdout : "";
    const stderrText = typeof result.stderr === "string" ? result.stderr.trim() : "";
    const data = parseStdoutData(rawStdout);
    const warnings: string[] = [];

    if (stderrText) {
      for (const line of stderrText.split(/\r?\n/u)) {
        const trimmedLine = line.trim();
        if (trimmedLine) warnings.push(trimmedLine);
      }
    }
    if (isPlainRecord(data) && Array.isArray(data.warnings)) {
      for (const item of data.warnings) {
        if (typeof item === "string" && item.trim() && !warnings.includes(item.trim())) {
          warnings.push(item.trim());
        }
      }
    }

    const exitOk = result.exitCode === undefined || result.exitCode === 0;
    const payloadOk = isPlainRecord(data) && typeof data.ok === "boolean" ? data.ok : true;

    return {
      ok: exitOk && payloadOk,
      command,
      headed,
      session_id: sessionId,
      data,
      raw_stdout: rawStdout,
      warnings,
    };
  }
}
