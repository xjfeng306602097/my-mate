import assert from "node:assert/strict";
import test from "node:test";

import {
  AGENT_RUNTIMES,
  CREDENTIAL_ENV_LABELS,
  DEFAULT_CONTEXT_COMPRESSION_THRESHOLD_PERCENT,
  DEFAULT_MAX_CONTINUATION_ROUNDS,
  DEFAULT_MAX_TOOL_ROUNDS,
  DEFAULT_PROVIDER_MAX_INPUT_TOKENS,
  DEFAULT_PROVIDER_MAX_OUTPUT_TOKENS,
  PROVIDER_CREDENTIAL_ENVS,
  PROVIDER_DEFAULTS,
  PROVIDER_PRESETS,
  PROVIDER_PROTOCOLS,
  applyProviderPresetPatch,
  buildProviderConnectionPayloadModel,
  credentialEnvLabel,
  detectProviderPreset,
  isLocalLoopbackUrl,
  isLocalNoAuthPreset,
  presetRequiresEndpoint,
  providerRuntimeLabel,
  renderProviderPresetOptions,
  renderProviderRuntimeOptions,
} from "../src/provider-presets-model.js";
import {
  providerReferenceKindLabel,
  renderProviderConnectionRemovalView,
} from "../src/provider-removal-view.js";
import { renderSkillManagerView } from "../src/skill-manager-view.js";
import { renderSettingsPanelView } from "../src/settings-panel-view.js";
import {
  buildCommandPaletteItemsModel,
  filterCommandPaletteItems,
  getCommandPaletteSelectedIndex,
} from "../src/command-palette-model.js";
import { renderExecutionQueuePanelView } from "../src/execution-queue-view.js";

function makeBaseConnectionEditor(overrides = {}) {
  return {
    mode: "new",
    connectionId: "",
    status: "active",
    name: "Test Connection",
    preset: "openai",
    agentRuntime: "codex",
    provider: "openai",
    protocol: "codex-appserver",
    baseUrl: "",
    models: ["gpt-5.3-codex"],
    defaultModel: "gpt-5.3-codex",
    maxInputTokens: DEFAULT_PROVIDER_MAX_INPUT_TOKENS,
    maxOutputTokens: DEFAULT_PROVIDER_MAX_OUTPUT_TOKENS,
    contextCompressionEnabled: true,
    contextCompressionThresholdPercent: DEFAULT_CONTEXT_COMPRESSION_THRESHOLD_PERCENT,
    maxContinuationRounds: DEFAULT_MAX_CONTINUATION_ROUNDS,
    maxToolRounds: DEFAULT_MAX_TOOL_ROUNDS,
    credentialSource: "managed",
    credentialEnv: "OPENAI_API_KEY",
    apiKey: "",
    credentialConfigured: false,
    credentialStatus: "missing",
    metadataText: "{}",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. provider-presets-model.js
// ---------------------------------------------------------------------------

test("provider-presets-model exports expected defaults, runtimes, protocols, and all 11 presets", () => {
  assert.equal(DEFAULT_PROVIDER_MAX_INPUT_TOKENS, 524288);
  assert.equal(DEFAULT_PROVIDER_MAX_OUTPUT_TOKENS, 65536);
  assert.equal(DEFAULT_CONTEXT_COMPRESSION_THRESHOLD_PERCENT, 75);
  assert.equal(DEFAULT_MAX_CONTINUATION_ROUNDS, 8);
  assert.equal(DEFAULT_MAX_TOOL_ROUNDS, 32);

  assert.deepEqual(AGENT_RUNTIMES, ["codex", "claude-sdk", "glm", "kimi"]);
  assert.deepEqual(PROVIDER_CREDENTIAL_ENVS.codex, ["OPENAI_API_KEY", "CODEX_API_KEY"]);
  assert.equal(PROVIDER_PROTOCOLS["openai-responses"], "OpenAI Responses");
  assert.equal(CREDENTIAL_ENV_LABELS.OPENAI_API_KEY, "OpenAI API key");
  assert.equal(providerRuntimeLabel("claude-sdk"), "Anthropic Claude");
  assert.equal(providerRuntimeLabel("unknown-runtime"), "unknown-runtime");
  assert.equal(credentialEnvLabel("GLM_API_KEY"), "GLM API key / GLM_API_KEY");
  assert.equal(credentialEnvLabel("CUSTOM_KEY"), "Credential / CUSTOM_KEY");
  assert.match(renderProviderRuntimeOptions("glm"), /<option value="glm" selected>GLM 5\.2<\/option>/u);

  const expectedPresetKeys = [
    "openai",
    "anthropic",
    "deepseek",
    "glm",
    "kimi",
    "kimi-coding",
    "minimax",
    "openrouter",
    "ollama",
    "lm-studio",
    "custom",
  ];
  assert.deepEqual(Object.keys(PROVIDER_PRESETS), expectedPresetKeys);

  assert.equal(PROVIDER_PRESETS.openai.group, "cloud");
  assert.equal(PROVIDER_PRESETS.anthropic.group, "cloud");
  assert.equal(PROVIDER_PRESETS.deepseek.baseUrl, "https://api.deepseek.com/v1");
  assert.deepEqual(PROVIDER_PRESETS.deepseek.suggestedModels, ["deepseek-chat", "deepseek-reasoner"]);
  assert.equal(PROVIDER_PRESETS.glm.baseUrl, "https://open.bigmodel.cn/api/anthropic");
  assert.equal(PROVIDER_PRESETS.glm.label, "Zhipu GLM");
  assert.equal(PROVIDER_PRESETS.kimi.baseUrl, "https://api.moonshot.cn/v1");
  assert.equal(PROVIDER_PRESETS["kimi-coding"].baseUrl, "https://api.kimi.com/coding/v1");
  assert.equal(PROVIDER_PRESETS.minimax.baseUrl, "https://api.minimax.chat/v1");
  assert.equal(PROVIDER_PRESETS.minimax.model, "MiniMax-M1");
  assert.equal(PROVIDER_PRESETS.openrouter.baseUrl, "https://openrouter.ai/api/v1");
  assert.equal(PROVIDER_PRESETS.openrouter.group, "aggregator");
  assert.equal(PROVIDER_PRESETS.ollama.localNoAuth, true);
  assert.equal(PROVIDER_PRESETS.ollama.defaultLocalKey, "ollama-local-key");
  assert.equal(PROVIDER_PRESETS["lm-studio"].localNoAuth, true);
  assert.equal(PROVIDER_PRESETS["lm-studio"].defaultLocalKey, "lmstudio-local-key");
  assert.equal(PROVIDER_PRESETS.custom.group, "custom");
  assert.ok(PROVIDER_DEFAULTS.codex.credentialEnv);
});

test("loopback URL, local no-auth, endpoint requirement, and preset detection helpers", () => {
  assert.equal(isLocalLoopbackUrl("http://127.0.0.1:11434/v1"), true);
  assert.equal(isLocalLoopbackUrl("http://localhost:1234/v1"), true);
  assert.equal(isLocalLoopbackUrl("http://[::1]:11434/v1"), true);
  assert.equal(isLocalLoopbackUrl("https://127.0.0.5:8080/v1"), true);
  assert.equal(isLocalLoopbackUrl("https://api.openai.com/v1"), false);
  assert.equal(isLocalLoopbackUrl("https://127.0.0.1.evil.com/v1"), false);
  assert.equal(isLocalLoopbackUrl("ftp://127.0.0.1/v1"), false);
  assert.equal(isLocalLoopbackUrl("not-a-url"), false);
  assert.equal(isLocalLoopbackUrl(""), false);

  assert.equal(isLocalNoAuthPreset("ollama", "http://127.0.0.1:11434/v1"), true);
  assert.equal(isLocalNoAuthPreset("lm-studio"), true);
  assert.equal(isLocalNoAuthPreset("custom", "http://localhost:8000/v1"), true);
  assert.equal(isLocalNoAuthPreset("openai", ""), false);
  assert.equal(isLocalNoAuthPreset("deepseek", "https://api.deepseek.com/v1"), false);

  assert.equal(presetRequiresEndpoint({ preset: "openai", agentRuntime: "codex" }), false);
  assert.equal(presetRequiresEndpoint({ preset: "anthropic", agentRuntime: "claude-sdk" }), false);
  assert.equal(presetRequiresEndpoint({ preset: "deepseek", agentRuntime: "codex" }), true);
  assert.equal(presetRequiresEndpoint({ preset: "glm", agentRuntime: "glm" }), true);
  assert.equal(presetRequiresEndpoint({ preset: "kimi", agentRuntime: "kimi" }), true);
  assert.equal(presetRequiresEndpoint({ preset: "ollama", agentRuntime: "codex" }), true);
  assert.equal(presetRequiresEndpoint({ preset: "custom", agentRuntime: "codex" }), true);

  for (const [id, preset] of Object.entries(PROVIDER_PRESETS)) {
    assert.equal(
      detectProviderPreset({ agent_runtime: preset.runtime, provider: preset.provider, base_url: preset.baseUrl || "" }),
      id,
    );
  }
  assert.equal(
    detectProviderPreset({ agent_runtime: "codex", provider: "openai-compatible", base_url: "https://api.deepseek.com/v1" }),
    "deepseek",
  );
  assert.equal(
    detectProviderPreset({ agent_runtime: "codex", provider: "openai-compatible", base_url: "http://localhost:11434/v1" }),
    "ollama",
  );
  assert.equal(
    detectProviderPreset({ agent_runtime: "codex", provider: "openai-compatible", base_url: "http://127.0.0.1:1234/v1" }),
    "lm-studio",
  );
  assert.equal(
    detectProviderPreset({ agent_runtime: "codex", provider: "other", base_url: "https://gateway.internal/v1" }),
    "custom",
  );
  assert.equal(detectProviderPreset(null), "custom");
});

test("applyProviderPresetPatch populates suggested models, local credentialSource, and setup default name", () => {
  const deepseekPatch = applyProviderPresetPatch("deepseek", { setupOpen: true, mode: "new" });
  assert.equal(deepseekPatch.preset, "deepseek");
  assert.equal(deepseekPatch.agentRuntime, "codex");
  assert.equal(deepseekPatch.provider, "deepseek");
  assert.equal(deepseekPatch.protocol, "openai-compatible");
  assert.equal(deepseekPatch.baseUrl, "https://api.deepseek.com/v1");
  assert.deepEqual(deepseekPatch.models, ["deepseek-chat", "deepseek-reasoner"]);
  assert.equal(deepseekPatch.defaultModel, "deepseek-chat");
  assert.equal(deepseekPatch.credentialEnv, "OPENAI_API_KEY");
  assert.equal(deepseekPatch.name, "DeepSeek default");

  const ollamaPatch = applyProviderPresetPatch("ollama", { includeDefaultName: true });
  assert.equal(ollamaPatch.credentialSource, "managed");
  assert.equal(ollamaPatch.baseUrl, "http://127.0.0.1:11434/v1");
  assert.equal(ollamaPatch.name, "Ollama (Local) default");

  const fallbackPatch = applyProviderPresetPatch("non-existent");
  assert.equal(fallbackPatch.preset, "custom");
  assert.equal("name" in fallbackPatch, false);
});

test("buildProviderConnectionPayloadModel supports keyless Ollama/LM Studio/loopback while enforcing remote API keys", () => {
  const ollamaEditor = makeBaseConnectionEditor({
    name: "Local Ollama",
    ...applyProviderPresetPatch("ollama"),
    apiKey: "",
    credentialConfigured: false,
  });
  const ollamaResult = buildProviderConnectionPayloadModel(ollamaEditor);
  assert.equal(ollamaResult.ok, true);
  assert.equal(ollamaResult.payload.connection_id, "local-ollama");
  assert.equal(ollamaResult.payload.api_key, "ollama-local-key");
  assert.equal(ollamaResult.payload.base_url, "http://127.0.0.1:11434/v1");
  assert.equal(ollamaResult.payload.default_model, "qwen2.5-coder:14b");

  const lmStudioEditor = makeBaseConnectionEditor({
    name: "LM Studio",
    ...applyProviderPresetPatch("lm-studio"),
    apiKey: "",
    credentialConfigured: false,
  });
  const lmStudioResult = buildProviderConnectionPayloadModel(lmStudioEditor);
  assert.equal(lmStudioResult.ok, true);
  assert.equal(lmStudioResult.payload.api_key, "lmstudio-local-key");

  const customLoopbackEditor = makeBaseConnectionEditor({
    name: "Local vLLM",
    ...applyProviderPresetPatch("custom"),
    baseUrl: "http://localhost:8000/v1",
    models: ["llama-3.3-70b"],
    defaultModel: "llama-3.3-70b",
    apiKey: "",
    credentialConfigured: false,
  });
  const customLoopbackResult = buildProviderConnectionPayloadModel(customLoopbackEditor);
  assert.equal(customLoopbackResult.ok, true);
  assert.equal(customLoopbackResult.payload.api_key, "local-loopback-key");

  // Explicit user key on Ollama is respected and not overwritten.
  const explicitOllama = buildProviderConnectionPayloadModel({ ...ollamaEditor, apiKey: "custom-secret" });
  assert.equal(explicitOllama.ok, true);
  assert.equal(explicitOllama.payload.api_key, "custom-secret");

  // Already configured Ollama omits api_key on edit.
  const configuredOllama = buildProviderConnectionPayloadModel({ ...ollamaEditor, credentialConfigured: true, apiKey: "" });
  assert.equal(configuredOllama.ok, true);
  assert.equal("api_key" in configuredOllama.payload, false);

  // Non-local cloud presets still require API key when managed & unconfigured.
  const openaiMissingKey = buildProviderConnectionPayloadModel(makeBaseConnectionEditor({ apiKey: "" }));
  assert.equal(openaiMissingKey.ok, false);
  assert.equal(openaiMissingKey.message, "API key is required.");

  const deepseekMissingKey = buildProviderConnectionPayloadModel(
    makeBaseConnectionEditor({ name: "DeepSeek", ...applyProviderPresetPatch("deepseek"), apiKey: "" }),
  );
  assert.equal(deepseekMissingKey.ok, false);
  assert.equal(deepseekMissingKey.message, "API key is required.");

  // Endpoint enforcement for presets that need an endpoint.
  const deepseekMissingEndpoint = buildProviderConnectionPayloadModel(
    makeBaseConnectionEditor({ name: "DeepSeek", ...applyProviderPresetPatch("deepseek"), baseUrl: "", apiKey: "sk-test" }),
  );
  assert.equal(deepseekMissingEndpoint.ok, false);
  assert.equal(deepseekMissingEndpoint.message, "This provider requires an endpoint.");

  // Native web search validation still runs through setup-connection-model.
  const deepseekWebSearch = buildProviderConnectionPayloadModel(
    makeBaseConnectionEditor({
      name: "DeepSeek",
      ...applyProviderPresetPatch("deepseek"),
      protocol: "openai-responses",
      apiKey: "sk-test",
      metadataText: JSON.stringify({ native_web_search: true }),
    }),
  );
  assert.equal(deepseekWebSearch.ok, false);
  assert.match(deepseekWebSearch.message, /DeepSeek/u);
});

test("renderProviderPresetOptions groups all 11 presets into 4 optgroups and marks selection", () => {
  const html = renderProviderPresetOptions("ollama");
  assert.match(html, /<optgroup label="Cloud">/u);
  assert.match(html, /<optgroup label="China &amp; Aggregators">/u);
  assert.match(html, /<optgroup label="Local \(Free\)">/u);
  assert.match(html, /<optgroup label="Custom">/u);
  assert.match(html, /<option value="ollama" selected>Ollama \(Local\)<\/option>/u);
  assert.match(html, /<option value="deepseek" >DeepSeek<\/option>/u);
  assert.match(html, /<option value="openrouter" >OpenRouter<\/option>/u);
  assert.match(html, /<option value="lm-studio" >LM Studio \(Local\)<\/option>/u);

  const optionCount = (html.match(/<option /gu) || []).length;
  assert.equal(optionCount, Object.keys(PROVIDER_PRESETS).length);
});

// ---------------------------------------------------------------------------
// 2. provider-removal-view.js
// ---------------------------------------------------------------------------

test("provider-removal-view renders closed, active-disable, loading, error, blockers, migration, and delete states", () => {
  assert.equal(providerReferenceKindLabel("workflow_template"), "Workflow");
  assert.equal(providerReferenceKindLabel("agent_dag"), "DAG run");
  assert.equal(providerReferenceKindLabel("custom_kind"), "custom_kind");

  const makeState = (lifecycleOverrides = {}, connectionOverrides = {}, connections = []) => ({
    providerConnectionLifecycle: {
      open: true,
      loading: false,
      migrating: false,
      deleting: false,
      confirmDelete: false,
      report: null,
      targetConnectionId: "",
      targetModel: "",
      error: null,
      ...lifecycleOverrides,
    },
    registryEditor: {
      connection: { connectionId: "conn-1", status: "disabled", ...connectionOverrides },
    },
    providerConnections: connections,
    registryDisabling: false,
  });

  // Closed
  assert.equal(renderProviderConnectionRemovalView({ state: makeState({ open: false }) }), "");

  // Active -> disable required
  const activeHtml = renderProviderConnectionRemovalView({
    state: makeState({}, { status: "active" }, [{ connection_id: "conn-1", status: "active" }]),
  });
  assert.match(activeHtml, /Disable required/u);
  assert.match(activeHtml, /data-action="disable-provider-connection"/u);
  assert.match(activeHtml, /Disable and review references/u);

  // Loading
  const loadingHtml = renderProviderConnectionRemovalView({ state: makeState({ loading: true }) });
  assert.match(loadingHtml, /Checking references/u);
  assert.match(loadingHtml, /Scanning/u);

  // Error without report -> Retry
  const noReportHtml = renderProviderConnectionRemovalView({ state: makeState({ error: "Network failed" }) });
  assert.match(noReportHtml, /Network failed/u);
  assert.match(noReportHtml, /data-action="inspect-provider-connection-references">Retry<\/button>/u);

  // Blocking + migratable report
  const blockingHtml = renderProviderConnectionRemovalView({
    state: makeState({
      report: {
        blocking_count: 1,
        migratable_count: 1,
        historical_count: 2,
        can_delete: false,
        references: [
          { kind: "agent_run", label: "Run #4", detail: "Running", status: "running", blocking: true, migratable: false },
          { kind: "agent", label: "Planner", detail: "Default model", status: "active", blocking: false, migratable: true },
        ],
      },
    }),
    replacementProviderConnections: () => [{ connection_id: "conn-2", name: "Backup", models: ["m1"] }],
  });
  assert.match(blockingHtml, /1 running execution is still using this Connection/u);
  assert.doesNotMatch(blockingHtml, /data-action="migrate-provider-connection-references"/u);

  // Migratable with replacement + ready to confirm delete
  const migrateHtml = renderProviderConnectionRemovalView({
    state: makeState({
      targetConnectionId: "conn-2",
      targetModel: "m1",
      confirmDelete: true,
      report: {
        blocking_count: 0,
        migratable_count: 2,
        historical_count: 0,
        can_delete: true,
        references: [
          { kind: "agent", label: "Coder", detail: "Pinned", status: "active", blocking: false, migratable: true },
          { kind: "schedule", label: "Nightly", detail: "Cron", status: "enabled", blocking: false, migratable: true },
        ],
      },
    }),
    replacementProviderConnections: () => [{ connection_id: "conn-2", name: "Backup", models: ["m1", "m2"] }],
  });
  assert.match(migrateHtml, /data-field="connectionRemoval\.targetConnectionId"/u);
  assert.match(migrateHtml, /data-field="connectionRemoval\.targetModel"/u);
  assert.match(migrateHtml, /Migrate 2 references/u);
  assert.match(migrateHtml, /data-action="confirm-delete-provider-connection"/u);
  assert.match(migrateHtml, /Delete permanently/u);
});

// ---------------------------------------------------------------------------
// 3. skill-manager-view.js
// ---------------------------------------------------------------------------

test("skill-manager-view preserves bundled/workspace rows and adds open-standard badges for open_project/open_user", () => {
  const state = {
    registryEditor: {
      skill: {
        mode: "new",
        skillId: "",
        status: "active",
        name: "",
        description: "",
        category: "general",
        allowedToolsText: "",
        tagsText: "",
        inputSchemaText: "{}",
        outputContractText: "{}",
        metadataText: "{}",
      },
    },
    registrySaving: false,
    registryDisabling: false,
    skills: [{ skill_id: "legacy-1", category: "ops", allowed_tools: ["bash"], status: "active" }],
    skillHost: {
      loading: false,
      procedureOpen: false,
      procedureSaving: false,
      procedureError: null,
      procedureDraft: {
        id: "",
        name: "",
        description: "",
        instructions: "",
        activationKeywords: "",
        activationPolicy: "explicit_only",
        inputsText: "",
        outputsText: "",
        sourceSessionId: "",
      },
      profile: { auto_activation: true, update_policy: "notify" },
      lockfile: { entries: [{ id: "a" }] },
      observability: { evaluation_count: 4 },
      sourcePath: "",
      scan: null,
      sources: [],
      selectedId: "open-proj-skill",
      detail: {
        status: { skill_id: "open-proj-skill" },
        instructions: "# Project Open Skill",
      },
      packages: [
        { skill_id: "bundled-skill", name: "Bundled Core", version: "1.0.0", source: "bundled", status: "ready", enabled: false, description: "Built-in" },
        { skill_id: "workspace-skill", name: "Workspace Helper", version: "1.0.0", source: "workspace", status: "ready", enabled: true, description: "Local" },
        { skill_id: "open-proj-skill", name: "Repo Standards", version: "1.0.0", source: "open_project", status: "ready", enabled: true, description: "Project standard" },
        { skill_id: "open-user-skill", name: "Personal Playbook", version: "1.0.0", source: "open_user", status: "ready", enabled: false, description: "User standard" },
      ],
      invocations: [
        { skill_id: "open-proj-skill", status: "completed", activation_source: "explicit", verification_status: "passed", session_id: "sess-1" },
      ],
    },
  };

  const html = renderSkillManagerView({
    state,
    remoteSkillCatalog: { panel: () => '<div class="remote-catalog-stub">catalog</div>' },
  });

  assert.match(html, /Executable Skill Host/u);
  assert.match(html, /4 package\(s\) \/ 1 invocation\(s\)/u);
  assert.match(html, /remote-catalog-stub/u);
  assert.match(html, /data-action="select-skill-package" data-id="bundled-skill"/u);
  assert.match(html, /data-action="edit-skill" data-id="legacy-1"/u);

  // Bundled and workspace rows should NOT have open-standard badges
  const bundledRow = html.slice(html.indexOf('data-id="bundled-skill"'), html.indexOf('data-id="workspace-skill"'));
  assert.doesNotMatch(bundledRow, /skill-open-standard-badge/u);
  assert.match(bundledRow, />Enable<\/button>/u);

  const workspaceRow = html.slice(html.indexOf('data-id="workspace-skill"'), html.indexOf('data-id="open-proj-skill"'));
  assert.doesNotMatch(workspaceRow, /skill-open-standard-badge/u);
  assert.match(workspaceRow, />Disable<\/button>/u);

  // open_project and open_user rows display subtle open-standard badges
  const openProjectRow = html.slice(html.indexOf('data-id="open-proj-skill"'), html.indexOf('data-id="open-user-skill"'));
  assert.match(openProjectRow, /skill-open-standard-badge/u);
  assert.match(openProjectRow, /\.agents \/ \.claude/u);

  const openUserRow = html.slice(html.indexOf('data-id="open-user-skill"'), html.indexOf('class="skill-package-detail"'));
  assert.match(openUserRow, /skill-open-standard-badge/u);
  assert.match(openUserRow, /user \.agents \/ \.claude/u);
  assert.match(openUserRow, />Enable & approve<\/button>/u);

  // Also test procedure editor and scan permission delta rendering
  const openEditorHtml = renderSkillManagerView({
    state: {
      ...state,
      skillHost: {
        ...state.skillHost,
        procedureOpen: true,
        procedureError: "Missing name",
        scan: {
          installable: false,
          file_count: 3,
          total_bytes: 1024,
          signature: "unsigned",
          blockers: [{ code: "PERM", message: "Needs approval" }],
          permission_delta: {
            requires_review: true,
            added_tools: ["shell"],
            added_scripts: ["run.sh"],
          },
        },
      },
    },
  });
  assert.match(openEditorHtml, /procedure-skill-editor/u);
  assert.match(openEditorHtml, /Missing name/u);
  assert.match(openEditorHtml, /Approve upgrade/u);
  assert.match(openEditorHtml, /tool shell, script run\.sh/u);
});

// ---------------------------------------------------------------------------
// 4. settings-panel-view.js
// ---------------------------------------------------------------------------

test("settings-panel-view preserves security, desktop runtime, diagnostics, governance, and extraSectionsHtml slot", () => {
  const state = {
    desktop: {
      available: true,
      error: null,
      runtimeBusy: false,
      runtimeStatus: { docker: { status: "ready" }, images: [{ id: "worker", reference: "mymate/worker:latest", status: "ready" }] },
      services: [{ id: "api", status: "ready", managed: true }],
    },
    runtimeLoading: false,
    runtimeSummary: {
      execution_runtime: {
        runtime_dispatcher: { kind: "docker-pool" },
        runtime_health: { status: "healthy", detail: "All pools online" },
        node_provisioner: {
          capacity: { active_workers: 2, max_concurrent_workers: 8, queue_depth: 1, queue_limit: 50, queue_timeout_ms: 120000 },
          recovery: { cleanup_pending: 0, cleanup_failed: 0, last_reconciliation_status: "ok", discovered_containers: 2, removed_containers: 0, orphan_containers: 0 },
        },
      },
      planner: { provider_name: "OpenAI", fallback_provider_name: "Anthropic", llm_model: "gpt-5.3-codex", registered_provider_ids: ["openai", "anthropic"] },
      registry: { skill_count: 12, template_count: 4 },
    },
    agentDefinitions: [{ status: "active" }, { status: "disabled" }],
    security: {
      apiKey: "tok-123",
      credentialConfigured: true,
      credentialStorage: "encrypted",
      auditChainVerified: true,
      identity: {
        principal: { display_name: "Alice", principal_id: "usr-alice" },
        permissions: ["workspace.manage_members"],
        selected_workspace: { workspace_id: "ws-1", workspace_name: "Primary", role: "owner" },
        available_workspaces: [
          { workspace_id: "ws-1", workspace_name: "Primary", role: "owner" },
          { workspace_id: "ws-2", workspace_name: "Sandbox", role: "viewer" },
        ],
      },
      members: [{ display_name: "Bob", principal_id: "usr-bob", status: "active", role: "operator" }],
      auditEvents: [{ action: "workspace.update", principal_id: "usr-alice", outcome: "allowed", created_at: "2026-01-01T00:00:00Z" }],
    },
  };

  const html = renderSettingsPanelView({
    state,
    renderSystemPageTabs: () => '<nav class="system-tabs-stub"></nav>',
    renderTestDataPanel: () => '<section class="test-data-stub"></section>',
    renderGovernancePanel: (embedded) => `<div class="gov-stub" data-embedded="${embedded}"></div>`,
    hasDesktopCredentialVault: () => true,
    extraSectionsHtml: '<section class="subpanel span-2 im-channels-stub">IM Channels</section>',
  });

  assert.match(html, /system-tabs-stub/u);
  assert.match(html, /desktop-runtime-console/u);
  assert.match(html, /test-data-stub/u);
  assert.match(html, /data-action="select-security-workspace"[\s\S]*data-workspace-id="ws-1"/u);
  assert.match(html, /data-action="set-security-member-role" data-principal-id="usr-bob" data-role="admin" >/u);
  assert.match(html, /Chain verified/u);
  assert.match(html, /gov-stub" data-embedded="true"/u);
  assert.match(html, /docker-pool/u);
  assert.match(html, /2 \/ 8/u);
  assert.match(html, /2m/u);
  assert.match(html, /im-channels-stub/u);
  assert.ok(html.indexOf("im-channels-stub") < html.lastIndexOf("</section>"));
});

// ---------------------------------------------------------------------------
// 5. command-palette-model.js
// ---------------------------------------------------------------------------

test("command-palette-model builds all standard items, task shortcuts, extraItems, and filters/clamps cleanly", async () => {
  const calls = [];
  const state = {
    activeNav: "orchestrator",
    selectedSessionId: "sess-1",
    workspaceDetail: { session: { session_id: "sess-1" } },
    missions: [{ session_id: "m-1", title: "Release Q4", status: "running" }],
    sessions: [{ session_id: "s-1", title: "Debug API", status: "completed", workspace_state: { stage: "done" } }],
    notice: null,
  };

  const items = buildCommandPaletteItemsModel({
    state,
    getSelectedSessionInventoryItem: () => ({ session_id: "sess-1", title: "Current Task" }),
    getSessionInventoryLabels: (item) => ({ title: item.title, subtitle: item.status || "active" }),
    getMissionInventoryLabels: (item) => ({ title: item.title, subtitle: item.status }),
    switchDesktopNav: (nav) => calls.push(["nav", nav]),
    openWorkspaceFocusPanel: (panel) => calls.push(["focus", panel]),
    openSessionFromCommand: (kind, id) => calls.push(["session", kind, id]),
    openTaskActivityRail: (tab) => calls.push(["rail", tab]),
    setPendingWorkspaceFocus: (target) => calls.push(["pending", target]),
    applyPendingWorkspaceFocus: () => calls.push(["applyPending"]),
    loadRuntimeSummary: async () => calls.push(["loadRuntime"]),
    loadDashboardSummary: async () => calls.push(["loadDashboard"]),
    loadRegistry: async () => calls.push(["loadRegistry"]),
    loadWorkspaceData: async () => calls.push(["loadWorkspace"]),
    render: () => calls.push(["render"]),
    extraItems: [
      {
        key: "workspace:terminal",
        group: "Workspace",
        title: "Open Workspace Terminal",
        subtitle: "Interactive shell",
        keywords: ["terminal", "shell", "pty"],
        run: () => calls.push(["terminal"]),
      },
    ],
  });

  const keys = items.map((item) => item.key);
  assert.deepEqual(keys.slice(0, 3), ["task:approval", "task:evidence", "task:outputs"]);
  for (const requiredKey of [
    "nav:orchestrator",
    "nav:missions",
    "nav:sessions",
    "nav:dashboard",
    "nav:templates",
    "nav:agents",
    "nav:registry",
    "nav:settings",
    "workspace:compare",
    "workspace:graph",
    "refresh:workspace",
    "refresh:runtime",
    "refresh:dashboard",
    "workspace:terminal",
    "mission:m-1",
    "session:s-1",
  ]) {
    assert.ok(keys.includes(requiredKey), `missing command palette item ${requiredKey}`);
  }

  // Verify run handlers execute cleanly
  items.find((item) => item.key === "task:approval").run();
  items.find((item) => item.key === "workspace:terminal").run();
  await items.find((item) => item.key === "refresh:workspace").run();
  assert.deepEqual(calls, [
    ["rail", "task"],
    ["pending", "task-gate"],
    ["applyPending"],
    ["terminal"],
    ["loadWorkspace"],
    ["render"],
  ]);
  assert.equal(state.notice, "Workspace refreshed.");

  // Filtering and index clamping
  const terminalMatches = filterCommandPaletteItems(items, "workspace pty");
  assert.deepEqual(terminalMatches.map((item) => item.key), ["workspace:terminal"]);
  assert.equal(filterCommandPaletteItems(items, "   ").length, items.length);

  assert.equal(getCommandPaletteSelectedIndex([], 3), 0);
  assert.equal(getCommandPaletteSelectedIndex(items, -5), 0);
  assert.equal(getCommandPaletteSelectedIndex(items, 2), 2);
  assert.equal(getCommandPaletteSelectedIndex(items, 999), items.length - 1);
});

// ---------------------------------------------------------------------------
// 6. execution-queue-view.js
// ---------------------------------------------------------------------------

test("execution-queue-view renders empty state and populated gates/patches/interventions with exact focus attribute", () => {
  const emptyHtml = renderExecutionQueuePanelView({});
  assert.match(emptyHtml, /data-workspace-focus="execution-queue"/u);
  assert.match(emptyHtml, /<span class="badge neutral">0<\/span>/u);
  assert.match(emptyHtml, /No approvals, human inputs, interventions, or runtime patches are waiting\./u);

  const detail = {
    workspace_state: {
      latest_subtask: { node_name: "Build bundle", status: "running", progress_message: "Compiling assets" },
    },
    pending_approvals: [
      { approval_id: "apr-1", summary: "Run migration", status: "waiting_human", kind: "command" },
      { approval_id: "apr-2", summary: "Reconcile step", status: "waiting_human", reconciliation_type: "retry" },
    ],
    pending_human_inputs: [
      { input_request_id: "inp-1", summary: "Provide target region", status: "waiting_human", node_name: "Deploy" },
    ],
    dag_patches: [
      { patch_id: "pat-1", summary: "Add verification step", status: "proposed", reason: "User requested check", apply_supported: true },
      { patch_id: "pat-2", summary: "Already applied", status: "applied", apply_supported: true },
    ],
    interventions: [
      { intervention_id: "int-1", summary: "Prefer strict mode", status: "recorded", interpreted_intent: "Enable strict checks", kind: "guidance" },
    ],
  };

  const populatedHtml = renderExecutionQueuePanelView(detail, {
    isActionLoading: (action, id) => action === "approval-approve" && id === "apr-1",
    renderHumanInputSchemaForm: (input) => `<div class="schema-form-stub" data-for="${input.input_request_id}"></div>`,
    renderPatchReviewSummary: (patch) => `<div class="patch-summary-stub">${patch.patch_id}</div>`,
  });

  assert.match(populatedHtml, /data-workspace-focus="execution-queue"/u);
  assert.match(populatedHtml, /<span class="badge warn">6<\/span>/u);
  assert.match(populatedHtml, /Build bundle/u);
  assert.match(populatedHtml, /data-action="approve-approval" data-approval-id="apr-1" disabled>Saving\.\.\.<\/button>/u);
  assert.match(populatedHtml, /data-action="approve-approval" data-approval-id="apr-2" >Allow retry<\/button>/u);
  assert.match(populatedHtml, /data-action="reject-approval" data-approval-id="apr-2" >Record failure<\/button>/u);
  assert.match(populatedHtml, /schema-form-stub" data-for="inp-1"/u);
  assert.match(populatedHtml, /data-action="submit-human-input" data-input-request-id="inp-1"/u);
  assert.match(populatedHtml, /patch-summary-stub">pat-1<\/div>/u);
  assert.match(populatedHtml, /data-action="confirm-patch" data-patch-id="pat-1" >Confirm patch<\/button>/u);
  assert.match(populatedHtml, /data-action="confirm-patch" data-patch-id="pat-2" disabled>Confirm patch<\/button>/u);
  assert.match(populatedHtml, /Enable strict checks/u);
});
