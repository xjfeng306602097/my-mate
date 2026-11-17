import { spawn } from "node:child_process";
import { stopHarnessProcess } from "./process-tree.js";
import { ProcessOutputCapture, type ProcessOutput } from "@my-mate/execution-runtime/process-output";
import { nativeSandboxInvocation } from "@my-mate/execution-runtime/native-sandbox";
import { workspaceCommandArguments } from "@my-mate/shared-types/harness-contract";
import fs from "node:fs";
import path from "node:path";
import type {
  ExecutionArtifactRecord,
  NodeHandoff,
  NormalizedExecutionReport,
  RuntimeWorkerJob,
  TerminalOutcome,
} from "../types.js";
import type { LocalHarnessResult } from "./local.js";
import { completedToolResultsPrompt, workspaceContextPrompt } from "../workspace-context.js";
import { artifactOutputPrompt } from "../artifact-collector.js";
import { providerExecutionFailure } from "../provider-adapters/utils.js";

const MAX_NATIVE_LINE_BYTES = 1024 * 1024;
const SENSITIVE_ENV_NAME = /(?:KEY|SECRET|TOKEN|PASSWORD|_AUTH|_PAT|DATABASE_URL)/iu;
const SAFE_BASE_ENV_NAMES = new Set([
  "PATH", "HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL",
  "SYSTEMROOT", "COMSPEC", "PATHEXT", "WINDIR",
  // Preserve configured certificate trust for Node/Python CLIs; do not inherit
  // verification bypass flags or arbitrary runtime injection options.
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
]);

function nowIso(): string {
  return new Date().toISOString();
}

function safePathSegment(value: string): string {
  return encodeURIComponent(value).replaceAll("%", "_");
}

function parseCommandLine(command: string): string[] {
  const tokens: string[] = [];
  let token = "";
  let quote: string | null = null;
  let escaped = false;
  const characters = [...command.trim()];
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index];
    if (escaped) {
      token += character;
      escaped = false;
    } else if (character === "\\" && quote === '"' && characters[index + 1] === '"') {
      escaped = true;
    } else if (quote) {
      if (character === quote) quote = null;
      else token += character;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (/\s/u.test(character)) {
      if (token) {
        tokens.push(token);
        token = "";
      }
    } else {
      token += character;
    }
  }
  if (escaped) token += "\\";
  if (quote) throw new Error("runtime_worker_command_unterminated_quote");
  if (token) tokens.push(token);
  if (!tokens.length) throw new Error("runtime_worker_command_empty");
  return tokens;
}

function isSensitiveEnvName(name: string): boolean {
  return SENSITIVE_ENV_NAME.test(name);
}

/** Build a minimal child environment and fail closed on injected credentials. */
export function buildHarnessEnvironment(
  base: NodeJS.ProcessEnv,
  provision: NodeJS.ProcessEnv,
  generated: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  for (const name of Object.keys(provision)) {
    if (isSensitiveEnvName(name)) {
      throw Object.assign(new Error(`Runtime Worker refused sensitive child environment variable: ${name}.`), {
        code: "runtime_worker_sensitive_env_rejected",
        variable: name,
      });
    }
  }
  const output: NodeJS.ProcessEnv = {};
  for (const name of SAFE_BASE_ENV_NAMES) {
    if (base[name] !== undefined) output[name] = base[name];
  }
  for (const [name, value] of Object.entries(provision)) {
    if (value !== undefined && (name.startsWith("MY_MATE_") || !isSensitiveEnvName(name))) {
      output[name] = value;
    }
  }
  for (const [name, value] of Object.entries(generated)) {
    if (value !== undefined) output[name] = value;
  }
  return output;
}

function buildPrompt(job: RuntimeWorkerJob): string {
  const envelope = job.envelope as Record<string, unknown>;
  const intent = typeof envelope.intent === "string" ? envelope.intent : `Execute ${job.node_name}`;
  const outputContract =
    envelope.output_contract && typeof envelope.output_contract === "object"
      ? JSON.stringify(envelope.output_contract, null, 2)
      : "{}";
  return [
    intent,
    "",
    `Node: ${job.node_name} (${job.node_id})`,
    `Runtime agent: ${job.harness.runtime_agent_ref || job.harness.agent_runtime}`,
    `Allowed skills: ${job.harness.allowed_skills.join(", ") || "none declared"}`,
    `Allowed tools: ${job.harness.allowed_tools.join(", ") || "none declared"}`,
    "Output contract:",
    outputContract,
    completedToolResultsPrompt(job) || "",
    workspaceContextPrompt(job) || "",
    artifactOutputPrompt(job),
  ].filter(Boolean).join("\n");
}

function buildRawRef(job: RuntimeWorkerJob, command: string) {
  return {
    job_id: job.job_id,
    worker_id: process.env.MY_MATE_WORKER_ID || null,
    lease_id: process.env.MY_MATE_WORKER_LEASE_ID || null,
    target_kind: job.provision.target_kind,
    dispatch_id: `command-harness:${job.job_id}`,
    provider_refs: {
      runtime: job.harness.agent_runtime,
      command,
    },
  };
}

async function executeCommand(input: {
  command: string;
  cwd: string;
  prompt: string;
  outputDirectory: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onStdoutLine?: (line: string) => Promise<void> | void;
}): Promise<ProcessOutput> {
  input.signal?.throwIfAborted();
  return await new Promise((resolve, reject) => {
    const [executable, ...args] = parseCommandLine(input.command);
    const invocation = nativeSandboxInvocation(executable, workspaceCommandArguments(executable, args), { cwd: input.cwd, env: input.env });
    const child = spawn(invocation.executable, invocation.args, {
      cwd: input.cwd,
      env: input.env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outputCapture = new ProcessOutputCapture(input.outputDirectory);
    let stdoutLineBuffer = "";
    let lineProcessing = Promise.resolve();
    let childError: Error | null = null;
    let captureError: Error | null = null;
    let stopping: Promise<void> | null = null;
    const stop = () => stopping ||= stopHarnessProcess(child).catch(error => {
      childError = error instanceof Error ? error : new Error(String(error));
      reject(childError);
    });
    const abort = () => {
      childError = input.signal?.reason instanceof Error ? input.signal.reason : new Error("Harness command was aborted.");
      void stop();
    };
    input.signal?.addEventListener("abort", abort, { once: true });
    if (input.signal?.aborted) abort();

    const capture = (stream: "stdout" | "stderr", chunk: Buffer) => {
      if (captureError) return;
      try { outputCapture.append(stream, chunk); }
      catch (error) { captureError = error instanceof Error ? error : new Error(String(error)); void stop(); }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      capture("stdout", chunk);
      if (!input.onStdoutLine) return;
      stdoutLineBuffer += chunk.toString("utf-8");
      if (Buffer.byteLength(stdoutLineBuffer) > MAX_NATIVE_LINE_BYTES) {
        captureError = new Error("A native protocol line exceeded the one-MiB decoding limit; raw output was not treated as a complete response.");
        void stop(); return;
      }
      const lines = stdoutLineBuffer.split(/\r?\n/);
      stdoutLineBuffer = lines.pop() || "";
      child.stdout.pause();
      lineProcessing = lineProcessing.then(async () => {
        for (const line of lines) if (line.trim()) await input.onStdoutLine?.(line);
      }).catch(error => { childError = error instanceof Error ? error : new Error(String(error)); void stop(); })
        .finally(() => { child.stdout.resume(); });
    });
    child.stderr.on("data", (chunk: Buffer) => capture("stderr", chunk));
    child.once("error", (error) => {
      childError = error instanceof Error ? error : new Error(String(error));
    });
    child.once("close", (code, signal) => {
      input.signal?.removeEventListener("abort", abort);
      if (input.onStdoutLine && stdoutLineBuffer.trim()) {
        const line = stdoutLineBuffer;
        lineProcessing = lineProcessing.then(() => input.onStdoutLine?.(line));
      }
      void lineProcessing.then(async () => {
      await stopping;
      if (childError) {
        outputCapture.close();
        reject(childError);
        return;
      }
      if (captureError) {
        outputCapture.close();
        reject(captureError);
        return;
      }
      const captured = outputCapture.finish();
      const stdout = captured.stdout.trim();
      const stderr = captured.stderr.trim();
      if (code !== 0) {
        const detail = [stderr, stdout].filter(Boolean).join("\n") || `terminated by ${signal || "unknown signal"}`;
        const failure = providerExecutionFailure(Object.assign(new Error(`Harness command exited with code ${code}.`), { code }), detail, input.env);
        reject(Object.assign(failure, captured, { exit_code: code }));
        return;
      }
      resolve({ ...captured, stdout, stderr });
      }, error => { outputCapture.close(); reject(error); }).catch(error => { outputCapture.close(); reject(error); });
    });
    child.stdin.end(input.prompt);
  });
}

export async function runCommandHarness(
  job: RuntimeWorkerJob,
  command: string,
  options?: {
    signal?: AbortSignal;
    onStdoutLine?: (line: string) => Promise<void> | void;
    afterStdout?: () => Promise<void> | void;
    selectOutput?: (rawOutput: string) => string | null;
    selectTerminalOutcome?: () => TerminalOutcome | null;
    terminalPolicy?: "native_event" | "exit_code";
  },
): Promise<LocalHarnessResult> {
  const workspace = job.provision.env.MY_MATE_WORKSPACE || process.env.MY_MATE_WORKSPACE || "/workspace";
  const jobDir = path.join(workspace, ".my-mate", "jobs");
  const artifactDir = path.join(workspace, "artifacts", job.run_id, job.node_run_id);
  const jobPath = path.join(jobDir, `${safePathSegment(job.job_id)}.json`);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.writeFileSync(jobPath, `${JSON.stringify(job, null, 2)}\n`, "utf-8");

  const acceptedAt = nowIso();
  const runningAt = nowIso();
  const result = await executeCommand({
    command,
    cwd: workspace,
    prompt: buildPrompt(job),
    outputDirectory: artifactDir,
    signal: options?.signal,
    onStdoutLine: options?.onStdoutLine,
    env: buildHarnessEnvironment(process.env, job.provision.env, {
      MY_MATE_RUNTIME_JOB_PATH: jobPath,
      MY_MATE_JOB_ID: job.job_id,
      MY_MATE_RUN_ID: job.run_id,
      MY_MATE_NODE_RUN_ID: job.node_run_id,
      MY_MATE_AGENT_RUNTIME: job.harness.agent_runtime,
      MY_MATE_RUNTIME_AGENT_REF: job.harness.runtime_agent_ref || "",
      MY_MATE_OUTPUT_DIR: job.provision.env.MY_MATE_OUTPUT_DIR || artifactDir,
    }),
  });
  await options?.afterStdout?.();
  const completedAt = nowIso();
  const rawOutput = result.stdout || result.stderr;
  const output = options?.selectOutput?.(rawOutput) || rawOutput ||
    `${job.node_name} completed without textual output.`;
  const terminalPolicy = options?.terminalPolicy || (options?.selectTerminalOutcome ? "native_event" : "exit_code");
  const terminalOutcome = options?.selectTerminalOutcome?.() ?? (terminalPolicy === "exit_code" ? "completed" : "incomplete");
  const reportStatus = terminalOutcome === "incomplete" ? "failed" : terminalOutcome;
  const artifactPath = path.join(artifactDir, "harness-output.txt");
  fs.writeFileSync(artifactPath, `${output}\n`, "utf-8");
  const artifact: ExecutionArtifactRecord = {
    artifact_id: `artifact_${job.node_run_id}_${job.dispatch_sequence}`,
    type: "harness_output",
    name: `${job.node_name}.harness-output.txt`,
    storage_uri: `workspace://artifacts/${job.run_id}/${job.node_run_id}/harness-output.txt`,
    mime_type: "text/plain",
    size_bytes: Buffer.byteLength(`${output}\n`, "utf-8"),
  };
  const outputReferences = Object.fromEntries((["stdout", "stderr"] as const).flatMap(stream => {
    const reference = result[`${stream}_ref`];
    return reference ? [[stream, { ...reference, storage_uri: `workspace://artifacts/${job.run_id}/${job.node_run_id}/${reference.relative_path}` }]] : [];
  }));
  const artifacts: ExecutionArtifactRecord[] = [artifact, ...Object.entries(outputReferences).map(([stream, reference]) => ({
    artifact_id: `artifact_${job.node_run_id}_${job.dispatch_sequence}_${stream}`,
    type: "process_output", name: `${job.node_name}.${stream}.txt`, storage_uri: reference.storage_uri,
    mime_type: "text/plain", size_bytes: reference.bytes,
  }))];
  const rawRef = buildRawRef(job, command);
  const reports: NormalizedExecutionReport[] = [
    {
      run_id: job.run_id,
      node_run_id: job.node_run_id,
      status: "accepted",
      progress: { percent: 0, message: `${job.harness.agent_runtime} harness accepted the job` },
      artifacts: [],
      error: null,
      raw_ref: rawRef,
      created_at: acceptedAt,
    },
    {
      run_id: job.run_id,
      node_run_id: job.node_run_id,
      status: "running",
      progress: { percent: 50, message: `Running ${job.harness.agent_runtime} command harness` },
      artifacts: [],
      error: null,
      raw_ref: rawRef,
      created_at: runningAt,
    },
    {
      run_id: job.run_id,
      node_run_id: job.node_run_id,
      status: reportStatus,
      progress: { percent: 100, message: output.slice(0, 500) },
      artifacts,
      error: terminalOutcome === "completed"
        ? null
        : { code: `agent_terminal_${terminalOutcome}`, message: `Agent harness terminal outcome: ${terminalOutcome}.` },
      terminal_outcome: terminalOutcome,
      raw_ref: rawRef,
      created_at: completedAt,
    },
  ];
  const handoff: NodeHandoff = {
    type: "node_handoff",
    handoff_id: `handoff:${job.job_id}:success`,
    job_id: job.job_id,
    run_id: job.run_id,
    node_run_id: job.node_run_id,
    node_id: job.node_id,
    port: "success",
    content: { output, summary: output.slice(0, 2000), artifacts, ...(Object.keys(outputReferences).length ? { output_is_preview: true, process_output: outputReferences } : {}) },
    content_ref: artifact.storage_uri,
    summary: `${job.node_name} completed through ${job.harness.agent_runtime}.`,
    created_at: completedAt,
  };
  return terminalOutcome === "completed" ? { reports, handoffs: [handoff] } : { reports };
}
