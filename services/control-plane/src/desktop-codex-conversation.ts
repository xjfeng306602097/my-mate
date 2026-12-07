import { mkdtemp, rmdir } from "node:fs/promises";
import { addAbortListener } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveAgentDagExecutionBoundary } from "./config.js";
import { CONVERSATION_TIMEOUT_MS } from "./conversation-provider-http.js";
import { getRequestAuthContext } from "./request-security.js";
import { resolveIsolationMode, spawnIsolated, type IsolationMode } from "./spawn-isolated.js";
import type { ProviderConversationMessage } from "./conversation-provider.js";
import type { ProviderRoundResult } from "./conversation-provider-wire.js";
import type { ProviderConnectionRecord } from "./types.js";

// An underscore keeps this virtual identity outside the persisted registry's slug namespace.
import { DESKTOP_CLAUDE_CONNECTION_ID, DESKTOP_CODEX_CONNECTION_ID } from "./agent-execution-route.js";
export { DESKTOP_CODEX_CONNECTION_ID, DESKTOP_CLAUDE_CONNECTION_ID, isDesktopAgentConnection } from "./agent-execution-route.js";
// Native CLIs account for their own startup context as well as the Task transcript.
const INPUT_LIMIT = 32_000;
const OUTPUT_LIMIT = 4_096;
const initializedAt = new Date().toISOString();

export type DesktopLocalAgentKind = "codex" | "claude";

export type DesktopLocalAgentUnavailableReason =
  | "unsupported_platform"
  | "desktop_runtime_disabled"
  | "production_mode_blocked"
  | "untrusted_execution_profile"
  | "isolation_mode_blocked"
  | "execution_boundary_unsupported"
  | "unauthorized_request_context"
  | "binary_not_configured"
  | "binary_path_invalid";

export interface DesktopLocalAgentRuntimeOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  authContext?: ReturnType<typeof getRequestAuthContext>;
}

export interface DesktopLocalAgentCapabilities {
  agent: DesktopLocalAgentKind;
  connection_id: string;
  label: string;
  platform: NodeJS.Platform;
  platform_label: string;
  platform_supported: boolean;
  available: boolean;
  unavailable_reason: DesktopLocalAgentUnavailableReason | null;
  isolation_mode: IsolationMode;
  binary_env: "MY_MATE_DESKTOP_CODEX_BINARY" | "MY_MATE_DESKTOP_CLAUDE_BINARY";
  binary_configured: boolean;
  read_only: true;
  tool_capable: false;
  capabilities: {
    generation: boolean;
    tool_definitions: false;
    tool_continuation: false;
  };
  recommended_setup_path: string;
  recommended_preset_id: "openai" | "anthropic";
}

const SUPPORTED_DESKTOP_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set([
  "win32",
  "darwin",
  "linux",
]);

export function desktopPlatformLabel(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return "Windows Desktop";
  if (platform === "darwin") return "macOS Desktop";
  if (platform === "linux") return "Linux Desktop";
  return "Desktop";
}

function desktopBinaryEnvVar(
  agent: DesktopLocalAgentKind,
): "MY_MATE_DESKTOP_CODEX_BINARY" | "MY_MATE_DESKTOP_CLAUDE_BINARY" {
  return agent === "codex" ? "MY_MATE_DESKTOP_CODEX_BINARY" : "MY_MATE_DESKTOP_CLAUDE_BINARY";
}

function isValidDesktopBinaryPath(binary: string, platform: NodeJS.Platform): boolean {
  if (!binary || binary.includes("\0") || /[\r\n]/u.test(binary)) return false;
  if (platform === "win32") {
    return /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(binary) && path.win32.isAbsolute(binary) && /\.exe$/iu.test(binary);
  }
  if (platform === "darwin" || platform === "linux") {
    return path.posix.isAbsolute(binary) && !binary.endsWith("/");
  }
  return false;
}

interface DesktopAgentRuntimeEvaluation {
  platform: NodeJS.Platform;
  platformSupported: boolean;
  isolationMode: IsolationMode;
  binaryEnv: "MY_MATE_DESKTOP_CODEX_BINARY" | "MY_MATE_DESKTOP_CLAUDE_BINARY";
  binaryConfigured: boolean;
  binary: string | null;
  authContext: ReturnType<typeof getRequestAuthContext>;
  unavailableReason: DesktopLocalAgentUnavailableReason | null;
}

function evaluateDesktopAgentRuntime(
  agent: DesktopLocalAgentKind,
  options: DesktopLocalAgentRuntimeOptions = {},
): DesktopAgentRuntimeEvaluation {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const authContext = options.authContext !== undefined ? options.authContext : getRequestAuthContext();
  const binaryEnv = desktopBinaryEnvVar(agent);
  const rawBinary = (env[binaryEnv] || "").trim();
  const platformSupported = SUPPORTED_DESKTOP_PLATFORMS.has(platform);
  const binaryConfigured = Boolean(rawBinary) && isValidDesktopBinaryPath(rawBinary, platform);
  const isolationMode = resolveIsolationMode({ platform, env });

  const fail = (reason: DesktopLocalAgentUnavailableReason): DesktopAgentRuntimeEvaluation => ({
    platform,
    platformSupported,
    isolationMode,
    binaryEnv,
    binaryConfigured,
    binary: null,
    authContext,
    unavailableReason: reason,
  });

  if (!platformSupported) return fail("unsupported_platform");
  if (env.MY_MATE_DESKTOP_RUNTIME !== "1") return fail("desktop_runtime_disabled");
  if (env.NODE_ENV === "production") return fail("production_mode_blocked");

  const rawIsolationOverride = (env.MY_MATE_ISOLATION_MODE || "").trim().toLowerCase();
  if (rawIsolationOverride === "disabled") return fail("isolation_mode_blocked");

  const executionProfile = (env.MY_MATE_EXECUTION_PROFILE || "trusted-local").trim();
  if (executionProfile === "disabled") return fail("isolation_mode_blocked");
  if (executionProfile !== "trusted-local") return fail("untrusted_execution_profile");

  const expectedIsolationMode: IsolationMode = platform === "win32" ? "job_object" : "native";
  if (isolationMode !== expectedIsolationMode) return fail("isolation_mode_blocked");

  let boundary: string;
  try {
    boundary = resolveAgentDagExecutionBoundary(env.MY_MATE_AGENT_DAG_EXECUTION_BOUNDARY, env.NODE_ENV);
  } catch {
    return fail("execution_boundary_unsupported");
  }
  if (boundary !== "control-plane-in-process") return fail("execution_boundary_unsupported");

  if (
    authContext?.auth_method !== "development" ||
    authContext.principal.principal_type !== "development" ||
    authContext.selected_workspace.role !== "owner"
  ) {
    return fail("unauthorized_request_context");
  }

  if (!rawBinary) return fail("binary_not_configured");
  if (!binaryConfigured) return fail("binary_path_invalid");

  return {
    platform,
    platformSupported,
    isolationMode,
    binaryEnv,
    binaryConfigured,
    binary: rawBinary,
    authContext,
    unavailableReason: null,
  };
}

function desktopAgentBinary(
  agent: DesktopLocalAgentKind,
  options?: DesktopLocalAgentRuntimeOptions,
): string | null {
  return evaluateDesktopAgentRuntime(agent, options).binary;
}

function buildRecommendedSetupPath(
  agent: DesktopLocalAgentKind,
  evaluation: DesktopAgentRuntimeEvaluation,
): string {
  const claude = agent === "claude";
  const label = claude ? "Claude Code" : "Codex";
  const presetLabel = claude ? "Anthropic Claude" : "OpenAI";
  const platformLabel = desktopPlatformLabel(evaluation.platform);

  if (evaluation.binary) {
    return `Local ${label} on ${platformLabel} is ready for read-only text conversations. For tool-capable agents and workflows, add an API connection using the ${presetLabel} preset in Provider & Skills.`;
  }
  if (evaluation.unavailableReason === "unsupported_platform") {
    return `Local ${label} Desktop transport is supported on Windows, macOS, and Linux Desktop. Configure an API connection using the ${presetLabel} preset in Provider & Skills instead.`;
  }
  if (
    evaluation.unavailableReason === "binary_not_configured" ||
    evaluation.unavailableReason === "binary_path_invalid"
  ) {
    return claude
      ? `Install Claude Code CLI, sign in with \`claude auth login\`, and restart ${platformLabel}, or configure an ${presetLabel} API connection in Provider & Skills for full tool-capable workflows.`
      : `Install the Codex CLI, sign in with \`codex login\`, and restart ${platformLabel}, or configure an ${presetLabel} API connection in Provider & Skills for full tool-capable workflows.`;
  }
  if (
    evaluation.unavailableReason === "production_mode_blocked" ||
    evaluation.unavailableReason === "untrusted_execution_profile" ||
    evaluation.unavailableReason === "isolation_mode_blocked" ||
    evaluation.unavailableReason === "execution_boundary_unsupported"
  ) {
    return `Switch to the trusted-local ${platformLabel} profile to use read-only local ${label}, or configure a managed ${presetLabel} API connection in Provider & Skills for full tool-capable execution.`;
  }
  return `Launch ${platformLabel} with an owner development session to use read-only local ${label}, or configure an ${presetLabel} API connection in Provider & Skills.`;
}

/** Reports cross-platform availability, read-only capabilities, and setup guidance for a local Desktop CLI. */
export function getDesktopLocalAgentCapabilities(
  agent: DesktopLocalAgentKind,
  options?: DesktopLocalAgentRuntimeOptions,
): DesktopLocalAgentCapabilities {
  const evaluation = evaluateDesktopAgentRuntime(agent, options);
  const claude = agent === "claude";
  const available = evaluation.binary !== null;
  return {
    agent,
    connection_id: claude ? DESKTOP_CLAUDE_CONNECTION_ID : DESKTOP_CODEX_CONNECTION_ID,
    label: claude ? "Claude Code" : "Codex",
    platform: evaluation.platform,
    platform_label: desktopPlatformLabel(evaluation.platform),
    platform_supported: evaluation.platformSupported,
    available,
    unavailable_reason: evaluation.unavailableReason,
    isolation_mode: evaluation.isolationMode,
    binary_env: evaluation.binaryEnv,
    binary_configured: evaluation.binaryConfigured,
    read_only: true,
    tool_capable: false,
    capabilities: {
      generation: available,
      tool_definitions: false,
      tool_continuation: false,
    },
    recommended_setup_path: buildRecommendedSetupPath(agent, evaluation),
    recommended_preset_id: claude ? "anthropic" : "openai",
  };
}

/** A selectable Desktop transport, kept out of automatic provider routing and registry storage. */
export function getDesktopAgentConnection(agent: DesktopLocalAgentKind): ProviderConnectionRecord | null {
  const evaluation = evaluateDesktopAgentRuntime(agent);
  if (!evaluation.binary || !evaluation.authContext) return null;
  const claude = agent === "claude";
  const label = claude ? "Claude Code" : "Codex";
  const model = `${agent}-default`;
  return {
    connection_id: claude ? DESKTOP_CLAUDE_CONNECTION_ID : DESKTOP_CODEX_CONNECTION_ID,
    workspace_id: evaluation.authContext.selected_workspace.workspace_id,
    name: `${label} on this computer (read-only)`,
    agent_runtime: claude ? "claude-sdk" : "codex",
    provider: `desktop-local-${agent}`,
    protocol: claude ? "anthropic-messages" : "codex-appserver",
    base_url: null,
    models: [model], default_model: model,
    model_descriptors: [{ model, context_window: INPUT_LIMIT, max_output_tokens: OUTPUT_LIMIT }],
    max_input_tokens: INPUT_LIMIT, max_output_tokens: OUTPUT_LIMIT,
    context_compression_enabled: false, context_compression_threshold_percent: 80,
    max_continuation_rounds: 0, max_tool_rounds: 0,
    credential_source: "environment", credential_env: claude ? "MY_MATE_DESKTOP_CLAUDE_BINARY" : "MY_MATE_DESKTOP_CODEX_BINARY",
    verification: {
      status: "verified", tested_at: initializedAt, detail: `Desktop read-only ${label} transport`, duration_ms: 0, model,
      capabilities: { generation: true, tool_definitions: false, tool_continuation: false },
      timings: { model_catalog_ms: null, tool_call_ms: null, tool_continuation_ms: null },
    },
    status: "active", metadata: { desktop_local: true }, created_at: initializedAt, updated_at: initializedAt,
  };
}

export function getDesktopCodexConnection(): ProviderConnectionRecord | null {
  return getDesktopAgentConnection("codex");
}

function failure(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

type DesktopTurn = {
  system: string;
  history: ProviderConversationMessage[];
  signal?: AbortSignal;
  toolsEnabled: boolean;
  requiredToolName?: string;
  firstResponseTimeoutMs: number;
  maxOutputTokens?: number;
  onDelta?: (text: string) => void | Promise<void>;
};

const localAgentEnvironment = () => Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(?:PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|LOCALAPPDATA|APPDATA|PROGRAMDATA|TEMP|TMP|TMPDIR|XDG_CONFIG_HOME|XDG_CACHE_HOME|XDG_DATA_HOME|XDG_STATE_HOME|USER|LOGNAME|LANG|LC_ALL|CODEX_HOME|CLAUDE_CONFIG_DIR|SSL_CERT_FILE|SSL_CERT_DIR|HTTPS_PROXY|HTTP_PROXY|NO_PROXY)$/iu.test(key)));

function localAgentPrompt(input: DesktopTurn): string {
  const history = input.history.filter(message => message.role === "user" || message.role === "assistant");
  return `${input.system}\n\nConversation transcript (roles and content are JSON):\n${JSON.stringify(history.map(message => ({ role: message.role, content: message.content })))}\n\nAnswer the latest user turn with text only.`;
}

type DesktopEvent = Record<string, unknown> & { type: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isDesktopEvent(value: unknown): value is DesktopEvent {
  const record = asRecord(value);
  return record !== null && typeof record.type === "string";
}

async function runDesktopEvents(
  agent: DesktopLocalAgentKind,
  binary: string,
  args: string[],
  input: DesktopTurn,
  consume: (event: DesktopEvent, emit: (delta: string) => void) => void,
  complete: (emit: (delta: string) => void) => ProviderRoundResult,
): Promise<ProviderRoundResult> {
  const label = agent === "codex" ? "Codex" : "Claude Code";
  const env = localAgentEnvironment();
  if (agent === "claude") env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(Math.min(input.maxOutputTokens ?? OUTPUT_LIMIT, OUTPUT_LIMIT));
  const prompt = localAgentPrompt(input);
  if (Buffer.byteLength(prompt, "utf8") > 128_000) throw failure(`desktop_${agent}_input_limit`, `This conversation exceeds the local ${label} input limit.`);
  input.signal?.throwIfAborted();
  const cwd = await mkdtemp(path.join(tmpdir(), `my-mate-${agent}-`));
  const controller = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal;
  const started = performance.now();
  const timing: NonNullable<ProviderRoundResult["stream_timing"]> = {
    first_content_ms: null, first_reasoning_ms: null, stream_callback_ms: 0, stream_chunks: 0, stream_characters: 0,
  };
  const firstTimer = setTimeout(() => {
    controller.abort(Object.assign(failure("conversation_provider_first_response_timeout", `Local ${label} did not start its answer in time.`),
      { timeout_ms: input.firstResponseTimeoutMs }));
  }, input.firstResponseTimeoutMs);
  const roundTimer = setTimeout(() => {
    controller.abort(Object.assign(failure("conversation_turn_timeout", `Local ${label} did not complete its answer before the round deadline.`),
      { timeout_ms: CONVERSATION_TIMEOUT_MS }));
  }, CONVERSATION_TIMEOUT_MS);
  let delivered = Promise.resolve();
  const emit = (delta: string) => {
    if (!delta || signal.aborted) return;
    if (timing.first_content_ms === null && delta.trim()) {
      timing.first_content_ms = performance.now() - started;
      clearTimeout(firstTimer);
    }
    timing.stream_chunks++;
    timing.stream_characters += delta.length;
    delivered = delivered.then(async () => {
      if (signal.aborted) return;
      const callbackStarted = performance.now();
      try { await input.onDelta?.(delta); }
      finally { timing.stream_callback_ms += performance.now() - callbackStarted; }
    }).catch(error => controller.abort(error));
  };
  const consumeLine = (line: string) => {
    if (!line.trim()) return;
    let event: DesktopEvent;
    try {
      const value: unknown = JSON.parse(line);
      if (!isDesktopEvent(value)) throw new Error();
      event = value;
    } catch {
      throw failure(`desktop_${agent}_invalid_output`, `Local ${label} returned an invalid event.`);
    }
    consume(event, emit);
  };
  let pending = "";
  try {
    signal.throwIfAborted();
    const processResult = await spawnIsolated(binary, args, {
      cwd, input: prompt, env, signal,
      // Claude includes protocol metadata on every token event as well as the complete answer.
      maxBuffer: agent === "claude" ? 4 * 1024 * 1024 : 512 * 1024,
      onStdout: chunk => {
        pending += chunk;
        const lines = pending.split("\n");
        pending = lines.pop()!;
        for (const line of lines) consumeLine(line);
      },
    });
    signal.throwIfAborted();
    if (processResult.code !== 0) throw failure(`desktop_${agent}_execution_failed`, `Local ${label} did not complete. Check its version and sign-in in Provider & Skills.`);
    consumeLine(pending);
    const result = complete(emit);
    let abortListener: ReturnType<typeof addAbortListener> | undefined;
    try {
      await Promise.race([delivered, new Promise<never>((_resolve, reject) => {
        abortListener = addAbortListener(signal, () => reject(signal.reason));
      })]);
      signal.throwIfAborted();
    } finally {
      abortListener?.[Symbol.dispose]();
    }
    return { ...result, stream_timing: timing };
  } catch (error) {
    // Stop any queued output from an invalid or interrupted stream.
    controller.abort(error);
    if (error && typeof error === "object") Object.assign(error, { provider_stream_timing: timing });
    throw error;
  } finally {
    clearTimeout(firstTimer);
    clearTimeout(roundTimer);
    await rmdir(cwd).catch(() => undefined);
  }
}

export async function runDesktopCodexRound(input: DesktopTurn): Promise<ProviderRoundResult> {
  const binary = desktopAgentBinary("codex");
  if (!binary) {
    throw failure(
      "desktop_codex_unavailable",
      `The local Codex transport is unavailable. Open the trusted ${desktopPlatformLabel()} profile or select another model.`,
    );
  }
  if (input.toolsEnabled || input.requiredToolName) throw failure("desktop_codex_tools_unavailable", "Local Codex supports read-only text conversations. Choose a tool-capable model for this task.");
  let text = "";
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  const emittedItems = new Set<string>();
  return runDesktopEvents("codex", binary, ["exec", "--json", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check",
    "--sandbox", "read-only", "--disable", "shell_tool", "--disable", "plugins", "--disable", "hooks", "--disable", "multi_agent",
    "-c", "mcp_servers={}", "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0", "-"], input, (event, emit) => {
    const item = asRecord(event.item);
    const itemType = typeof item?.type === "string" ? item.type : "";
    if (event.type.startsWith("item.") && !["reasoning", "agent_message", "todo_list"].includes(itemType)) {
      throw failure("desktop_codex_unexpected_item", "Local Codex returned an operation outside the read-only conversation contract.");
    }
    // exec --json exposes completed message items. Item updates are snapshots.
    if (event.type === "item.completed" && itemType === "agent_message" &&
        typeof item?.id === "string" && typeof item.text === "string" && item.text.trim() && !emittedItems.has(item.id)) {
      emittedItems.add(item.id);
      const delta = text ? `\n\n${item.text}` : item.text;
      text += delta;
      emit(delta);
    }
    if (event.type === "turn.completed") {
      const usage = asRecord(event.usage);
      inputTokens = typeof usage?.input_tokens === "number" && Number.isFinite(usage.input_tokens) ? usage.input_tokens : null;
      outputTokens = typeof usage?.output_tokens === "number" && Number.isFinite(usage.output_tokens) ? usage.output_tokens : null;
    }
  }, () => {
    if (!text.trim() || inputTokens === null || outputTokens === null) throw failure("desktop_codex_incomplete", "Local Codex did not return a complete answer and usage receipt.");
    if (inputTokens > INPUT_LIMIT) throw failure("desktop_codex_input_limit", "Local Codex exceeded this conversation's input limit.");
    if (outputTokens > Math.min(input.maxOutputTokens ?? OUTPUT_LIMIT, OUTPUT_LIMIT)) throw failure("desktop_codex_output_limit", "Local Codex exceeded this conversation's output limit.");
    return { text, responseModel: null, inputTokens, outputTokens, finishReason: "stop", toolCalls: [] };
  });
}

export async function runDesktopClaudeRound(input: DesktopTurn): Promise<ProviderRoundResult> {
  const binary = desktopAgentBinary("claude");
  if (!binary) {
    throw failure(
      "desktop_claude_unavailable",
      `Open a trusted ${desktopPlatformLabel()} profile and sign in to Claude Code.`,
    );
  }
  if (input.toolsEnabled || input.requiredToolName) throw failure("desktop_claude_tools_unavailable", "Local Claude Code supports read-only text conversations.");
  let streamed = "";
  let receipt: DesktopEvent | undefined;
  let exhaustedOutput = false;
  // An operator can choose an official Claude model for this Desktop process.
  // Exclude user/project settings so a saved third-party endpoint cannot silently change the model.
  const firstPartyModel = process.env.MY_MATE_DESKTOP_CLAUDE_FIRST_PARTY_MODEL?.trim();
  const routeArgs = firstPartyModel ? ["--setting-sources", "", "--model", firstPartyModel] : [];
  return runDesktopEvents("claude", binary, ["--print", ...routeArgs, "--effort", "low", "--safe-mode", "--no-chrome", "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    "--settings", '{"disableAllHooks":true,"disableClaudeAiConnectors":true}',
    "--disable-slash-commands", "--no-session-persistence", "--output-format", "stream-json", "--verbose", "--include-partial-messages"], input, (event, emit) => {
    const streamEvent = event.type === "stream_event" ? asRecord(event.event) : null;
    const contentBlock = asRecord(streamEvent?.content_block);
    const assistantMessage = event.type === "assistant" ? asRecord(event.message) : null;
    const assistantContent = Array.isArray(assistantMessage?.content) ? assistantMessage.content : null;
    if (contentBlock?.type === "tool_use" || contentBlock?.type === "server_tool_use" ||
        (assistantContent !== null &&
         assistantContent.some((block) => {
           const blockRecord = asRecord(block);
           return blockRecord?.type === "tool_use" || blockRecord?.type === "server_tool_use";
         }))) {
      throw failure("desktop_claude_unexpected_item", "Local Claude Code returned an operation outside the read-only conversation contract.");
    }
    const streamDelta = asRecord(streamEvent?.delta);
    if (streamEvent?.type === "content_block_delta" && streamDelta?.type === "text_delta" && typeof streamDelta.text === "string") {
      streamed += streamDelta.text;
      emit(streamDelta.text);
    }
    if (streamEvent?.type === "message_delta" && streamDelta?.stop_reason === "max_tokens") exhaustedOutput = true;
    if (event.type === "result") receipt = event;
  }, emit => {
    const usage = asRecord(receipt?.usage);
    const uncached = typeof usage?.input_tokens === "number" ? usage.input_tokens : Number.NaN;
    const cached = usage?.cache_read_input_tokens === undefined
      ? 0
      : typeof usage.cache_read_input_tokens === "number"
        ? usage.cache_read_input_tokens
        : Number.NaN;
    const cacheWrites = usage?.cache_creation_input_tokens === undefined
      ? 0
      : typeof usage.cache_creation_input_tokens === "number"
        ? usage.cache_creation_input_tokens
        : Number.NaN;
    const outputTokens = typeof usage?.output_tokens === "number" ? usage.output_tokens : Number.NaN;
    const finalText = typeof receipt?.result === "string" ? receipt.result : "";
    const text = streamed.trim() === finalText.trim() ? streamed : finalText;
    if (receipt?.is_error !== false || !text.trim() || ![uncached, cached, cacheWrites, outputTokens].every(Number.isFinite)) {
      throw failure("desktop_claude_incomplete", "Local Claude Code did not return a complete answer and usage receipt.");
    }
    const inputTokens = uncached + cached + cacheWrites;
    const limit = Math.min(input.maxOutputTokens ?? OUTPUT_LIMIT, OUTPUT_LIMIT);
    if (inputTokens > INPUT_LIMIT || outputTokens > limit || exhaustedOutput) {
      throw failure("desktop_claude_token_limit", `Local Claude Code reached the conversation's token limit (input ${inputTokens}/${INPUT_LIMIT}, output ${outputTokens}/${limit}).`);
    }
    if (!text.startsWith(streamed)) throw failure("desktop_claude_inconsistent_output", "Local Claude Code's final answer differed from its streamed text.");
    const modelUsage = asRecord(receipt.modelUsage);
    const responseModel = modelUsage ? Object.keys(modelUsage)[0] || null : null;
    if (firstPartyModel && !responseModel?.startsWith("claude-")) {
      throw failure("desktop_claude_model_unverified", "Claude Code did not return an Anthropic Claude model receipt.");
    }
    emit(text.slice(streamed.length));
    return { text, responseModel, inputTokens: uncached,
      cacheReadTokens: cached, cacheWriteTokens: cacheWrites, outputTokens, finishReason: "stop", toolCalls: [] };
  });
}
