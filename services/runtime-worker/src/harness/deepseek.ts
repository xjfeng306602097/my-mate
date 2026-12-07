import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { nativeSandboxInvocation } from "@my-mate/execution-runtime/native-sandbox";
import { providerCredentialEnvNames } from "@my-mate/shared-types/provider-descriptor";
import type { HarnessClient, RuntimeWorkerJob } from "../types.js";
import { completedToolResultsPrompt } from "../workspace-context.js";
import { buildAgentHarnessResult } from "./agent-result.js";
import { runDeepSeekSdkTurn } from "./deepseek-protocol.js";
import { stopHarnessProcess } from "./process-tree.js";
import { emitUnavailableNativeUsage } from "./synthetic-evidence.js";

export const DEEPSEEK_DSH_VERSION = "0.2.2-rc.5";
const BACKEND = "deepseek-harness";
const CHILD_KEY = "MY_MATE_DSH_MODEL_KEY";
const DEFAULT_OUTPUT_TOKENS = 8_192;

const nodeSupport = new Map<string, boolean>();

function supportsNode(node: string): boolean {
  const cached = nodeSupport.get(node);
  if (cached !== undefined) return cached;
  const result = node === process.execPath ? process.versions.node
    : spawnSync(node, ["--version"], { encoding: "utf8", timeout: 1_000, env: {}, windowsHide: true }).stdout;
  const [major, minor] = (result || "").trim().replace(/^v/u, "").split(".").map(Number);
  const supported = major > 24 || (major === 24 && minor >= 9);
  nodeSupport.set(node, supported);
  return supported;
}

function error(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

function readTokenLimit(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw error("deepseek_harness_token_budget_invalid", "DeepSeek Harness requires integer Worker token budgets.");
  }
  return value;
}

function installation() {
  const root = process.env.MY_MATE_DEEPSEEK_DSH_ROOT;
  const node = process.env.MY_MATE_DEEPSEEK_NODE || process.execPath;
  if (!root || !path.isAbsolute(root) || !path.isAbsolute(node)) return null;
  try {
    const manifestPath = path.join(root, "package.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const require = createRequire(manifestPath);
    if (manifest.name !== "@deepseek-ai/dsh" || manifest.version !== DEEPSEEK_DSH_VERSION ||
        require("@deepseek-ai/dsh-sdk-minimal/package.json").version !== DEEPSEEK_DSH_VERSION ||
        require("@deepseek-ai/dsh-llm-pi-ai/package.json").version !== DEEPSEEK_DSH_VERSION) return null;
    const cli = path.join(root, "lib", "bin.js");
    fs.accessSync(cli, fs.constants.R_OK);
    fs.accessSync(node, fs.constants.X_OK);
    return supportsNode(node) ? { cli, node } : null;
  } catch {
    return null;
  }
}

let landlockAvailable: boolean | undefined;

function sandboxInstalled() {
  const helper = "/usr/local/bin/my-mate-sandbox";
  if (process.platform !== "linux" || process.env.MY_MATE_NATIVE_SANDBOX !== "landlock" || !fs.existsSync(helper)) return false;
  if (landlockAvailable === undefined) {
    const probe = spawnSync(helper, ["--probe"], { encoding: "utf8", timeout: 1_000, env: {} });
    try {
      const result = JSON.parse(probe.stdout);
      landlockAvailable = probe.status === 0 && result.implementation === "landlock" &&
        result.available === true && result.abi >= 3;
    } catch {
      landlockAvailable = false;
    }
  }
  return landlockAvailable;
}

export function deepSeekHarnessAvailable(): boolean {
  return sandboxInstalled() && installation() !== null;
}

function readTextJob(job: RuntimeWorkerJob) {
  const envelope = job.envelope as {
    intent?: unknown;
    timeout_seconds?: unknown;
    agent_binding_snapshot?: { system_prompt?: unknown };
    input_payload?: {
      task_context_snapshot?: unknown;
      max_output_tokens?: unknown;
      remaining_total_tokens?: unknown;
      execution_budget?: { remaining_total_tokens?: unknown; remaining_wall_time_ms?: unknown };
    };
  };
  if (job.harness.allowed_tools.length || job.harness.allowed_skills.length || job.tool_bridge ||
      job.turn_contract?.desktop_capability || job.provision.workspace.context?.files.length ||
      envelope.input_payload?.task_context_snapshot) {
    throw error("deepseek_harness_text_only", "DeepSeek Harness requires a text-only Worker job without tools, skills or file attachments.");
  }
  const connection = job.harness.provider_connection;
  if (!connection || connection.protocol !== "openai-compatible" || !connection.model?.trim()) {
    throw error("deepseek_harness_connection_required", "DeepSeek Harness requires a frozen OpenAI-compatible provider connection with an explicit model.");
  }
  const endpoint = URL.parse(connection.base_url || "");
  if (!endpoint || !["http:", "https:"].includes(endpoint.protocol) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw error("deepseek_harness_endpoint_invalid", "DeepSeek Harness requires an HTTP(S) model endpoint without credentials, a query or a fragment.");
  }
  const credentialName = connection.credential_env;
  const key = providerCredentialEnvNames(connection.agent_runtime).includes(credentialName)
    ? process.env[credentialName]?.trim() : undefined;
  if (!key) throw error("provider_credential_missing", "The authorized DeepSeek Harness provider credential is unavailable.");
  const flatRemaining = readTokenLimit(envelope.input_payload?.remaining_total_tokens);
  const checkpointRemaining = readTokenLimit(envelope.input_payload?.execution_budget?.remaining_total_tokens);
  const remainingTotalTokens = flatRemaining === null ? checkpointRemaining :
    checkpointRemaining === null ? flatRemaining : Math.min(flatRemaining, checkpointRemaining);
  const maxTokens = Math.min(
    readTokenLimit(envelope.input_payload?.max_output_tokens) ?? DEFAULT_OUTPUT_TOKENS,
    readTokenLimit(connection.max_output_tokens) ?? Infinity,
    remainingTotalTokens ?? Infinity,
  );
  if (maxTokens === 0) {
    throw error("runtime_worker_token_budget_exhausted", "The Worker token budget is exhausted.");
  }
  const seconds = envelope.timeout_seconds;
  const configuredMs = typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 120_000;
  const remainingMs = envelope.input_payload?.execution_budget?.remaining_wall_time_ms;
  const timeoutMs = Math.floor(Math.min(configuredMs,
    typeof remainingMs === "number" && Number.isFinite(remainingMs) ? Math.max(0, remainingMs) : Infinity,
    2_147_483_647,
  ));
  if (timeoutMs === 0) throw error("deepseek_harness_timeout", "DeepSeek Harness has no Worker time remaining.");
  const base = endpoint.href.replace(/\/+$/u, "");
  return {
    model: connection.model.trim(),
    // Match Control Plane's Chat Completions endpoint normalization.
    baseURL: base.endsWith("/v1") ? base : `${base}/v1`,
    key,
    maxTokens,
    remainingTotalTokens,
    timeoutMs,
    systemPrompt: typeof envelope.agent_binding_snapshot?.system_prompt === "string"
      ? envelope.agent_binding_snapshot.system_prompt : undefined,
    prompt: [
      typeof envelope.intent === "string" && envelope.intent.trim() ? envelope.intent : `Execute ${job.node_name}`,
      completedToolResultsPrompt(job),
    ].filter(Boolean).join("\n\n"),
  };
}

export function deepSeekTextOnlyPatch(input: { model: string; baseURL: string; maxTokens: number; systemPrompt?: string }) {
  const boundedOfficialText = input.maxTokens <= DEFAULT_OUTPUT_TOKENS && new URL(input.baseURL).origin === "https://api.deepseek.com";
  // JSON is accepted by the official YAML patch loader and keeps model/URL data out of YAML syntax.
  return JSON.stringify([
    ...[
      "llm-deepseek", "deepseek-auth", "tool-fs", "mcp-resources", "persistent-bash", "persistent-pwsh",
      "terminal-bash", "terminal-pwsh", "pty", "subprocess", "attachment-local", "image-offload", "tool-working-directory",
      "compaction-basic", "jobs", "plugin-package-inventory-deepseek",
    ].map(id => ({ id, disabled: true })),
    { id: "sandbox-policy", config: { mode: "read-only" } },
    ...(input.systemPrompt ? [{ id: "system-prompt", config: {
      includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: input.systemPrompt,
    } }] : []),
    { insert: [{
      id: "my-mate-llm", name: "@deepseek-ai/dsh-llm-pi-ai",
      config: { providers: { "my-mate-connection": {
        api: "openai-completions", baseURL: input.baseURL, apiKeyEnv: CHILD_KEY,
        retryPolicy: { mode: "normal", maxRetries: 0 },
        // The official Chat API enables thinking when the request omits the
        // switch. Make this bounded text profile's choice explicit on the wire.
        ...(boundedOfficialText ? { reasoning: "off", compat: { thinkingFormat: "deepseek" } } : {}),
        models: [{
          id: input.model,
          input: ["text"],
          ...(boundedOfficialText ? { reasoningEfforts: { off: "none", high: "high" } } : {}),
        }],
      } } },
    }] },
  ]);
}

export function createDeepSeekHarness(): HarnessClient {
  return {
    async execute(job, emit, signal) {
      const input = readTextJob(job);
      const installed = installation();
      if (!installed) {
        throw error("deepseek_harness_unavailable", `DeepSeek Harness requires an operator-configured dsh ${DEEPSEEK_DSH_VERSION} installation and Node.js 24.9 or later.`);
      }
      if (!sandboxInstalled()) {
        throw error("native_sandbox_unavailable", "DeepSeek Harness requires a Linux Worker with its Landlock filesystem sandbox.");
      }
      signal.throwIfAborted();
      const deadline = AbortSignal.timeout(input.timeoutMs);
      const turnSignal = AbortSignal.any([signal, deadline]);
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-dsh-"));
      try {
        const homeDir = path.join(root, "home");
        const workDir = path.join(root, "work");
        fs.mkdirSync(homeDir, { mode: 0o700 });
        fs.mkdirSync(workDir, { mode: 0o700 });
        const patchPath = path.join(root, "text-only.patch.yml");
        fs.writeFileSync(patchPath, deepSeekTextOnlyPatch(input), { mode: 0o600 });
        const env = {
          HOME: homeDir, USERPROFILE: homeDir, DSH_HOME: homeDir,
          TMPDIR: root, TMP: root, TEMP: root, [CHILD_KEY]: input.key,
          // Load the pinned native addon from the installed package on Workers with noexec /tmp.
          NARB_DISABLE_NATIVE_CACHE: "1",
          ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
          MY_MATE_NATIVE_SANDBOX: process.env.MY_MATE_NATIVE_SANDBOX,
        };
        const invocation = nativeSandboxInvocation(installed.node,
          [installed.cli, "--profile", "sdk-minimal", "--patch", patchPath], { cwd: root, env });
        const child = spawn(invocation.executable, invocation.args, {
          cwd: root, env, stdio: "pipe", windowsHide: true,
        });
        let output: Awaited<ReturnType<typeof runDeepSeekSdkTurn>>;
        try {
          output = await runDeepSeekSdkTurn(child, {
            cwd: workDir, model: input.model, maxTokens: input.maxTokens, prompt: input.prompt, signal: turnSignal,
          });
        } finally {
          await stopHarnessProcess(child);
        }
        turnSignal.throwIfAborted();
        const source = (kind: "usage" | "text" | "terminal") => ({
          provider: BACKEND, model: input.model, native_event_id: `${output.nativeEventId}:${kind}`, synthetic: false,
        });
        if (output.usage) {
          await emit({
            kind: "usage", summary: "DeepSeek Harness reported native token usage", source: source("usage"),
            usage: output.usage,
            inline_payload: { max_output_tokens: input.maxTokens, finish_reason: output.finishReason, reasoning_present: output.reasoningPresent },
          });
        } else await emitUnavailableNativeUsage(job, emit);
        const totalExceeded = input.remainingTotalTokens !== null && output.usage?.total_tokens != null &&
          output.usage.total_tokens > input.remainingTotalTokens;
        const outputExceeded = output.usage?.output_tokens != null && output.usage.output_tokens > input.maxTokens;
        const terminalMessage = totalExceeded ? "DeepSeek Harness exceeded the remaining total token budget."
          : output.finishReason === "max-tokens" || outputExceeded
            ? "DeepSeek Harness reached the SDK turn's output-token limit." : undefined;
        const text = output.text.replaceAll(input.key, "[REDACTED]");
        if (text.trim()) await emit({
          kind: "model_text", summary: text,
          inline_payload: { text, ...(terminalMessage ? { partial: true } : {}) },
          source: source("text"),
        });
        if (terminalMessage) await emit({ kind: "error", summary: terminalMessage, source: source("terminal") });
        turnSignal.throwIfAborted();
        return buildAgentHarnessResult({
          job, output: text, backend: BACKEND,
          terminalOutcome: terminalMessage ? "incomplete" : "completed",
          terminalMessage,
        });
      } catch (cause) {
        if (deadline.aborted && !signal.aborted) throw error("deepseek_harness_timeout", "DeepSeek Harness exceeded its Worker deadline.");
        throw cause;
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  };
}
