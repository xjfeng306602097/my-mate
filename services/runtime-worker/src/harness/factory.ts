import { spawnSync } from "node:child_process";
import { getProviderDescriptor } from "@my-mate/shared-types/provider-descriptor";
import { runLocalHarness } from "./local.js";
import { runCommandHarness } from "./command.js";
import { createClaudeAgentSdkHarness, supportsClaudeSdkToolBudget } from "./claude-agent-sdk.js";
import { createCodexAppServerHarness } from "./codex-appserver.js";
import { createDeepSeekHarness, deepSeekHarnessAvailable } from "./deepseek.js";
import {
  emitSyntheticResultEvidence,
  emitUnavailableNativeUsage,
} from "./synthetic-evidence.js";
import { createProviderAdapterSession } from "../provider-adapters/registry.js";
import type { HarnessClient, HarnessResult, RuntimeWorkerJob } from "../types.js";
import { checkpointEvidence } from "./checkpoint-evidence.js";
import { assertBudgetAvailable, readToolRoundBudget } from "./tool-budget.js";

export type RuntimeWorkerHarness = HarnessClient;

let degradedHarnessFallbackCount = 0;

export interface RuntimeWorkerHarnessTelemetry {
  degraded_fallbacks: number;
}

const HARNESS_SCOPED_CAPABILITIES = new Set([
  "control.pause",
  "control.resume",
  "human-gate.native",
]);

const BASE_WORKER_CAPABILITIES = [
  "workspace",
  "artifacts",
  "handoff",
  "evidence",
  "control.cancel",
  "conversation.tools",
] as const;

export function getHarnessTelemetry(): RuntimeWorkerHarnessTelemetry {
  return { degraded_fallbacks: degradedHarnessFallbackCount };
}

function commandAvailable(command: string): boolean {
  const result = spawnSync(process.platform === "win32" ? "where.exe" : "which", [command], {
    windowsHide: true,
    stdio: "ignore",
  });
  return result.status === 0;
}

function hasCredential(runtime: string, env: NodeJS.ProcessEnv): boolean {
  return Boolean(getProviderDescriptor(runtime)?.credential_envs.some((name) => Boolean(env[name]?.trim())));
}

export function getSupportedHarnesses(env: NodeJS.ProcessEnv = process.env): string[] {
  const supported = ["local"];
  const codexCommand = getProviderDescriptor("codex")?.harness_command_env;
  const claudeCommand = getProviderDescriptor("claude-sdk")?.harness_command_env;
  const kimiCommand = getProviderDescriptor("kimi")?.harness_command_env;
  const glmCommand = getProviderDescriptor("glm")?.harness_command_env;
  if (env.MY_MATE_CODEX_BIN || (codexCommand && env[codexCommand]) || commandAvailable("codex")) {
    supported.push("codex");
  }
  if (env[claudeCommand || ""] || hasCredential("claude-sdk", env)) {
    supported.push("claude-sdk");
  }
  const glmConfigured = hasCredential("glm", env) && Boolean(
    getProviderDescriptor("glm")?.base_url_env &&
    env[getProviderDescriptor("glm")!.base_url_env!]?.trim(),
  );
  if ((glmCommand && env[glmCommand]) || glmConfigured) {
    supported.push("glm");
  }
  if (kimiCommand && env[kimiCommand]) {
    supported.push("kimi");
  }
  if (deepSeekHarnessAvailable()) supported.push("deepseek-harness");
  return supported;
}

/**
 * Worker-level capabilities are safe to advertise across every harness. A
 * control or human-gate capability is harness-scoped and must be read from
 * `harness_capabilities` for the runtime used by a job.
 */
export function getWorkerCapabilities(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = (env.MY_MATE_WORKER_CAPABILITIES || "")
    .split(/[\s,]+/)
    .map((value) => value.trim())
    .filter((value) => value && !HARNESS_SCOPED_CAPABILITIES.has(value));
  return [...new Set([...BASE_WORKER_CAPABILITIES, ...configured])];
}

export function getHarnessCapabilities(env: NodeJS.ProcessEnv = process.env): Record<string, {
  controls: Array<"pause" | "resume" | "cancel">;
  native_human_gate: boolean;
  tool_budget_admission: "pre_tool" | "unsupported";
}> {
  return Object.fromEntries(getSupportedHarnesses(env).map((runtime) => [runtime, {
    controls: runtime === "local" ? ["resume", "cancel"] : ["cancel"],
    native_human_gate: runtime === "local",
    // Local has no provider tools. Bounded Claude SDK jobs require the
    // bundled CLI with verified PreToolUse hook support.
    tool_budget_admission: runtime === "local" || runtime === "deepseek-harness" ||
      (runtime === "claude-sdk" && (env.MY_MATE_CLAUDE_HARNESS || "agent-sdk") !== "command" && supportsClaudeSdkToolBudget(runtime, env)) ||
      (runtime === "glm" && (env.MY_MATE_GLM_HARNESS || "agent-sdk") !== "command" && supportsClaudeSdkToolBudget(runtime, env))
      ? "pre_tool"
      : "unsupported",
  }]));
}

export function getMissingWorkerCapabilities(
  required: string[],
  runtime: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const workerCapabilities = new Set(getWorkerCapabilities(env));
  const harnessCapabilities = getHarnessCapabilities(env)[runtime];
  return required.filter((capability) => {
    if (capability === "human-gate.native") {
      return !harnessCapabilities?.native_human_gate;
    }
    if (capability.startsWith("control.")) {
      const control = capability.slice("control.".length);
      return !harnessCapabilities?.controls.includes(control as "pause" | "resume" | "cancel");
    }
    return !workerCapabilities.has(capability);
  });
}

function aggregateHarness(
  run: (job: RuntimeWorkerJob, options?: { signal?: AbortSignal }) => Promise<HarnessResult>,
): RuntimeWorkerHarness {
  return {
    async execute(job, emit, signal) {
      const result = await run(job, { signal });
      await emitSyntheticResultEvidence(job, result, emit);
      return result;
    },
  };
}

function nativeCommandHarness(command: string): RuntimeWorkerHarness {
  return {
    async execute(job, emit, signal) {
      const adapter = createProviderAdapterSession(job.harness.agent_runtime);
      if (!adapter) {
        const result = await runCommandHarness(job, command, { signal });
        await emitSyntheticResultEvidence(job, result, emit);
        return result;
      }
      const ingestLine = async (line: string) => {
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          return;
        }
        for (const event of adapter.ingest(value)) {
          await emit(event);
          const checkpoint = checkpointEvidence(event);
          if (checkpoint) await emit(checkpoint);
        }
      };
      const result = await runCommandHarness(job, command, {
        signal,
        onStdoutLine: ingestLine,
        afterStdout: async () => {
          for (const event of adapter.finish()) await emit(event);
        },
        selectOutput: () => adapter.getOutputText(),
        selectTerminalOutcome: () => adapter.getTerminalOutcome(),
        terminalPolicy: "native_event",
      });
      if (adapter.recognizedEventCount() === 0) {
        degradedHarnessFallbackCount += 1;
        await emit({
          kind: "degraded",
          summary: `No recognized ${job.harness.agent_runtime} Provider events were observed; using synthetic result evidence.`,
          source: {
            provider: job.harness.agent_runtime,
            model: null,
            native_event_id: null,
            synthetic: true,
          },
          inline_payload: {
            degraded: true,
            reason: "no_recognized_provider_events",
            fallback: "synthetic_result_evidence",
            recognized_event_count: adapter.recognizedEventCount(),
          },
        });
        await emitSyntheticResultEvidence(job, result, emit);
        return result;
      }
      await emitSyntheticResultEvidence(job, result, emit, {
        includeTerminal: false,
        includeUsage: false,
      });
      if (adapter.usageEventCount() === 0) await emitUnavailableNativeUsage(job, emit);
      return result;
    },
  };
}

export function getHarness(job: RuntimeWorkerJob): RuntimeWorkerHarness {
  const snapshot = (job.envelope as { input_payload?: Record<string, unknown> }).input_payload?.task_context_snapshot;
  const env = { ...process.env, ...job.provision.env };
  const contextReaderSupported = job.harness.agent_runtime === "codex" && (env.MY_MATE_CODEX_HARNESS || "app-server") !== "command" ||
    job.harness.agent_runtime === "claude-sdk" && (env.MY_MATE_CLAUDE_HARNESS || "agent-sdk") !== "command" ||
    job.harness.agent_runtime === "glm" && (env.MY_MATE_GLM_HARNESS || "agent-sdk") !== "command";
  if (job.tool_bridge && !contextReaderSupported) return {
    async execute() {
      throw Object.assign(new Error("This Worker command harness cannot execute scoped conversation tools."), { code: "runtime_worker_tool_bridge_unsupported" });
    },
  };
  if (snapshot && !contextReaderSupported) return {
    async execute() {
      throw Object.assign(new Error("This Worker harness cannot read required frozen task inputs."), { code: "agent_task_context_reader_unavailable" });
    },
  };
  if (job.harness.agent_runtime === "local") {
    return aggregateHarness(runLocalHarness);
  }
  if (job.harness.agent_runtime === "deepseek-harness") return createDeepSeekHarness();

  if (
    job.harness.agent_runtime === "codex" &&
    (env.MY_MATE_CODEX_HARNESS || "app-server") !== "command"
  ) {
    return createCodexAppServerHarness();
  }

  if (job.harness.agent_runtime === "claude-sdk" || job.harness.agent_runtime === "glm") {
    const mode = job.harness.agent_runtime === "glm"
      ? env.MY_MATE_GLM_HARNESS
      : env.MY_MATE_CLAUDE_HARNESS;
    if ((mode || "agent-sdk") !== "command") return createClaudeAgentSdkHarness();
    const budget = readToolRoundBudget(job);
    assertBudgetAvailable(budget);
    if (budget.remaining !== null) {
      throw Object.assign(new Error("Command-mode Claude and GLM cannot enforce a finite tool budget."), {
        code: "runtime_worker_tool_budget_requires_direct_boundary",
        max_tool_rounds: budget.limit,
      });
    }
  }

  const commandEnv = getProviderDescriptor(job.harness.agent_runtime)?.harness_command_env;
  const command = commandEnv ? process.env[commandEnv] : null;
  if (command) {
    return nativeCommandHarness(command);
  }

  return {
    async execute() {
      throw new Error(`Unsupported runtime worker harness: ${job.harness.agent_runtime}`);
    },
  };
}
