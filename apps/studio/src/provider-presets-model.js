import { nativeWebSearchSettingsError as defaultNativeWebSearchSettingsError } from "./setup-connection-model.js";

export const DEFAULT_PROVIDER_MAX_INPUT_TOKENS = 524288;
export const DEFAULT_PROVIDER_MAX_OUTPUT_TOKENS = 65536;
export const DEFAULT_CONTEXT_COMPRESSION_THRESHOLD_PERCENT = 75;
export const DEFAULT_MAX_CONTINUATION_ROUNDS = 8;
export const DEFAULT_MAX_TOOL_ROUNDS = 32;

export const PROVIDER_CREDENTIAL_ENVS = {
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY"],
  "claude-sdk": ["ANTHROPIC_API_KEY"],
  glm: ["GLM_API_KEY", "ZAI_API_KEY", "ZHIPU_API_KEY"],
  kimi: ["KIMI_API_KEY", "MOONSHOT_API_KEY"],
};

export const PROVIDER_DEFAULTS = {
  codex: {
    label: "OpenAI Codex",
    provider: "openai",
    credentialEnv: "OPENAI_API_KEY",
    modelPlaceholder: "gpt-5.3-codex",
    endpointPlaceholder: "Default OpenAI endpoint",
  },
  "claude-sdk": {
    label: "Anthropic Claude",
    provider: "anthropic",
    credentialEnv: "ANTHROPIC_API_KEY",
    modelPlaceholder: "claude-sonnet-4-5",
    endpointPlaceholder: "Default Anthropic endpoint",
  },
  glm: {
    label: "GLM 5.2",
    provider: "anthropic-compatible",
    credentialEnv: "GLM_API_KEY",
    modelPlaceholder: "glm-5.2",
    endpointPlaceholder: "https://provider.example/anthropic",
  },
  kimi: {
    label: "Kimi",
    provider: "moonshot",
    credentialEnv: "KIMI_API_KEY",
    modelPlaceholder: "kimi-k3",
    endpointPlaceholder: "https://api.moonshot.cn/v1",
  },
};

export const AGENT_RUNTIMES = Object.keys(PROVIDER_CREDENTIAL_ENVS);

export const PROVIDER_PROTOCOLS = {
  "codex-appserver": "Codex App Server",
  "anthropic-messages": "Anthropic Messages",
  "openai-compatible": "OpenAI compatible",
  "openai-responses": "OpenAI Responses",
};

export const CREDENTIAL_ENV_LABELS = {
  OPENAI_API_KEY: "OpenAI API key",
  CODEX_API_KEY: "Codex API key",
  ANTHROPIC_API_KEY: "Anthropic API key",
  GLM_API_KEY: "GLM API key",
  ZAI_API_KEY: "Z.AI API key",
  ZHIPU_API_KEY: "Zhipu API key",
  KIMI_API_KEY: "Kimi API key",
  MOONSHOT_API_KEY: "Moonshot API key",
};

export const PROVIDER_PRESETS = {
  openai: {
    label: "OpenAI",
    runtime: "codex",
    protocol: "codex-appserver",
    provider: "openai",
    model: "gpt-5.3-codex",
    group: "cloud",
  },
  anthropic: {
    label: "Anthropic",
    runtime: "claude-sdk",
    protocol: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    group: "cloud",
  },
  deepseek: {
    label: "DeepSeek",
    runtime: "codex",
    protocol: "openai-compatible",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
    group: "cn",
  },
  glm: {
    label: "Zhipu GLM",
    runtime: "glm",
    protocol: "anthropic-messages",
    provider: "anthropic-compatible",
    baseUrl: "https://open.bigmodel.cn/api/anthropic",
    model: "glm-5.2",
    group: "cn",
  },
  kimi: {
    label: "Kimi K3 API",
    runtime: "kimi",
    protocol: "openai-compatible",
    provider: "moonshot",
    baseUrl: "https://api.moonshot.cn/v1",
    model: "kimi-k3",
    group: "cn",
  },
  "kimi-coding": {
    label: "Kimi Coding",
    runtime: "kimi",
    protocol: "openai-compatible",
    provider: "moonshot-coding",
    baseUrl: "https://api.kimi.com/coding/v1",
    model: "k3",
    group: "cn",
  },
  minimax: {
    label: "MiniMax",
    runtime: "codex",
    protocol: "openai-compatible",
    provider: "minimax",
    baseUrl: "https://api.minimax.chat/v1",
    model: "MiniMax-M1",
    group: "cn",
  },
  openrouter: {
    label: "OpenRouter",
    runtime: "codex",
    protocol: "openai-compatible",
    provider: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "anthropic/claude-sonnet-4-5",
    group: "aggregator",
  },
  ollama: {
    label: "Ollama (Local)",
    runtime: "codex",
    protocol: "openai-compatible",
    provider: "ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5-coder:14b",
    localNoAuth: true,
    defaultLocalKey: "ollama-local-key",
    group: "local",
  },
  "lm-studio": {
    label: "LM Studio (Local)",
    runtime: "codex",
    protocol: "openai-compatible",
    provider: "lm-studio",
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "local-model",
    localNoAuth: true,
    defaultLocalKey: "lmstudio-local-key",
    group: "local",
  },
  custom: {
    label: "Custom",
    runtime: "codex",
    protocol: "openai-compatible",
    provider: "custom",
    model: "",
    group: "custom",
  },
};

const PRESET_OPTION_GROUPS = [
  { label: "Cloud", groups: ["cloud"] },
  { label: "China & Aggregators", groups: ["cn", "aggregator"] },
  { label: "Local (Free)", groups: ["local"] },
  { label: "Custom", groups: ["custom"] },
];

function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function defaultSlugify(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function defaultParseJsonObject(text) {
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, message: "JSON must be an object." };
    }
    return { ok: true, value };
  } catch (error) {
    return { ok: false, message: error.message || "Invalid JSON." };
  }
}

export function providerRuntimeLabel(runtime) {
  return PROVIDER_DEFAULTS[runtime]?.label || runtime;
}

export function renderProviderRuntimeOptions(selectedRuntime, escapeHtml = defaultEscapeHtml) {
  return AGENT_RUNTIMES.map(
    (runtime) => `<option value="${runtime}" ${selectedRuntime === runtime ? "selected" : ""}>${escapeHtml(providerRuntimeLabel(runtime))}</option>`,
  ).join("");
}

export function credentialEnvLabel(name) {
  return `${CREDENTIAL_ENV_LABELS[name] || "Credential"} / ${name}`;
}

export function isLocalLoopbackUrl(baseUrl) {
  const raw = String(baseUrl || "").trim();
  if (!raw) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
    return true;
  }
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) {
    return host.split(".").every((octet) => Number(octet) >= 0 && Number(octet) <= 255);
  }
  return false;
}

export function isLocalNoAuthPreset(presetId, baseUrl = "") {
  return Boolean(PROVIDER_PRESETS[presetId]?.localNoAuth) || isLocalLoopbackUrl(baseUrl);
}

export function presetRequiresEndpoint(editor) {
  if (!editor || typeof editor !== "object") return false;
  const preset = PROVIDER_PRESETS[editor.preset];
  return Boolean(
    editor.agentRuntime === "glm"
    || editor.agentRuntime === "kimi"
    || editor.preset === "custom"
    || preset?.baseUrl,
  );
}

export function detectProviderPreset(connection) {
  if (!connection || typeof connection !== "object") return "custom";
  const directMatch = Object.entries(PROVIDER_PRESETS).find(
    ([, item]) => item.runtime === connection.agent_runtime && item.provider === connection.provider,
  );
  if (directMatch) return directMatch[0];

  const rawUrl = String(connection.base_url || "").trim();
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      const host = parsed.hostname.toLowerCase();
      const port = parsed.port;
      for (const [id, preset] of Object.entries(PROVIDER_PRESETS)) {
        if (!preset.baseUrl) continue;
        try {
          const presetUrl = new URL(preset.baseUrl);
          if (isLocalLoopbackUrl(preset.baseUrl)) {
            if (isLocalLoopbackUrl(rawUrl) && port && port === presetUrl.port) {
              return id;
            }
          } else if (host === presetUrl.hostname.toLowerCase()) {
            return id;
          }
        } catch {
          // Ignore malformed preset URLs.
        }
      }
    } catch {
      // Ignore malformed connection URLs.
    }
  }
  return "custom";
}

export function applyProviderPresetPatch(presetId, options = {}) {
  const resolvedId = PROVIDER_PRESETS[presetId] ? presetId : "custom";
  const preset = PROVIDER_PRESETS[resolvedId];
  const model = preset.model || "";
  const models = Array.isArray(preset.suggestedModels) && preset.suggestedModels.length
    ? [...preset.suggestedModels]
    : [model];
  const defaults = PROVIDER_DEFAULTS[preset.runtime] || {};
  const includeDefaultName = Boolean(
    options.includeDefaultName || (options.setupOpen && options.mode === "new"),
  );
  return {
    preset: resolvedId,
    agentRuntime: preset.runtime,
    provider: preset.provider,
    protocol: preset.protocol,
    baseUrl: preset.baseUrl || "",
    models,
    defaultModel: model,
    credentialEnv: defaults.credentialEnv || "",
    ...(preset.localNoAuth ? { credentialSource: "managed" } : {}),
    ...(includeDefaultName ? { name: `${preset.label} default` } : {}),
  };
}

export function buildProviderConnectionPayloadModel(editor, deps = {}) {
  const parseJsonObject = deps.parseJsonObject || defaultParseJsonObject;
  const nativeWebSearchSettingsError = deps.nativeWebSearchSettingsError || defaultNativeWebSearchSettingsError;
  const slugify = deps.slugify || defaultSlugify;

  const metadata = parseJsonObject(editor.metadataText);
  if (!metadata.ok) return { ok: false, message: `Provider metadata: ${metadata.message}` };
  const searchError = nativeWebSearchSettingsError(metadata.value, editor.protocol, editor.baseUrl);
  if (searchError) return { ok: false, message: searchError };
  if (!String(editor.name || "").trim()) return { ok: false, message: "Provider Connection name is required." };
  if (!AGENT_RUNTIMES.includes(editor.agentRuntime)) {
    return { ok: false, message: "Select a supported Agent Runtime." };
  }
  if (!PROVIDER_PROTOCOLS[editor.protocol]) {
    return { ok: false, message: "Select a supported provider protocol." };
  }
  const models = [...new Set((editor.models || []).map((item) => String(item || "").trim()).filter(Boolean))];
  if (!models.length) return { ok: false, message: "Add at least one model." };
  const defaultModel = models.includes(editor.defaultModel) ? editor.defaultModel : models[0];
  if (!(PROVIDER_CREDENTIAL_ENVS[editor.agentRuntime] || []).includes(editor.credentialEnv)) {
    return { ok: false, message: "Select a credential environment variable allowed for this runtime." };
  }
  if (!Number.isInteger(editor.maxInputTokens) || editor.maxInputTokens < 4096 || editor.maxInputTokens > 1048576) {
    return { ok: false, message: "Maximum input tokens must be an integer between 4,096 and 1,048,576." };
  }
  if (!Number.isInteger(editor.maxOutputTokens) || editor.maxOutputTokens < 1024 || editor.maxOutputTokens > 131072) {
    return { ok: false, message: "Maximum output tokens must be an integer between 1,024 and 131,072." };
  }
  if (!Number.isInteger(editor.contextCompressionThresholdPercent) || editor.contextCompressionThresholdPercent < 50 || editor.contextCompressionThresholdPercent > 95) {
    return { ok: false, message: "Compression threshold must be an integer between 50 and 95 percent." };
  }
  if (!Number.isInteger(editor.maxContinuationRounds) || editor.maxContinuationRounds < 0 || editor.maxContinuationRounds > 32) {
    return { ok: false, message: "Continuation rounds must be an integer between 0 and 32." };
  }
  if (!Number.isInteger(editor.maxToolRounds) || editor.maxToolRounds < 1 || editor.maxToolRounds > 128) {
    return { ok: false, message: "Tool rounds must be an integer between 1 and 128." };
  }
  const baseUrl = String(editor.baseUrl || "").trim();
  if (presetRequiresEndpoint(editor) && !baseUrl) {
    return { ok: false, message: "This provider requires an endpoint." };
  }

  let effectiveApiKey = String(editor.apiKey || "").trim();
  if (editor.credentialSource === "managed" && !editor.credentialConfigured && !effectiveApiKey) {
    if (isLocalNoAuthPreset(editor.preset, baseUrl)) {
      effectiveApiKey = PROVIDER_PRESETS[editor.preset]?.defaultLocalKey || "local-loopback-key";
    } else {
      return { ok: false, message: "API key is required." };
    }
  }

  return {
    ok: true,
    payload: {
      connection_id: String(editor.connectionId || "").trim() || slugify(editor.name),
      name: String(editor.name || "").trim(),
      agent_runtime: editor.agentRuntime,
      provider: String(editor.provider || "").trim() || PROVIDER_DEFAULTS[editor.agentRuntime]?.provider || editor.agentRuntime,
      protocol: editor.protocol,
      base_url: baseUrl || null,
      models,
      default_model: defaultModel || null,
      max_input_tokens: editor.maxInputTokens,
      max_output_tokens: editor.maxOutputTokens,
      context_compression_enabled: editor.contextCompressionEnabled,
      context_compression_threshold_percent: editor.contextCompressionThresholdPercent,
      max_continuation_rounds: editor.maxContinuationRounds,
      max_tool_rounds: editor.maxToolRounds,
      credential_source: editor.credentialSource,
      credential_env: editor.credentialEnv,
      ...(effectiveApiKey ? { api_key: effectiveApiKey } : {}),
      status: editor.status === "disabled" ? "disabled" : "active",
      metadata: metadata.value,
    },
  };
}

export function renderProviderPresetOptions(selectedPreset, escapeHtml = defaultEscapeHtml) {
  const entries = Object.entries(PROVIDER_PRESETS);
  return PRESET_OPTION_GROUPS.map(({ label, groups }) => {
    const groupEntries = entries.filter(([, preset]) => groups.includes(preset.group));
    if (!groupEntries.length) return "";
    const options = groupEntries
      .map(
        ([id, preset]) =>
          `<option value="${escapeHtml(id)}" ${selectedPreset === id ? "selected" : ""}>${escapeHtml(preset.label)}</option>`,
      )
      .join("");
    return `<optgroup label="${escapeHtml(label)}">${options}</optgroup>`;
  })
    .filter(Boolean)
    .join("");
}
