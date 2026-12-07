import {
  providerCredentialEnvNames,
  type ProviderProtocol,
  type ProviderRuntime,
} from "@my-mate/shared-types/provider-descriptor";
import type { UpsertProviderConnectionRequest } from "./types.js";

export type ProviderPresetCategory = "cloud" | "china" | "aggregator" | "local";

export interface ProviderPresetDefinition {
  preset_id: string;
  name: string;
  description: string;
  category: ProviderPresetCategory;
  agent_runtime: ProviderRuntime;
  provider: string;
  protocol: ProviderProtocol;
  base_url: string;
  default_model: string;
  suggested_models: readonly string[];
  credential_env: string;
  requires_api_key: boolean;
  local_placeholder_key: string | null;
  api_key_hint: string;
  supports_model_discovery: boolean;
}

export interface ProviderPresetDraftOverrides {
  connection_id?: string;
  name?: string;
  base_url?: string | null;
  models?: string[];
  default_model?: string | null;
  credential_source?: UpsertProviderConnectionRequest["credential_source"];
  credential_env?: string;
  api_key?: string;
  status?: UpsertProviderConnectionRequest["status"];
  max_input_tokens?: number;
  max_output_tokens?: number;
  context_compression_enabled?: boolean;
  context_compression_threshold_percent?: number;
  max_continuation_rounds?: number;
  max_tool_rounds?: number;
  metadata?: Record<string, unknown>;
}

const GENERIC_LOOPBACK_PLACEHOLDER_KEY = "local-provider-key";

function defaultCredentialEnv(runtime: ProviderRuntime): string {
  return providerCredentialEnvNames(runtime)[0] || "OPENAI_API_KEY";
}

function freezePreset(definition: ProviderPresetDefinition): ProviderPresetDefinition {
  return Object.freeze({
    ...definition,
    suggested_models: Object.freeze([...definition.suggested_models]),
  });
}

export const BUILTIN_PROVIDER_PRESETS: readonly ProviderPresetDefinition[] = Object.freeze([
  freezePreset({
    preset_id: "openai",
    name: "OpenAI",
    description: "Official OpenAI API for GPT-5 and Codex models.",
    category: "cloud",
    agent_runtime: "codex",
    provider: "openai",
    protocol: "codex-appserver",
    base_url: "https://api.openai.com",
    default_model: "gpt-5.3-codex",
    suggested_models: ["gpt-5.3-codex", "gpt-5.2", "gpt-5-mini"],
    credential_env: defaultCredentialEnv("codex"),
    requires_api_key: true,
    local_placeholder_key: null,
    api_key_hint: "Enter your OpenAI API key",
    supports_model_discovery: true,
  }),
  freezePreset({
    preset_id: "anthropic",
    name: "Anthropic Claude",
    description: "Official Anthropic Messages API for Claude models.",
    category: "cloud",
    agent_runtime: "claude-sdk",
    provider: "anthropic",
    protocol: "anthropic-messages",
    base_url: "https://api.anthropic.com",
    default_model: "claude-sonnet-4-5",
    suggested_models: ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5"],
    credential_env: defaultCredentialEnv("claude-sdk"),
    requires_api_key: true,
    local_placeholder_key: null,
    api_key_hint: "Enter your Anthropic API key",
    supports_model_discovery: true,
  }),
  freezePreset({
    preset_id: "deepseek",
    name: "DeepSeek",
    description: "DeepSeek OpenAI-compatible API for chat and reasoning models.",
    category: "china",
    agent_runtime: "codex",
    provider: "deepseek",
    protocol: "openai-compatible",
    base_url: "https://api.deepseek.com/v1",
    default_model: "deepseek-chat",
    suggested_models: ["deepseek-chat", "deepseek-reasoner"],
    credential_env: defaultCredentialEnv("codex"),
    requires_api_key: true,
    local_placeholder_key: null,
    api_key_hint: "Enter your DeepSeek API key",
    supports_model_discovery: true,
  }),
  freezePreset({
    preset_id: "glm",
    name: "Zhipu GLM",
    description: "Zhipu GLM Anthropic-compatible endpoint.",
    category: "china",
    agent_runtime: "glm",
    provider: "glm",
    protocol: "anthropic-messages",
    base_url: "https://open.bigmodel.cn/api/anthropic",
    default_model: "glm-5.2",
    suggested_models: ["glm-5.2", "glm-4.7", "glm-4.5-air"],
    credential_env: defaultCredentialEnv("glm"),
    requires_api_key: true,
    local_placeholder_key: null,
    api_key_hint: "Enter your Zhipu GLM API key",
    supports_model_discovery: true,
  }),
  freezePreset({
    preset_id: "kimi",
    name: "Kimi K3 API",
    description: "Moonshot Kimi OpenAI-compatible API endpoint.",
    category: "china",
    agent_runtime: "kimi",
    provider: "kimi",
    protocol: "openai-compatible",
    base_url: "https://api.moonshot.cn/v1",
    default_model: "kimi-k3",
    suggested_models: ["kimi-k3", "kimi-k2-thinking", "moonshot-v1-128k"],
    credential_env: defaultCredentialEnv("kimi"),
    requires_api_key: true,
    local_placeholder_key: null,
    api_key_hint: "Enter your Moonshot Kimi API key",
    supports_model_discovery: true,
  }),
  freezePreset({
    preset_id: "kimi-coding",
    name: "Kimi Coding",
    description: "Kimi Coding Plan OpenAI-compatible endpoint.",
    category: "china",
    agent_runtime: "kimi",
    provider: "kimi-coding",
    protocol: "openai-compatible",
    base_url: "https://api.kimi.com/coding/v1",
    default_model: "k3",
    suggested_models: ["k3", "kimi-for-coding"],
    credential_env: defaultCredentialEnv("kimi"),
    requires_api_key: true,
    local_placeholder_key: null,
    api_key_hint: "Enter your Kimi Coding API key",
    supports_model_discovery: true,
  }),
  freezePreset({
    preset_id: "minimax",
    name: "MiniMax",
    description: "MiniMax OpenAI-compatible API endpoint.",
    category: "china",
    agent_runtime: "codex",
    provider: "minimax",
    protocol: "openai-compatible",
    base_url: "https://api.minimax.chat/v1",
    default_model: "MiniMax-M1",
    suggested_models: ["MiniMax-M1", "MiniMax-Text-01"],
    credential_env: defaultCredentialEnv("codex"),
    requires_api_key: true,
    local_placeholder_key: null,
    api_key_hint: "Enter your MiniMax API key",
    supports_model_discovery: true,
  }),
  freezePreset({
    preset_id: "openrouter",
    name: "OpenRouter",
    description: "OpenRouter unified OpenAI-compatible gateway across multiple model providers.",
    category: "aggregator",
    agent_runtime: "codex",
    provider: "openrouter",
    protocol: "openai-compatible",
    base_url: "https://openrouter.ai/api/v1",
    default_model: "anthropic/claude-sonnet-4-5",
    suggested_models: [
      "anthropic/claude-sonnet-4-5",
      "openai/gpt-5.3-codex",
      "deepseek/deepseek-chat",
    ],
    credential_env: defaultCredentialEnv("codex"),
    requires_api_key: true,
    local_placeholder_key: null,
    api_key_hint: "Enter your OpenRouter API key",
    supports_model_discovery: true,
  }),
  freezePreset({
    preset_id: "ollama",
    name: "Ollama Local",
    description: "Local Ollama server via its OpenAI-compatible loopback endpoint.",
    category: "local",
    agent_runtime: "codex",
    provider: "ollama",
    protocol: "openai-compatible",
    base_url: "http://127.0.0.1:11434/v1",
    default_model: "qwen2.5-coder:14b",
    suggested_models: ["qwen2.5-coder:14b", "llama3.3:latest", "deepseek-r1:14b"],
    credential_env: defaultCredentialEnv("codex"),
    requires_api_key: false,
    local_placeholder_key: "ollama-local-key",
    api_key_hint: "Optional for local Ollama (placeholder key is supplied automatically)",
    supports_model_discovery: true,
  }),
  freezePreset({
    preset_id: "lm-studio",
    name: "LM Studio Local",
    description: "Local LM Studio server via its OpenAI-compatible loopback endpoint.",
    category: "local",
    agent_runtime: "codex",
    provider: "lm-studio",
    protocol: "openai-compatible",
    base_url: "http://127.0.0.1:1234/v1",
    default_model: "local-model",
    suggested_models: ["local-model"],
    credential_env: defaultCredentialEnv("codex"),
    requires_api_key: false,
    local_placeholder_key: "lmstudio-local-key",
    api_key_hint: "Optional for local LM Studio (placeholder key is supplied automatically)",
    supports_model_discovery: true,
  }),
]);

const PRESETS_BY_ID: ReadonlyMap<string, ProviderPresetDefinition> = new Map(
  BUILTIN_PROVIDER_PRESETS.map((preset) => [preset.preset_id, preset]),
);

const IPV4_LOOPBACK_PATTERN =
  /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;

function clonePreset(preset: ProviderPresetDefinition): ProviderPresetDefinition {
  return {
    ...preset,
    suggested_models: [...preset.suggested_models],
  };
}

export function listProviderPresets(
  options?: { category?: ProviderPresetCategory },
): ProviderPresetDefinition[] {
  const category = options?.category;
  const presets = category
    ? BUILTIN_PROVIDER_PRESETS.filter((preset) => preset.category === category)
    : BUILTIN_PROVIDER_PRESETS;
  return presets.map(clonePreset);
}

export function getProviderPreset(presetId: string | null | undefined): ProviderPresetDefinition | null {
  if (typeof presetId !== "string") return null;
  const normalized = presetId.trim().toLowerCase();
  if (!normalized) return null;
  const preset = PRESETS_BY_ID.get(normalized);
  return preset ? clonePreset(preset) : null;
}

export function isLoopbackProviderUrl(baseUrl: string | null | undefined): boolean {
  if (typeof baseUrl !== "string") return false;
  const trimmed = baseUrl.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost.startsWith("[") && rawHost.endsWith("]")
    ? rawHost.slice(1, -1)
    : rawHost.replace(/\.$/u, "");
  return host === "localhost"
    || host === "::1"
    || host === "0:0:0:0:0:0:0:1"
    || IPV4_LOOPBACK_PATTERN.test(host);
}

function matchLocalPresetPlaceholderByPort(baseUrl: string): string | null {
  let port = "";
  try {
    port = new URL(baseUrl.trim()).port;
  } catch {
    return null;
  }
  if (!port) return null;
  for (const preset of BUILTIN_PROVIDER_PRESETS) {
    if (preset.requires_api_key || !preset.local_placeholder_key) continue;
    try {
      const presetPort = new URL(preset.base_url).port;
      if (presetPort && presetPort === port) return preset.local_placeholder_key;
    } catch {
      continue;
    }
  }
  return null;
}

export function resolveLocalPlaceholderApiKey(
  presetId: string | null | undefined,
  baseUrl: string | null | undefined,
): string | null {
  const preset = getProviderPreset(presetId);
  const trimmedBaseUrl = typeof baseUrl === "string" ? baseUrl.trim() : "";

  if (preset) {
    if (preset.requires_api_key || !preset.local_placeholder_key) return null;
    const effectiveBaseUrl = trimmedBaseUrl || preset.base_url;
    return isLoopbackProviderUrl(effectiveBaseUrl) ? preset.local_placeholder_key : null;
  }

  if (!trimmedBaseUrl || !isLoopbackProviderUrl(trimmedBaseUrl)) return null;
  return matchLocalPresetPlaceholderByPort(trimmedBaseUrl) || GENERIC_LOOPBACK_PLACEHOLDER_KEY;
}

function uniqueNonEmptyModels(values: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function buildConnectionDraftFromPreset(
  presetId: string,
  overrides: ProviderPresetDraftOverrides = {},
): UpsertProviderConnectionRequest {
  const preset = getProviderPreset(presetId);
  if (!preset) {
    throw Object.assign(new Error(`Unknown provider preset: ${presetId}`), {
      code: "unknown_provider_preset",
    });
  }

  const connectionId = overrides.connection_id?.trim();
  const name = overrides.name?.trim() || preset.name;
  const baseUrl = overrides.base_url !== undefined
    ? (overrides.base_url?.trim() || null)
    : preset.base_url;
  const defaultModel = overrides.default_model !== undefined
    ? (overrides.default_model?.trim() || null)
    : preset.default_model;
  const models = overrides.models !== undefined
    ? uniqueNonEmptyModels([...overrides.models, defaultModel])
    : uniqueNonEmptyModels([defaultModel, ...preset.suggested_models]);
  const resolvedDefaultModel = defaultModel || models[0] || null;
  const credentialEnv = overrides.credential_env?.trim() || preset.credential_env;

  const explicitApiKey = overrides.api_key?.trim() || "";
  const autoLocalApiKey = !explicitApiKey && !preset.requires_api_key && overrides.credential_source !== "environment"
    ? resolveLocalPlaceholderApiKey(preset.preset_id, baseUrl)
    : null;
  const resolvedApiKey = explicitApiKey || autoLocalApiKey || undefined;
  const credentialSource: UpsertProviderConnectionRequest["credential_source"] = resolvedApiKey
    ? "managed"
    : overrides.credential_source || "environment";

  const metadata: Record<string, unknown> = {
    ...(overrides.metadata ? { ...overrides.metadata } : {}),
    preset_id: preset.preset_id,
  };

  return {
    ...(connectionId ? { connection_id: connectionId } : {}),
    name,
    agent_runtime: preset.agent_runtime,
    provider: preset.provider,
    protocol: preset.protocol,
    base_url: baseUrl,
    models,
    default_model: resolvedDefaultModel,
    credential_source: credentialSource,
    credential_env: credentialEnv,
    ...(resolvedApiKey !== undefined ? { api_key: resolvedApiKey } : {}),
    ...(overrides.status !== undefined ? { status: overrides.status } : {}),
    ...(overrides.max_input_tokens !== undefined ? { max_input_tokens: overrides.max_input_tokens } : {}),
    ...(overrides.max_output_tokens !== undefined ? { max_output_tokens: overrides.max_output_tokens } : {}),
    ...(overrides.context_compression_enabled !== undefined
      ? { context_compression_enabled: overrides.context_compression_enabled }
      : {}),
    ...(overrides.context_compression_threshold_percent !== undefined
      ? { context_compression_threshold_percent: overrides.context_compression_threshold_percent }
      : {}),
    ...(overrides.max_continuation_rounds !== undefined
      ? { max_continuation_rounds: overrides.max_continuation_rounds }
      : {}),
    ...(overrides.max_tool_rounds !== undefined ? { max_tool_rounds: overrides.max_tool_rounds } : {}),
    metadata,
  };
}
