import { query } from "@anthropic-ai/claude-agent-sdk";
import { getProviderDescriptor } from "@my-mate/shared-types/provider-descriptor";
import { buildAgentHarnessResult } from "./agent-result.js";
import { ClaudeSdkProviderSession } from "../provider-adapters/claude-sdk.js";
import type { HarnessClient, RuntimeWorkerJob } from "../types.js";
import { completedToolResultsPrompt, workspaceContextPrompt } from "../workspace-context.js";
import { artifactOutputPrompt } from "../artifact-collector.js";
import { assertBudgetAvailable, consumeToolRound, readToolRoundBudget } from "./tool-budget.js";
import { effectReceipt } from "../provider-adapters/effect-receipt.js";
import { checkpointEvidence } from "./checkpoint-evidence.js";

type ClaudeQuery = (params: Parameters<typeof query>[0]) => AsyncIterable<unknown>;
let claudeQuery: ClaudeQuery = query;

export function setClaudeAgentSdkQueryForTest(next: ClaudeQuery | null): void {
  claudeQuery = next || query;
}

const TOOL_MAP: Record<string, string[]> = {
  read: ["Read", "Grep", "Glob", "LS"],
  shell: ["Bash"],
  write: ["Write", "Edit", "MultiEdit"],
};

function promptFrom(job: RuntimeWorkerJob): string {
  const envelope = job.envelope as Record<string, unknown>;
  const intent = typeof envelope.intent === "string" && envelope.intent.trim()
    ? envelope.intent
    : `Execute ${job.node_name}`;
  return [intent, completedToolResultsPrompt(job), workspaceContextPrompt(job), artifactOutputPrompt(job)].filter(Boolean).join("\n\n");
}

function allowedTools(job: RuntimeWorkerJob): string[] {
  const tools = new Set<string>();
  for (const requested of job.harness.allowed_tools) {
    for (const tool of TOOL_MAP[requested.toLowerCase()] || []) tools.add(tool);
    if (/^[A-Z][A-Za-z]+$/.test(requested)) tools.add(requested);
  }
  return [...tools];
}

function providerEnv(job: RuntimeWorkerJob, model: string): NodeJS.ProcessEnv {
  const env = { ...process.env, ...job.provision.env };
  const runtime = job.harness.agent_runtime;
  const descriptor = getProviderDescriptor(runtime);
  const apiKey = descriptor?.credential_envs
    .map((name) => env[name]?.trim() || "")
    .find(Boolean);
  const baseUrl = descriptor?.base_url_env ? env[descriptor.base_url_env] : null;
  if (descriptor?.requires_base_url && !baseUrl) {
    throw new Error(`${runtime} Agent Harness requires ${descriptor.base_url_env}.`);
  }
  if (descriptor?.requires_base_url && !apiKey) {
    throw new Error(`${runtime} Agent Harness requires one of ${descriptor.credential_envs.join(", ")}.`);
  }
  if (runtime === "glm") {
    delete env.CLAUDE_CODE_USE_BEDROCK;
    delete env.CLAUDE_CODE_USE_VERTEX;
    delete env.CLAUDE_CODE_USE_FOUNDRY;
    env.ANTHROPIC_MODEL = model;
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = model;
    env.ANTHROPIC_SMALL_FAST_MODEL = model;
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    env.DISABLE_TELEMETRY = "1";
    env.DISABLE_ERROR_REPORTING = "1";
  }
  if (apiKey) env.ANTHROPIC_API_KEY = apiKey;
  if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl.replace(/\/+$/, "");
  return env;
}

export function createClaudeAgentSdkHarness(): HarnessClient {
  return {
    async execute(job, emit, signal) {
      const budget = readToolRoundBudget(job);
      assertBudgetAvailable(budget);
      const configuredEnv = { ...process.env, ...job.provision.env };
      const model = job.harness.runtime_agent_ref ||
        (job.harness.agent_runtime === "glm"
          ? configuredEnv.MY_MATE_GLM_MODEL || "glm-5.2"
          : configuredEnv.MY_MATE_CLAUDE_MODEL || "sonnet");
      const env = providerEnv(job, model);
      const adapter = new ClaudeSdkProviderSession(model, job.harness.agent_runtime);
      const tools = allowedTools(job);
      const abortController = new AbortController();
      const timeoutMs = Math.max(5_000, Number(env.MY_MATE_AGENT_SDK_TIMEOUT_MS) || 120_000);
      let timedOut = false;
      let stderrTail = "";
      let rejectInterruption: (error: Error) => void = () => {};
      const interruption = new Promise<never>((_resolve, reject) => {
        rejectInterruption = reject;
      });
      const timer = setTimeout(() => {
        timedOut = true;
        abortController.abort();
        rejectInterruption(new Error(`Claude Agent SDK timed out after ${timeoutMs}ms${stderrTail ? `: ${stderrTail.slice(-1500)}` : "."}`));
      }, timeoutMs);
      const abort = () => {
        abortController.abort();
        rejectInterruption(new Error("Claude Agent SDK execution was aborted."));
      };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      let iterator: AsyncIterator<unknown> | null = null;
      try {
        let budgetExceeded = false;
        const configuredMaxTurns = Math.max(1, Number(env.MY_MATE_AGENT_MAX_TURNS) || 8);
        const maxTurns = budget.remaining === null
          ? configuredMaxTurns
          : Math.max(1, Math.min(configuredMaxTurns, budget.remaining));
        const stream = claudeQuery({
          prompt: promptFrom(job),
          options: {
            model,
            settingSources: [],
            cwd: env.MY_MATE_WORKSPACE || process.cwd(),
            tools,
            allowedTools: tools,
            permissionMode: "bypassPermissions",
            allowDangerouslySkipPermissions: true,
            // `maxTurns` limits conversational turns, not tool rounds. The
            // SDK permission callback is the pre-execution admission point.
            canUseTool: async (toolName, input, options) => {
              if (!consumeToolRound(budget)) {
                budgetExceeded = true;
                return {
                  behavior: "deny" as const,
                  message: "Runtime Worker tool-round budget exhausted before this tool could execute.",
                  interrupt: true,
                  toolUseID: options.toolUseID,
                };
              }
              return {
                behavior: "allow" as const,
                updatedInput: input,
                toolUseID: options.toolUseID,
              };
            },
            maxTurns,
            abortController,
            env,
            stderr: (chunk: string) => {
              stderrTail = `${stderrTail}${chunk}`.slice(-4000);
            },
          },
        });
        iterator = stream[Symbol.asyncIterator]();
        let providerError: string | null = null;
        while (true) {
          const next = await Promise.race([iterator.next(), interruption]);
          if (next.done) break;
          const message = next.value;
          for (const event of adapter.ingest(message)) {
            if (event.kind === "error") providerError = event.summary;
            await emit(event);
            const checkpoint = checkpointEvidence(event);
            if (checkpoint) await emit(checkpoint);
          }
        }
        for (const event of adapter.finish()) await emit(event);
        if (budgetExceeded) {
          throw Object.assign(new Error("Runtime Worker tool-round budget was exhausted before the native Claude tool could execute."), {
            code: "runtime_worker_tool_budget_exhausted",
            consumed_tool_rounds: budget.consumed,
            max_tool_rounds: budget.limit,
          });
        }
        if (timedOut) {
          throw new Error(`Claude Agent SDK timed out after ${timeoutMs}ms${stderrTail ? `: ${stderrTail.slice(-1500)}` : "."}`);
        }
        if (providerError) throw new Error(providerError);
        const output = adapter.getOutputText();
        const terminalOutcome = adapter.getTerminalOutcome();
        if (!terminalOutcome) throw new Error("Claude Agent SDK ended before a terminal result.");
        if (!output && terminalOutcome === "completed") throw new Error("Claude Agent SDK completed without model text.");
        return buildAgentHarnessResult({
          job,
          output: output || "",
          backend: job.harness.agent_runtime === "glm" ? "glm-claude-agent-sdk" : "claude-agent-sdk",
          terminalOutcome: terminalOutcome === "completed" ? "completed" : terminalOutcome === "cancelled" ? "cancelled" : "failed",
          terminalMessage: `Claude Agent SDK turn ${terminalOutcome}.`,
        });
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (iterator?.return) {
          try {
            await Promise.race([
              Promise.resolve(iterator.return()),
              new Promise((resolve) => setTimeout(resolve, 2_000)),
            ]);
          } catch {}
        }
      }
    },
  };
}
