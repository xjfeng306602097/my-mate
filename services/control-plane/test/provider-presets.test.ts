import assert from "node:assert/strict";
import test from "node:test";
import { isProviderConnectionBody } from "../src/app-request-validators.js";
import { upsertProviderConnection } from "../src/provider-connection-store.js";
import {
  BUILTIN_PROVIDER_PRESETS,
  buildConnectionDraftFromPreset,
  getProviderPreset,
  isLoopbackProviderUrl,
  listProviderPresets,
  resolveLocalPlaceholderApiKey,
} from "../src/provider-presets.js";
import { resolveTrustedRequestContext, runWithRequestContext } from "../src/request-security.js";
import { resetTestRoot } from "./helpers.js";

test("BUILTIN_PROVIDER_PRESETS exposes all 10 required presets with expected contracts", () => {
  assert.equal(BUILTIN_PROVIDER_PRESETS.length, 10);
  const all = listProviderPresets();
  assert.equal(all.length, 10);

  const expected: Array<{
    preset_id: string;
    name: string;
    agent_runtime: string;
    protocol: string;
    base_url: string;
    default_model: string;
    category: string;
    requires_api_key: boolean;
    local_placeholder_key: string | null;
  }> = [
    {
      preset_id: "openai",
      name: "OpenAI",
      agent_runtime: "codex",
      protocol: "codex-appserver",
      base_url: "https://api.openai.com",
      default_model: "gpt-5.3-codex",
      category: "cloud",
      requires_api_key: true,
      local_placeholder_key: null,
    },
    {
      preset_id: "anthropic",
      name: "Anthropic Claude",
      agent_runtime: "claude-sdk",
      protocol: "anthropic-messages",
      base_url: "https://api.anthropic.com",
      default_model: "claude-sonnet-4-5",
      category: "cloud",
      requires_api_key: true,
      local_placeholder_key: null,
    },
    {
      preset_id: "deepseek",
      name: "DeepSeek",
      agent_runtime: "codex",
      protocol: "openai-compatible",
      base_url: "https://api.deepseek.com/v1",
      default_model: "deepseek-chat",
      category: "china",
      requires_api_key: true,
      local_placeholder_key: null,
    },
    {
      preset_id: "glm",
      name: "Zhipu GLM",
      agent_runtime: "glm",
      protocol: "anthropic-messages",
      base_url: "https://open.bigmodel.cn/api/anthropic",
      default_model: "glm-5.2",
      category: "china",
      requires_api_key: true,
      local_placeholder_key: null,
    },
    {
      preset_id: "kimi",
      name: "Kimi K3 API",
      agent_runtime: "kimi",
      protocol: "openai-compatible",
      base_url: "https://api.moonshot.cn/v1",
      default_model: "kimi-k3",
      category: "china",
      requires_api_key: true,
      local_placeholder_key: null,
    },
    {
      preset_id: "kimi-coding",
      name: "Kimi Coding",
      agent_runtime: "kimi",
      protocol: "openai-compatible",
      base_url: "https://api.kimi.com/coding/v1",
      default_model: "k3",
      category: "china",
      requires_api_key: true,
      local_placeholder_key: null,
    },
    {
      preset_id: "minimax",
      name: "MiniMax",
      agent_runtime: "codex",
      protocol: "openai-compatible",
      base_url: "https://api.minimax.chat/v1",
      default_model: "MiniMax-M1",
      category: "china",
      requires_api_key: true,
      local_placeholder_key: null,
    },
    {
      preset_id: "openrouter",
      name: "OpenRouter",
      agent_runtime: "codex",
      protocol: "openai-compatible",
      base_url: "https://openrouter.ai/api/v1",
      default_model: "anthropic/claude-sonnet-4-5",
      category: "aggregator",
      requires_api_key: true,
      local_placeholder_key: null,
    },
    {
      preset_id: "ollama",
      name: "Ollama Local",
      agent_runtime: "codex",
      protocol: "openai-compatible",
      base_url: "http://127.0.0.1:11434/v1",
      default_model: "qwen2.5-coder:14b",
      category: "local",
      requires_api_key: false,
      local_placeholder_key: "ollama-local-key",
    },
    {
      preset_id: "lm-studio",
      name: "LM Studio Local",
      agent_runtime: "codex",
      protocol: "openai-compatible",
      base_url: "http://127.0.0.1:1234/v1",
      default_model: "local-model",
      category: "local",
      requires_api_key: false,
      local_placeholder_key: "lmstudio-local-key",
    },
  ];

  for (const item of expected) {
    const preset = getProviderPreset(item.preset_id);
    assert.ok(preset, `expected preset ${item.preset_id}`);
    assert.equal(preset.name, item.name);
    assert.equal(preset.agent_runtime, item.agent_runtime);
    assert.equal(preset.protocol, item.protocol);
    assert.equal(preset.base_url, item.base_url);
    assert.equal(preset.default_model, item.default_model);
    assert.equal(preset.category, item.category);
    assert.equal(preset.requires_api_key, item.requires_api_key);
    assert.equal(preset.local_placeholder_key, item.local_placeholder_key);
    assert.ok(preset.suggested_models.includes(item.default_model));
  }

  const deepseek = getProviderPreset("DEEPSEEK");
  assert.deepEqual(deepseek?.suggested_models, ["deepseek-chat", "deepseek-reasoner"]);
  assert.equal(getProviderPreset("unknown-provider"), null);
  assert.equal(getProviderPreset(""), null);
  assert.equal(getProviderPreset(null), null);

  assert.deepEqual(
    listProviderPresets({ category: "local" }).map((preset) => preset.preset_id),
    ["ollama", "lm-studio"],
  );
  assert.deepEqual(
    listProviderPresets({ category: "cloud" }).map((preset) => preset.preset_id),
    ["openai", "anthropic"],
  );
  assert.deepEqual(
    listProviderPresets({ category: "aggregator" }).map((preset) => preset.preset_id),
    ["openrouter"],
  );
  assert.equal(listProviderPresets({ category: "china" }).length, 5);

  // Returned copies cannot mutate BUILTIN_PROVIDER_PRESETS.
  const copy = getProviderPreset("deepseek");
  assert.ok(copy);
  (copy.suggested_models as string[]).push("mutated-model");
  assert.deepEqual(getProviderPreset("deepseek")?.suggested_models, ["deepseek-chat", "deepseek-reasoner"]);
});

test("isLoopbackProviderUrl validates loopback hosts and rejects remote or unsafe URLs", () => {
  assert.equal(isLoopbackProviderUrl("http://127.0.0.1:11434/v1"), true);
  assert.equal(isLoopbackProviderUrl("http://localhost:1234/v1"), true);
  assert.equal(isLoopbackProviderUrl("https://localhost:8443/v1"), true);
  assert.equal(isLoopbackProviderUrl("http://[::1]:11434/v1"), true);
  assert.equal(isLoopbackProviderUrl("http://127.0.0.2:11434/v1"), true);
  assert.equal(isLoopbackProviderUrl("  http://LOCALHOST:11434/v1  "), true);

  assert.equal(isLoopbackProviderUrl("https://api.openai.com"), false);
  assert.equal(isLoopbackProviderUrl("https://api.deepseek.com/v1"), false);
  assert.equal(isLoopbackProviderUrl("http://192.168.1.25:11434/v1"), false);
  assert.equal(isLoopbackProviderUrl("http://0.0.0.0:11434/v1"), false);
  assert.equal(isLoopbackProviderUrl("http://localhost.attacker.example/v1"), false);
  assert.equal(isLoopbackProviderUrl("http://127.0.0.1@attacker.example/v1"), false);
  assert.equal(isLoopbackProviderUrl("http://user:pass@127.0.0.1:11434/v1"), false);
  assert.equal(isLoopbackProviderUrl("ftp://127.0.0.1:11434/v1"), false);
  assert.equal(isLoopbackProviderUrl(""), false);
  assert.equal(isLoopbackProviderUrl(null), false);
  assert.equal(isLoopbackProviderUrl(undefined), false);
  assert.equal(isLoopbackProviderUrl("not-a-valid-url"), false);
});

test("resolveLocalPlaceholderApiKey returns placeholder keys only for loopback local endpoints", () => {
  assert.equal(resolveLocalPlaceholderApiKey("ollama", "http://127.0.0.1:11434/v1"), "ollama-local-key");
  assert.equal(resolveLocalPlaceholderApiKey("ollama", "http://localhost:11434/v1"), "ollama-local-key");
  assert.equal(resolveLocalPlaceholderApiKey("ollama", undefined), "ollama-local-key");
  assert.equal(resolveLocalPlaceholderApiKey("ollama", "https://ollama.example.com/v1"), null);

  assert.equal(resolveLocalPlaceholderApiKey("lm-studio", "http://127.0.0.1:1234/v1"), "lmstudio-local-key");
  assert.equal(resolveLocalPlaceholderApiKey("lm-studio", null), "lmstudio-local-key");
  assert.equal(resolveLocalPlaceholderApiKey("lm-studio", "https://lm.example.com/v1"), null);

  assert.equal(resolveLocalPlaceholderApiKey("openai", "https://api.openai.com"), null);
  assert.equal(resolveLocalPlaceholderApiKey("openai", "http://127.0.0.1:11434/v1"), null);
  assert.equal(resolveLocalPlaceholderApiKey("deepseek", "https://api.deepseek.com/v1"), null);

  assert.equal(resolveLocalPlaceholderApiKey(null, "http://127.0.0.1:11434/v1"), "ollama-local-key");
  assert.equal(resolveLocalPlaceholderApiKey(undefined, "http://localhost:1234/v1"), "lmstudio-local-key");
  assert.equal(resolveLocalPlaceholderApiKey(null, "http://127.0.0.1:8080/v1"), "local-provider-key");
  assert.equal(resolveLocalPlaceholderApiKey(null, "https://api.openrouter.ai/api/v1"), null);
  assert.equal(resolveLocalPlaceholderApiKey(null, null), null);
});

test("buildConnectionDraftFromPreset generates schema-valid drafts for all 10 presets", () => {
  resetTestRoot();
  const auth = resolveTrustedRequestContext({ header: () => undefined }, { allowDevelopmentIdentity: true });
  assert.ok(auth.ok);

  runWithRequestContext(auth.context, () => {
    for (const preset of BUILTIN_PROVIDER_PRESETS) {
      const draft = buildConnectionDraftFromPreset(preset.preset_id, {
        connection_id: `preset-${preset.preset_id}`,
      });
      assert.equal(isProviderConnectionBody(draft), true, `draft for ${preset.preset_id} must match request schema`);
      assert.equal(draft.metadata?.preset_id, preset.preset_id);

      if (preset.requires_api_key) {
        assert.equal(draft.api_key, undefined);
        assert.equal(draft.credential_source, "environment");
      } else {
        assert.equal(draft.api_key, preset.local_placeholder_key);
        assert.equal(draft.credential_source, "managed");
      }

      const saved = upsertProviderConnection(draft);
      assert.equal(saved.connection_id, `preset-${preset.preset_id}`);
      assert.equal(saved.agent_runtime, preset.agent_runtime);
      assert.equal(saved.protocol, preset.protocol);
      assert.equal(saved.default_model, preset.default_model);
    }
  });
});

test("buildConnectionDraftFromPreset respects overrides and fails closed for remote local-preset URLs", () => {
  const customDeepSeek = buildConnectionDraftFromPreset("deepseek", {
    connection_id: "deepseek-reasoning",
    name: "DeepSeek Reasoner",
    default_model: "deepseek-reasoner",
    api_key: "test-key",
    metadata: { region: "cn" },
  });
  assert.equal(isProviderConnectionBody(customDeepSeek), true);
  assert.equal(customDeepSeek.name, "DeepSeek Reasoner");
  assert.equal(customDeepSeek.default_model, "deepseek-reasoner");
  assert.deepEqual(customDeepSeek.models, ["deepseek-reasoner", "deepseek-chat"]);
  assert.equal(customDeepSeek.credential_source, "managed");
  assert.equal(customDeepSeek.api_key, "test-key");
  assert.deepEqual(customDeepSeek.metadata, { region: "cn", preset_id: "deepseek" });

  // Overriding Ollama to a non-loopback HTTPS URL must NOT auto-attach a placeholder key.
  const remoteOllama = buildConnectionDraftFromPreset("ollama", {
    base_url: "https://remote-ollama.example.com/v1",
  });
  assert.equal(isProviderConnectionBody(remoteOllama), true);
  assert.equal(remoteOllama.api_key, undefined);
  assert.equal(remoteOllama.credential_source, "environment");

  assert.throws(
    () => buildConnectionDraftFromPreset("nonexistent"),
    { code: "unknown_provider_preset" },
  );
});
