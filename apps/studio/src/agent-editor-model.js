import { connectionModels, preferredAgentBinding } from "./agent-model-binding-model.js";
import { providerModelVerification } from "./setup-connection-model.js";

export function deepSeekHarnessConnections(connections) {
  return connections.flatMap(connection => {
    if (connection.protocol !== "openai-compatible" || connection.status !== "active" || connection.credential_configured === false) return [];
    const models = connectionModels(connection).filter(model => providerModelVerification(connection, model)?.status === "verified");
    if (!models.length) return [];
    const defaultModel = models[0];
    return [{ ...connection, default_model: defaultModel, models, verification: providerModelVerification(connection, defaultModel) }];
  });
}

export function configureDeepSeekHarness(draft, connections) {
  return {
    ...applyAgentSkillMode(draft, AGENT_SKILL_MODES.none),
    ...preferredAgentBinding(deepSeekHarnessConnections(connections), draft.connectionId, draft.model),
    executor: "deepseek-harness", sandbox: "docker", routingMode: "pinned", capabilityPreset: "custom", allowedTools: "",
    workspaceRead: false, workspaceWrite: false, allowDelegation: false, allowModelEscalation: false, fallbackModels: "",
  };
}

export const AGENT_SKILL_MODES = Object.freeze({
  automatic: "automatic",
  locked: "locked",
  none: "none",
});

export function agentSkillMode(draft) {
  if (Object.values(AGENT_SKILL_MODES).includes(draft?.skillMode)) return draft.skillMode;
  if (draft?.dynamicSkillActivation !== false) return AGENT_SKILL_MODES.automatic;
  return Array.isArray(draft?.lockedSkills) && draft.lockedSkills.length
    ? AGENT_SKILL_MODES.locked
    : AGENT_SKILL_MODES.none;
}

export function applyAgentSkillMode(draft, mode) {
  const next = { ...draft, skillMode: mode };
  if (mode === AGENT_SKILL_MODES.automatic) {
    next.dynamicSkillActivation = true;
    next.lockedSkills = [];
  } else if (mode === AGENT_SKILL_MODES.locked) {
    next.dynamicSkillActivation = false;
    next.lockedSkills = Array.isArray(draft?.lockedSkills) ? [...draft.lockedSkills] : [];
  } else if (mode === AGENT_SKILL_MODES.none) {
    next.dynamicSkillActivation = false;
    next.lockedSkills = [];
  } else {
    throw new Error(`Unknown Agent Skill mode: ${mode}`);
  }
  return next;
}

export function agentSkillPolicy(draft) {
  const mode = agentSkillMode(draft);
  return {
    locked_skills: (mode === AGENT_SKILL_MODES.locked && Array.isArray(draft?.lockedSkills) ? draft.lockedSkills : [])
      .filter(Boolean)
      .map((skillId) => ({ skill_id: skillId, version: null })),
    denied_skills: parseAgentCsv(draft?.deniedSkills),
    dynamic_activation: mode === AGENT_SKILL_MODES.automatic,
  };
}

export function filterAgentSkillOptions(options, query) {
  const normalize = (value) => String(value || "").normalize("NFKC").trim().toLowerCase();
  const needle = normalize(query);
  if (!needle) return [...options];
  return options.filter((option) => {
    const keywords = (option?.activationKeywords || []).map(normalize);
    return normalize([option?.name, option?.id, option?.description, option?.category, option?.sourceLabel, ...keywords].join(" ")).includes(needle)
      || keywords.some((keyword) => keyword.length >= 3 && needle.includes(keyword));
  });
}

export const AGENT_SKILL_PAGE_SIZE = 10;

export function paginateAgentSkillOptions(options, requestedPage, pageSize = AGENT_SKILL_PAGE_SIZE) {
  const normalizedPageSize = Math.max(1, Number.isFinite(Number(pageSize)) ? Math.floor(Number(pageSize)) : AGENT_SKILL_PAGE_SIZE);
  const pageCount = Math.max(1, Math.ceil(options.length / normalizedPageSize));
  const page = Math.min(pageCount, Math.max(1, Number.isFinite(Number(requestedPage)) ? Math.floor(Number(requestedPage)) : 1));
  const start = (page - 1) * normalizedPageSize;
  return {
    items: options.slice(start, start + normalizedPageSize),
    page,
    pageCount,
    pageSize: normalizedPageSize,
    total: options.length,
    rangeStart: options.length ? start + 1 : 0,
    rangeEnd: Math.min(options.length, start + normalizedPageSize),
  };
}

export function buildAgentSkillSelectionModel(options, selectedIds, input = {}) {
  const byId = new Map();
  for (const option of options || []) {
    if (!option?.id || byId.has(option.id)) continue;
    byId.set(option.id, { ...option });
  }
  const selected = parseAgentCsv(selectedIds).map((id) => byId.get(id) || {
    id,
    name: id,
    description: "This Skill is no longer available in the Workspace.",
    sourceLabel: "Unavailable",
    available: false,
  });
  const results = filterAgentSkillOptions([...byId.values()], input.query);
  return {
    results: paginateAgentSkillOptions(results, input.resultPage, input.pageSize),
    selected: paginateAgentSkillOptions(selected, input.selectedPage, input.pageSize),
  };
}

export function unknownDeniedSkillIds(deniedSkills, options) {
  const available = new Set(options.map((option) => option?.id).filter(Boolean));
  return parseAgentCsv(deniedSkills).filter((skillId) => !available.has(skillId));
}

export function parseAgentCsv(value) {
  const values = Array.isArray(value) ? value : String(value || "").split(",");
  return [...new Set(values.map((item) => String(item).trim()).filter(Boolean))];
}

// Keep synchronized with packages/shared-types/src/workspace-path-scope.ts.
// Studio is served from apps/studio and cannot import a source file outside
// that static root, so this browser-safe mirror is guarded by a regression test.
export const DEFAULT_WORKSPACE_DENY_GLOBS = Object.freeze([
  ".git/**",
  ".ssh/**",
  ".aws/**",
  ".azure/**",
  ".gnupg/**",
  "**/.env",
  "**/*.pem",
  "**/*.p12",
  "**/*.pfx",
  "**/*.key",
  "**/*.keystore",
]);

export function additionalWorkspaceDenyGlobs(value) {
  const defaults = new Set(DEFAULT_WORKSPACE_DENY_GLOBS);
  return parseAgentCsv(value).filter((glob) => !defaults.has(glob));
}

const RECOMMENDED_SETTING_FIELDS = Object.freeze([
  "description",
  "routingMode",
  "connectionId",
  "model",
  "maxToolRounds",
  "continuationRounds",
  "compressionThreshold",
  "compressionEnabled",
  "timeoutSeconds",
  "sandbox",
  "autonomyMode",
  "memoryEnabled",
  "memoryWriteMode",
  "automaticRecall",
  "capabilityTags",
  "deniedTools",
  "workspaceRead",
  "workspaceWrite",
  "workspaceReadGlobs",
  "workspaceWriteGlobs",
  "workspaceDenyGlobs",
]);

export function agentRecommendedSettingsCustomized(draft, defaults) {
  return RECOMMENDED_SETTING_FIELDS.some((field) => {
    const current = draft?.[field];
    const baseline = defaults?.[field];
    if (typeof current === "string" || typeof baseline === "string") {
      return String(current || "").trim() !== String(baseline || "").trim();
    }
    return current !== baseline;
  });
}

export function agentContractJsonCustomized(value) {
  const normalized = String(value || "").trim();
  return normalized !== "" && normalized !== "{}";
}

export function applyAgentCapabilityBatchToDraft(draft, capabilities, mode) {
  const allowed = new Set(parseAgentCsv(draft?.allowedTools));
  const denied = new Set(parseAgentCsv(draft?.deniedTools));
  for (const capability of capabilities) {
    const id = capability?.capability_id;
    if (!id) continue;
    if (mode === "authorize-safe") {
      if (capability.enabled === false || capability.risk_level === "T2") continue;
      allowed.add(id);
      denied.delete(id);
    } else if (mode === "restrict-sensitive") {
      if (capability.enabled !== false && capability.risk_level !== "T2") continue;
      allowed.delete(id);
      denied.add(id);
    } else if (mode === "clear") {
      allowed.delete(id);
      denied.delete(id);
    } else {
      throw new Error(`Unknown Agent capability batch: ${mode}`);
    }
  }
  return {
    ...draft,
    allowedTools: [...allowed].sort().join(", "),
    deniedTools: [...denied].sort().join(", "),
  };
}

export function applyAgentCapabilityPreset(draft, capabilities, preset) {
  if (preset === "custom") return { ...draft };
  let next = { ...draft, allowedTools: "", deniedTools: "" };
  next = applyAgentCapabilityBatchToDraft(next, capabilities, "authorize-safe");
  next.workspaceRead = true;
  next.workspaceWrite = preset === "workspace-write";
  if (preset === "workspace-write") {
    const writeCapabilityIds = capabilities
      .filter((capability) => capability?.enabled !== false)
      .map((capability) => capability?.capability_id)
      .filter((id) => id === "workspace_apply_operations" || id === "workspace_write_text");
    const allowed = new Set(parseAgentCsv(next.allowedTools));
    for (const id of writeCapabilityIds) allowed.add(id);
    next.allowedTools = [...allowed].sort().join(", ");
  }
  return next;
}
