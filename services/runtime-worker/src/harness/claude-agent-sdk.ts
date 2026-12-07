import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { Ajv } from "ajv";
import { getProviderDescriptor } from "@my-mate/shared-types/provider-descriptor";
import { buildAgentHarnessResult } from "./agent-result.js";
import { ClaudeSdkProviderSession } from "../provider-adapters/claude-sdk.js";
import type { HarnessClient, RuntimeWorkerJob } from "../types.js";
import { completedToolResultsPrompt, workspaceContextPrompt } from "../workspace-context.js";
import { artifactOutputPrompt } from "../artifact-collector.js";
import { assertBudgetAvailable, consumeToolRound, readToolRoundBudget } from "./tool-budget.js";
import { effectReceipt } from "../provider-adapters/effect-receipt.js";
import { checkpointEvidence } from "./checkpoint-evidence.js";
import { createTaskContextReader, taskContextToolName } from "./task-context.js";
import { createConversationTools } from "./conversation-tools.js";
import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { nativeSandboxInvocation } from "@my-mate/execution-runtime/native-sandbox";
import { providerExecutionFailure } from "../provider-adapters/utils.js";

type ClaudeQuery = (params: Parameters<typeof query>[0]) => AsyncIterable<unknown>;
let claudeQuery: ClaudeQuery = query;
const sdkVersion = createRequire(import.meta.url)("@anthropic-ai/claude-agent-sdk/package.json").version;

export function supportsClaudeSdkToolBudget(runtime: "claude-sdk" | "glm", env: NodeJS.ProcessEnv): boolean {
  if (sdkVersion !== "0.1.77" || env.MY_MATE_CLAUDE_CODE_EXECUTABLE) return false;
  const baseUrl = runtime === "glm" ? env.MY_MATE_GLM_ANTHROPIC_BASE_URL : env.ANTHROPIC_BASE_URL;
  // Claude Code may load remote managed policy from the first-party endpoint.
  // Managed policy can suppress SDK callbacks before tool execution.
  const endpoint = baseUrl ? URL.parse(baseUrl) : null;
  if (!endpoint || endpoint.host === "api.anthropic.com") return false;
  const managedSettings = process.platform === "win32"
    ? ["C:/Program Files/ClaudeCode/managed-settings.json", "C:/ProgramData/ClaudeCode/managed-settings.json"]
    : [process.platform === "darwin" ? "/Library/Application Support/ClaudeCode/managed-settings.json" : "/etc/claude-code/managed-settings.json"];
  return managedSettings.every((file) => {
    try {
      lstatSync(file);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  });
}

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
    async execute(job, emit, signal, context) {
      const budget = readToolRoundBudget(job);
      assertBudgetAvailable(budget);
      const configuredEnv = { ...process.env, ...job.provision.env };
      const runtime = job.harness.agent_runtime === "glm" ? "glm" : "claude-sdk";
      if (budget.remaining !== null && !supportsClaudeSdkToolBudget(runtime, configuredEnv)) {
        throw Object.assign(new Error("Finite tool budgets require bundled Claude Code in a configuration where managed settings cannot suppress admission hooks."), {
          code: "runtime_worker_tool_budget_requires_direct_boundary",
          max_tool_rounds: budget.limit,
        });
      }
      const model = job.harness.runtime_agent_ref ||
        (job.harness.agent_runtime === "glm"
          ? configuredEnv.MY_MATE_GLM_MODEL || "glm-5.2"
          : configuredEnv.MY_MATE_CLAUDE_MODEL || "sonnet");
      const env = providerEnv(job, model);
      const adapter = new ClaudeSdkProviderSession(model, job.harness.agent_runtime);
      const tools = allowedTools(job);
      const contextReader = createTaskContextReader(job, emit);
      const conversationTools = createConversationTools(job, emit, signal, context);
      const conversationToolNames = new Set(conversationTools?.definitions.map(tool => `mcp__conversation__${tool.name}`) || []);
      const contextTool = `mcp__task_context__${taskContextToolName}`;
      const contextNativeIds = new Set<string>();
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
      let providerError: string | null = null;
      let budgetExceeded = false;
      const budgetFailure = () => Object.assign(new Error("Runtime Worker tool-round budget was exhausted before the native Claude tool could execute."), {
        code: "runtime_worker_tool_budget_exhausted",
        consumed_tool_rounds: budget.consumed,
        max_tool_rounds: budget.limit,
      });
      try {
        const maxTurns = Math.max(1, Number(env.MY_MATE_AGENT_MAX_TURNS) || 8);
        const stream = claudeQuery({
          prompt: [promptFrom(job), contextReader?.prompt].filter(Boolean).join("\n\n"),
          options: {
            model,
            ...(env.MY_MATE_CLAUDE_CODE_EXECUTABLE ? { pathToClaudeCodeExecutable: env.MY_MATE_CLAUDE_CODE_EXECUTABLE } : {}),
            settingSources: [],
            cwd: env.MY_MATE_WORKSPACE || process.cwd(),
            tools,
            allowedTools: [...tools, ...(contextReader ? [contextTool] : []), ...conversationToolNames],
            mcpServers: {
              ...(conversationTools ? { conversation: createSdkMcpServer({ name: "conversation", tools: conversationTools.definitions.map(definition => {
                const validate = new Ajv({ strict: false, allErrors: true }).compile(definition.input_schema);
                const objectSchema = z.fromJSONSchema({ type: "object", properties: definition.input_schema.properties || {},
                  required: definition.input_schema.required || [], additionalProperties: definition.input_schema.additionalProperties ?? true } as Parameters<typeof z.fromJSONSchema>[0]) as z.ZodObject<z.ZodRawShape>;
                return tool(definition.name, definition.description, objectSchema.shape, async (args, extra) => {
                  if (!validate(args)) return { content: [{ type: "text" as const, text: `Invalid tool arguments: ${JSON.stringify(validate.errors)}` }], isError: true };
                  if (!consumeToolRound(budget)) {
                    budgetExceeded = true;
                    return { content: [{ type: "text" as const, text: "Runtime Worker tool-round budget exhausted before execution." }], isError: true };
                  }
                  const requestId = (extra as { requestId?: string | number } | undefined)?.requestId;
                  try {
                    const result = await conversationTools.execute(definition.name, args, requestId === undefined ? undefined : `${job.tool_bridge!.bridge_id}:mcp:${requestId}`);
                    return { content: [
                      { type: "text" as const, text: JSON.stringify(result.content) },
                      ...(result.images || []).map(image => ({ type: "image" as const, data: image.data, mimeType: image.mime_type })),
                    ], isError: result.is_error };
                  } catch (error) {
                    // MCP can convert handler exceptions into a tool error.
                    // Abort the provider too so it cannot retry an uncertain
                    // Desktop mutation under a newly generated call identity.
                    abortController.abort();
                    rejectInterruption(error instanceof Error ? error : new Error(String(error)));
                    throw error;
                  }
                });
              }) }) } : {}),
              ...(contextReader ? { task_context: createSdkMcpServer({ name: "task_context", tools: [tool(taskContextToolName,
              "Read a bounded page of this job's verified frozen task inputs.",
              { context_ref: z.string(), offset: z.number().int().min(0).optional(), max_chars: z.number().int().min(1).max(16_000).optional() },
              async (args) => {
                if (!consumeToolRound(budget)) {
                  budgetExceeded = true;
                  return { content: [{ type: "text" as const, text: "Runtime Worker tool-round budget exhausted." }], isError: true };
                }
                const result = await contextReader.read(args);
                return { content: [{ type: "text" as const, text: JSON.stringify(result) }], isError: result.ok !== true };
              })] }) } : {}),
            },
            permissionMode: "bypassPermissions",
            allowDangerouslySkipPermissions: true,
            ...(budget.remaining === null ? {} : {
              strictMcpConfig: true,
              hooks: {
                PreToolUse: [{ hooks: [async (input) => {
                  if (input.hook_event_name !== "PreToolUse") return {};
                  const name = input.tool_name;
                  // The Worker-owned MCP handlers count at their execution boundary.
                  if ((contextReader && name === contextTool) || conversationToolNames.has(name)) return {};
                  if (consumeToolRound(budget)) return {};
                  budgetExceeded = true;
                  return {
                    hookSpecificOutput: {
                      hookEventName: "PreToolUse" as const,
                      permissionDecision: "deny" as const,
                      permissionDecisionReason: "Runtime Worker tool-round budget exhausted before this tool could execute.",
                    },
                  };
                }] }],
              },
            }),
            maxTurns,
            abortController,
            env,
            ...(env.MY_MATE_NATIVE_SANDBOX && env.MY_MATE_NATIVE_SANDBOX !== "none" || process.env.MY_MATE_NATIVE_SANDBOX === "landlock" ? {
              spawnClaudeCodeProcess: (options: { command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) => {
                const cwd = options.cwd || process.cwd();
                const invocation = nativeSandboxInvocation(options.command, options.args, { cwd, env: options.env });
                const child = spawn(invocation.executable, invocation.args, { cwd, env: options.env, signal: options.signal, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
                child.stderr.on("data", (chunk: Buffer) => { stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-4000); });
                return child;
              },
            } : {}),
            stderr: (chunk: string) => {
              stderrTail = `${stderrTail}${chunk}`.slice(-4000);
            },
          },
        });
        iterator = stream[Symbol.asyncIterator]();
        while (true) {
          const next = await Promise.race([iterator.next(), interruption]);
          if (next.done) break;
          const message = next.value;
          for (const event of adapter.ingest(message)) {
            const payload = event.inline_payload as { id?: string; name?: string } | undefined;
            if (event.kind === "tool_call" && payload?.name && (payload.name === contextTool || conversationToolNames.has(payload.name)) && payload.id) contextNativeIds.add(payload.id);
            if ((event.kind === "tool_call" || event.kind === "tool_result") && payload?.id && contextNativeIds.has(payload.id)) continue;
            if (event.kind === "error") providerError = event.summary;
            await emit(event);
            const checkpoint = checkpointEvidence(event);
            if (checkpoint) await emit(checkpoint);
          }
        }
        for (const event of adapter.finish()) await emit(event);
        if (budgetExceeded) throw budgetFailure();
        if (timedOut) {
          throw new Error(`Claude Agent SDK timed out after ${timeoutMs}ms${stderrTail ? `: ${stderrTail.slice(-1500)}` : "."}`);
        }
        if (providerError) throw new Error(providerError);
        const output = adapter.getOutputText();
        const terminalOutcome = adapter.getTerminalOutcome();
        if (!output && terminalOutcome === "completed") throw new Error("Claude Agent SDK completed without model text.");
        return buildAgentHarnessResult({
          job,
          output: output || "",
          backend: job.harness.agent_runtime === "glm" ? "glm-claude-agent-sdk" : "claude-agent-sdk",
          terminalOutcome: terminalOutcome === "completed" && contextReader && !contextReader.wasRead() ? "incomplete" : terminalOutcome || "incomplete",
          terminalMessage: `Claude Agent SDK turn ${terminalOutcome}.`,
        });
      } catch (error) {
        if (signal.aborted || (error as { code?: unknown } | null)?.code) throw error;
        if (budgetExceeded) throw budgetFailure();
        throw providerExecutionFailure(error, [providerError, stderrTail].filter(Boolean).join("\n"), env);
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
