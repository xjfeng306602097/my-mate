import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";
import { verifiedConversationTargets } from "../src/setup-connection-model.js";

import {
  AGENT_SKILL_PAGE_SIZE,
  DEFAULT_WORKSPACE_DENY_GLOBS,
  additionalWorkspaceDenyGlobs,
  agentContractJsonCustomized,
  agentRecommendedSettingsCustomized,
  agentSkillMode,
  agentSkillPolicy,
  applyAgentCapabilityPreset,
  applyAgentSkillMode,
  buildAgentSkillSelectionModel,
  configureDeepSeekHarness,
  filterAgentSkillOptions,
  unknownDeniedSkillIds,
} from "../src/agent-editor-model.js";

const studioRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = path.resolve(studioRoot, "..", "..");

test("selecting DSH pins a verified text connection and disables inherited capabilities", () => {
  const connection = (id, protocol, verification) => ({
    connection_id: id, protocol, status: "active", verification: { status: verification }, default_model: id,
  });
  const draft = { connectionId: "old", model: "old", allowedTools: "exec", lockedSkills: ["research"], workspaceRead: true,
    workspaceWrite: true, allowDelegation: true, allowModelEscalation: true, sandbox: "local", fallbackModels: "other" };
  const connections = [connection("old", "anthropic-messages", "verified"), connection("unverified", "openai-compatible", "failed"),
    connection("analysis", "openai-compatible", "verified")];
  const selected = configureDeepSeekHarness(draft, connections);
  assert.deepEqual([selected.connectionId, selected.model, selected.routingMode, selected.executor, selected.sandbox],
    ["analysis", "analysis", "pinned", "deepseek-harness", "docker"]);
  assert.deepEqual([selected.workspaceRead, selected.workspaceWrite, selected.allowDelegation, selected.allowModelEscalation],
    [false, false, false, false]);
  assert.deepEqual([selected.allowedTools, selected.lockedSkills, selected.dynamicSkillActivation, selected.fallbackModels], ["", [], false, ""]);
  assert.equal(configureDeepSeekHarness(draft, connections.slice(0, 2)).connectionId, "");
  const multi = { ...connections[2], models: ["unverified", "verified"], default_model: "unverified",
    verification: { status: "failed", model: "unverified" }, model_verifications: [{ status: "verified", model: "verified" }] };
  assert.equal(configureDeepSeekHarness(draft, [multi]).model, "verified");
});

test("Agent Editor offers signed-in Desktop executors without adding them to registered Connections", () => {
  const connection = (id) => ({ connection_id: id, status: "active",
    default_model: `${id}-default`, verification: { status: "verified" }, metadata: { desktop_local: true } });
  const state = createStudioState({ providerConnections: [], desktop: {
    localCodexConnection: connection("_desktop-local-codex"), localClaudeConnection: connection("_desktop-local-claude"),
    localAgents: [{ id: "codex", status: "signed_in" }, { id: "claude", status: "needs_sign_in" }],
  } });
  const { fns } = createAppRenderHarness({ functions: ["agentEditorConnections"], state, globals: { verifiedConversationTargets } });
  assert.deepEqual(Array.from(fns.agentEditorConnections(), (item) => item.connection_id), ["_desktop-local-codex"]);
  assert.deepEqual(state.providerConnections, []);
  state.desktop.localAgents[1].status = "signed_in";
  assert.deepEqual(Array.from(fns.agentEditorConnections(), (item) => item.connection_id), ["_desktop-local-codex", "_desktop-local-claude"]);
  state.desktop.localAgentsError = true;
  assert.deepEqual(Array.from(fns.agentEditorConnections()), []);
});

test("Skill usage modes map to the runtime policy without hiding deny rules", () => {
  const base = {
    lockedSkills: ["diagram-authoring"],
    deniedSkills: "unsafe-skill",
    dynamicSkillActivation: false,
  };

  const locked = applyAgentSkillMode(base, "locked");
  assert.equal(agentSkillMode(locked), "locked");
  assert.deepEqual(agentSkillPolicy(locked), {
    locked_skills: [{ skill_id: "diagram-authoring", version: null }],
    denied_skills: ["unsafe-skill"],
    dynamic_activation: false,
  });

  const automatic = applyAgentSkillMode(base, "automatic");
  assert.equal(agentSkillMode(automatic), "automatic");
  assert.deepEqual(agentSkillPolicy(automatic), {
    locked_skills: [],
    denied_skills: ["unsafe-skill"],
    dynamic_activation: true,
  });

  const none = applyAgentSkillMode(base, "none");
  assert.equal(agentSkillMode(none), "none");
  assert.deepEqual(agentSkillPolicy(none), {
    locked_skills: [],
    denied_skills: ["unsafe-skill"],
    dynamic_activation: false,
  });

  const emptyLocked = applyAgentSkillMode({ ...base, lockedSkills: [] }, "locked");
  assert.equal(agentSkillMode(emptyLocked), "locked");
  assert.deepEqual(agentSkillPolicy(emptyLocked), {
    locked_skills: [],
    denied_skills: ["unsafe-skill"],
    dynamic_activation: false,
  });
});

test("Skill picker filters by name or ID and reports unknown deny values", () => {
  const options = [
    { id: "artifact-document", name: "Document authoring" },
    { id: "diagram-authoring", name: "Diagram authoring" },
  ];
  assert.deepEqual(filterAgentSkillOptions(options, "DOCUMENT"), [options[0]]);
  assert.deepEqual(filterAgentSkillOptions(options, "diagram-authoring"), [options[1]]);
  assert.deepEqual(unknownDeniedSkillIds("artifact-document, typo-skill", options), ["typo-skill"]);
});

test("Skill selector paginates search results and the selected allowlist in groups of ten", () => {
  const options = Array.from({ length: 24 }, (_, index) => ({
    id: `skill-${String(index + 1).padStart(2, "0")}`,
    name: `Skill ${String(index + 1).padStart(2, "0")}`,
    description: index === 22 ? "Special diagram workflow" : "General workflow",
    sourceLabel: index % 2 ? "SkillHub" : "Built-in",
    available: true,
  }));
  const selected = [...options.slice(0, 12).map((item) => item.id), "removed-skill"];
  const model = buildAgentSkillSelectionModel(options, selected, {
    query: "workflow",
    resultPage: 3,
    selectedPage: 2,
  });

  assert.equal(AGENT_SKILL_PAGE_SIZE, 10);
  assert.equal(model.results.total, 24);
  assert.deepEqual(model.results.items.map((item) => item.id), options.slice(20).map((item) => item.id));
  assert.equal(model.selected.total, 13);
  assert.deepEqual(model.selected.items.map((item) => item.id), ["skill-11", "skill-12", "removed-skill"]);
  assert.equal(model.selected.items[2].available, false);

  const narrowed = buildAgentSkillSelectionModel(options, [], { query: "diagram", resultPage: 9 });
  assert.equal(narrowed.results.page, 1);
  assert.deepEqual(narrowed.results.items.map((item) => item.id), ["skill-23"]);
});

test("Studio's browser-safe deny glob mirror matches the shared security source", async () => {
  const source = await readFile(path.join(repositoryRoot, "packages", "shared-types", "src", "workspace-path-scope.ts"), "utf8");
  const block = source.match(/DEFAULT_WORKSPACE_DENY_GLOBS\s*=\s*\[([\s\S]*?)\];/u)?.[1] || "";
  const sharedDefaults = [...block.matchAll(/"([^"]+)"/gu)].map((match) => match[1]);
  assert.deepEqual(DEFAULT_WORKSPACE_DENY_GLOBS, sharedDefaults);
  assert.deepEqual(
    additionalWorkspaceDenyGlobs([...sharedDefaults, "private/**", "private/**"]),
    ["private/**"],
  );
});

test("recommended settings and contract disclosures open for customized values", () => {
  const defaults = {
    description: "",
    routingMode: "inherit",
    timeoutSeconds: 1800,
    capabilityTags: "",
  };
  assert.equal(agentRecommendedSettingsCustomized({ ...defaults }, defaults), false);
  assert.equal(agentRecommendedSettingsCustomized({ ...defaults, timeoutSeconds: 90 }, defaults), true);
  assert.equal(agentContractJsonCustomized("{}"), false);
  assert.equal(agentContractJsonCustomized('{"type":"object"}'), true);
});

test("capability presets produce a bounded read-only or workspace-write policy", () => {
  const capabilities = [
    { capability_id: "workspace_read_text", enabled: true, risk_level: "T1" },
    { capability_id: "workspace_apply_operations", enabled: true, risk_level: "T2" },
    { capability_id: "workspace_run_command", enabled: true, risk_level: "T2" },
  ];
  const draft = {
    allowedTools: "workspace_run_command",
    deniedTools: "workspace_read_text",
    workspaceRead: false,
    workspaceWrite: false,
  };
  const readOnly = applyAgentCapabilityPreset(draft, capabilities, "read-only");
  assert.equal(readOnly.workspaceRead, true);
  assert.equal(readOnly.workspaceWrite, false);
  assert.equal(readOnly.allowedTools, "workspace_read_text");
  assert.equal(readOnly.deniedTools, "");

  const writable = applyAgentCapabilityPreset(draft, capabilities, "workspace-write");
  assert.equal(writable.workspaceWrite, true);
  assert.equal(writable.allowedTools, "workspace_apply_operations, workspace_read_text");
  assert.doesNotMatch(writable.allowedTools, /workspace_run_command/u);
});

test("Agent Editor removes only confirmed dead UI fields and keeps denied tools visible", async () => {
  const renderer = await readFile(path.join(studioRoot, "src", "agent-editor-view.js"), "utf8");
  assert.doesNotMatch(renderer, /agentDefinition\.(routingPreference|allowModelEscalation|allowDelegation|fallbackModels)/u);
  assert.match(renderer, /agentDefinition\.deniedTools/u);
  assert.match(renderer, /agentDefinition\.skillMode/u);
  assert.match(renderer, /Find Skills/u);
  assert.match(renderer, /Selected Skills/u);
  assert.match(renderer, /Load from SkillHub/u);
  assert.match(renderer, /agent-skill-results-page/u);
  assert.match(renderer, /agent-skill-selected-page/u);
  assert.doesNotMatch(renderer, /type="checkbox" data-field="agentDefinition\.lockedSkill"/u);
  assert.match(renderer, /agentDefinition\.deniedSkills/u);
});

test("Agent Editor presents immutable deny globs separately from user additions", async () => {
  const source = await readFile(path.join(studioRoot, "src", "app.js"), "utf8");
  const editorSource = await readFile(path.join(studioRoot, "src", "agent-editor-view.js"), "utf8");
  const draftStart = source.indexOf("function emptyAgentDefinitionDraft()");
  const recordsStart = source.indexOf("function agentDefinitionDraftFromRecords(");
  const advancedStart = editorSource.indexOf("function renderAgentAdvancedPolicy(");
  const draftSource = source.slice(draftStart, recordsStart);
  const recordsSource = source.slice(recordsStart, source.indexOf("\nfunction ", recordsStart + 1));
  const advancedSource = editorSource.slice(advancedStart, editorSource.indexOf("export function renderAgentDefinitionEditor("));
  assert.match(draftSource, /workspaceDenyGlobs: ""/u);
  assert.match(recordsSource, /additionalWorkspaceDenyGlobs/u);
  assert.match(advancedSource, /Security baseline/u);
  assert.match(advancedSource, /Always active and cannot be removed/u);
  assert.match(advancedSource, /Additional denied paths/u);
  assert.match(advancedSource, /DEFAULT_WORKSPACE_DENY_GLOBS\.map/u);
});

test("Agent Editor progressively discloses defaults while preserving contracts and validation links", async () => {
  const source = await readFile(path.join(studioRoot, "src", "app.js"), "utf8");
  const editorSource = await readFile(path.join(studioRoot, "src", "agent-editor-view.js"), "utf8");
  const renderer = editorSource.slice(editorSource.indexOf("export function renderAgentDefinitionEditor("));
  const validationStart = source.indexOf("function agentDraftValidationDetails(");
  const validation = source.slice(validationStart, source.indexOf("\nfunction syncAgentModelBindingSummary", validationStart))
    + editorSource.slice(editorSource.indexOf("function agentValidationAttributes("), editorSource.indexOf("function renderAgentAdvancedPolicy("));

  assert.match(renderer, /id="agent-name"/u);
  assert.match(renderer, /id="agent-role"/u);
  assert.match(renderer, /id="agent-responsibility"/u);
  assert.match(renderer, /id="agent-system-prompt"/u);
  assert.match(renderer, /agentDefinition\.capabilityPreset/u);
  assert.match(renderer, /draft\.capabilityPreset === "custom"/u);
  assert.match(renderer, /class="agent-recommended-settings"/u);
  assert.match(renderer, /recommendedSettingsCustomized \? "Customized/u);
  assert.match(renderer, /Acceptance criteria/u);
  assert.match(renderer, /Verification steps/u);
  assert.match(renderer, /class="agent-contract-json"/u);
  assert.match(renderer, /inputContractCustomized[^\n]+\? "open"/u);
  assert.match(renderer, /outputContractCustomized[^\n]+\? "open"/u);
  assert.match(renderer, /agentValidationAttributes/u);
  assert.match(validation, /aria-invalid/u);
  assert.match(validation, /aria-errormessage/u);
  assert.match(validation, /agent-validation-name/u);
  assert.match(validation, /agent-validation-input-contract/u);
});

test("Agent Editor preserves its local scroll and focused Skill mode across full renders", async () => {
  const source = await readFile(path.join(studioRoot, "src", "app.js"), "utf8");
  const captureStart = source.indexOf("function captureAgentEditorView()");
  const renderStart = source.indexOf("function render()", captureStart);
  const preservation = source.slice(captureStart, renderStart);
  const renderer = source.slice(renderStart, source.indexOf("\nfunction handleChange", renderStart));
  const editor = await readFile(path.join(studioRoot, "src", "agent-editor-view.js"), "utf8");

  assert.match(editor, /data-agent-editor-key/u);
  assert.match(preservation, /\.agent-editor-scroll/u);
  assert.match(preservation, /scrollTop: scroller\.scrollTop/u);
  assert.match(preservation, /focus\(\{ preventScroll: true \}\)/u);
  assert.match(renderer, /const preservedAgentEditorView = captureAgentEditorView\(\)/u);
  assert.match(renderer, /restoreAgentEditorView\(preservedAgentEditorView\)/u);
});

test("Agent Editor uses compact segmented controls for capability, Skill, and model routing choices", async () => {
  const renderer = await readFile(path.join(studioRoot, "src", "agent-editor-view.js"), "utf8");
  const styles = await readFile(path.join(studioRoot, "src", "styles.css"), "utf8");

  assert.equal((renderer.match(/agent-compact-choice/gu) || []).length, 3);
  assert.match(renderer, /agent-capability-preset-description/u);
  assert.match(renderer, /agent-skill-mode-description/u);
  assert.match(renderer, /agent-routing-mode-description/u);
  assert.match(styles, /\.agent-compact-choice\s*\{/u);
  assert.match(styles, /min-height: 30px/u);
  assert.match(styles, /focus-visible/u);
});

test("Runtime defaults use compact controls without weakening immutable path boundaries", async () => {
  const source = await readFile(path.join(studioRoot, "src", "agent-editor-view.js"), "utf8");
  const styles = await readFile(path.join(studioRoot, "src", "styles.css"), "utf8");
  const advancedStart = source.indexOf("function renderAgentAdvancedPolicy(");
  const advanced = source.slice(advancedStart, source.indexOf("export function renderAgentDefinitionEditor("));

  assert.match(advanced, /class="agent-runtime-defaults"/u);
  assert.match(advanced, /class="agent-runtime-parameter-grid"/u);
  assert.equal((advanced.match(/class="agent-runtime-toggle"/gu) || []).length, 5);
  assert.match(advanced, /class="agent-runtime-path-grid"/u);
  assert.match(advanced, /DEFAULT_WORKSPACE_DENY_GLOBS\.map/u);
  assert.match(advanced, /Always active and cannot be removed/u);
  assert.match(styles, /\.agent-runtime-defaults\s+:is\(input:not\(\[type="checkbox"\]\), select\)[\s\S]*?min-height: 32px/u);
  assert.match(styles, /\.agent-runtime-toggle\s*\{[\s\S]*?min-height: 32px/u);
  assert.match(styles, /\.agent-runtime-toggle input\s*\{[\s\S]*?width: 14px;[\s\S]*?height: 14px/u);
});
