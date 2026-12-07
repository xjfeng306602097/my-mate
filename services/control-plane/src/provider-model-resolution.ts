import { getProviderConnection, listDelegationProviderConnections, listProviderConnections, providerConnectionStatus, providerModelConfigurationRevision, providerModelVerification, resolveProviderModelLimits } from "./provider-connection-store.js";
import { isDesktopAgentConnection } from "./desktop-codex-conversation.js";
import { getProviderCircuitState } from "./provider-circuit-breaker.js";
import { getActiveWorkspaceId } from "./request-security.js";
import { isPlainObject, slugify } from "./utils.js";
import type { AgentVersionRecord, ModelRequirement, ProviderConnectionRecord, ProviderModelCapability, ResolvedModelRoute } from "./types.js";

const CAPABILITIES: ProviderModelCapability[] = ["generation", "tool_definitions", "tool_continuation"];
export const MODEL_REQUIREMENT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    mode: { type: "string", enum: ["exact", "inherit", "preferred"] },
    model: { type: ["string", "null"], minLength: 1, maxLength: 200 },
    provider_connection_id: { type: ["string", "null"], minLength: 1, maxLength: 160 },
    required_capabilities: { type: "array", items: { type: "string", enum: CAPABILITIES }, uniqueItems: true },
    minimum_context_window: { type: ["integer", "null"], minimum: 1 },
    minimum_output_tokens: { type: ["integer", "null"], minimum: 1 },
    fallback: { type: "string", enum: ["forbid"] },
  },
};
type MatchMode = "exact" | "exact_or_alias" | "suggestions";
export interface ProviderModelCandidate {
  provider_connection_id: string;
  connection_name: string;
  provider: string;
  model_deployment_id: string;
  model: string;
  connection_revision: string;
  match: "exact" | "explicit_alias" | "suggestion";
  catalog_source: "declared";
  status: ProviderConnectionRecord["status"];
  credential_configured: boolean;
  credential_status: "configured" | "missing" | "unavailable";
  verification: { status: "verified" | "failed" | "unverified"; tested_at: string | null; configuration_revision: string | null };
  capabilities: Record<ProviderModelCapability, boolean | null>;
  limits: { context_window: number | null; max_output_tokens: number | null; source: "configured" | "inferred_or_legacy" };
  health: ReturnType<typeof getProviderCircuitState>;
  eligible: boolean;
  reasons: string[];
}

export interface ProviderModelSearchInput {
  includeDesktop?: boolean;
  workspaceId: string;
  query?: string | null;
  matchMode?: MatchMode;
  providerConnectionId?: string | null;
  requiredCapabilities?: ProviderModelCapability[];
  minimumContextWindow?: number | null;
  minimumOutputTokens?: number | null;
  limit?: number;
  offset?: number;
}

function invalid(message: string): never {
  throw Object.assign(new Error(message), { code: "model_requirement_invalid" });
}

function optionalString(value: unknown, field: string, maxLength = 200): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) return invalid(`${field} must be a non-empty string of at most ${maxLength} characters.`);
  return value.trim();
}

function positiveInteger(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return invalid(`${field} must be a positive integer.`);
  return value;
}

function capabilities(value: unknown): ProviderModelCapability[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => !CAPABILITIES.includes(item))) return invalid("required_capabilities contains an unsupported capability.");
  return CAPABILITIES.filter((item) => value.includes(item));
}

export function normalizeModelRequirement(value: unknown, legacyModel?: string | null): ModelRequirement | null {
  if (value === undefined || value === null) {
    return legacyModel ? normalizeModelRequirement({ mode: "exact", model: legacyModel }) : null;
  }
  if (typeof value !== "object" || Array.isArray(value)) return invalid("model_requirement must be an object.");
  const record = value as Record<string, unknown>;
  const fields = ["mode", "model", "provider_connection_id", "required_capabilities", "minimum_context_window", "minimum_output_tokens", "fallback"];
  if (Object.keys(record).some((field) => !fields.includes(field))) return invalid("model_requirement contains an unknown field.");
  const model = optionalString(record.model, "model");
  const mode = record.mode ?? (model ? "exact" : "inherit");
  if (!["exact", "inherit", "preferred"].includes(mode as string)) return invalid("model_requirement.mode must be exact, inherit, or preferred.");
  if (mode === "exact" && !model) return invalid("Exact model requirements must specify model.");
  if (mode === "inherit" && model) return invalid("Inherited model requirements cannot specify model.");
  if (legacyModel != null && optionalString(legacyModel, "model") !== model) return invalid("Legacy model conflicts with model_requirement.");
  if (record.fallback !== undefined && record.fallback !== "forbid") return invalid("Cross-model fallback is not enabled; fallback must be forbid.");
  return { mode: mode as ModelRequirement["mode"], model, provider_connection_id: optionalString(record.provider_connection_id, "provider_connection_id", 160), required_capabilities: capabilities(record.required_capabilities), minimum_context_window: positiveInteger(record.minimum_context_window, "minimum_context_window"), minimum_output_tokens: positiveInteger(record.minimum_output_tokens, "minimum_output_tokens"), fallback: "forbid" };
}

export { providerModelConfigurationRevision } from "./provider-connection-store.js";

function modelMatch(connection: ProviderConnectionRecord, model: string, query: string | null, mode: MatchMode): ProviderModelCandidate["match"] | null {
  if (!query || model === query) return "exact";
  const aliases = connection.metadata.model_aliases;
  if (mode !== "exact" && aliases && typeof aliases === "object" && !Array.isArray(aliases) && Object.hasOwn(aliases, query) && (aliases as Record<string, unknown>)[query] === model) return "explicit_alias";
  if (mode === "suggestions" && model.toLocaleLowerCase().includes(query.toLocaleLowerCase())) return "suggestion";
  return null;
}

function allCandidates(input: ProviderModelSearchInput): ProviderModelCandidate[] {
  const workspaceId = optionalString(input.workspaceId, "workspaceId");
  if (!workspaceId || (getActiveWorkspaceId() && getActiveWorkspaceId() !== workspaceId)) return [];
  const query = optionalString(input.query, "query");
  const connectionId = optionalString(input.providerConnectionId, "providerConnectionId");
  const mode = input.matchMode ?? "exact_or_alias";
  if (!["exact", "exact_or_alias", "suggestions"].includes(mode)) return invalid("Invalid model search match mode.");
  const required = capabilities(input.requiredCapabilities);
  const contextMinimum = positiveInteger(input.minimumContextWindow, "minimumContextWindow");
  const outputMinimum = positiveInteger(input.minimumOutputTokens, "minimumOutputTokens");
  const candidates: ProviderModelCandidate[] = [];
  const explicitDesktop = connectionId && isDesktopAgentConnection(connectionId) ? getProviderConnection(connectionId) : null;
  const connections = explicitDesktop ? [explicitDesktop] : input.includeDesktop ? listDelegationProviderConnections() : listProviderConnections();
  for (const connection of connections.filter((item) => item.workspace_id === workspaceId && (!connectionId || item.connection_id === connectionId))) {
    const credential = providerConnectionStatus(connection);
    for (const model of [...new Set([...connection.models, ...(connection.default_model ? [connection.default_model] : [])])]) {
      const match = modelMatch(connection, model, query, mode);
      if (!match) continue;
      const verification = providerModelVerification(connection, model);
      const observed = Object.fromEntries(CAPABILITIES.map((name) => [name, verification?.capabilities[name] ?? null])) as ProviderModelCandidate["capabilities"];
      const descriptorSources = connection.metadata.model_descriptor_sources;
      const knownLimits = Array.isArray(descriptorSources)
        ? descriptorSources.some((item) => isPlainObject(item) && item.model === model && item.source === "configured")
        : (descriptorSources as Record<string, unknown> | undefined)?.[model] === "configured";
      const limits = resolveProviderModelLimits(connection, model);
      const health = getProviderCircuitState(connection.connection_id, model);
      const reasons: string[] = [];
      if (connection.status !== "active") reasons.push("disabled");
      if (!credential.credential_configured) reasons.push(credential.credential_status === "missing" ? "credential_missing" : "credential_unavailable");
      if (!verification) reasons.push("unverified");
      else if (verification.status !== "verified") reasons.push("verification_failed");
      for (const name of required) if (observed[name] !== true) reasons.push(`${observed[name] === null ? "capability_unknown" : "capability_unsupported"}:${name}`);
      if (contextMinimum && !knownLimits) reasons.push("context_window_unknown");
      else if (contextMinimum && limits.context_window < contextMinimum) reasons.push("context_window_insufficient");
      if (outputMinimum && !knownLimits) reasons.push("output_limit_unknown");
      else if (outputMinimum && limits.max_output_tokens < outputMinimum) reasons.push("output_limit_insufficient");
      if (health.state === "open") reasons.push("provider_degraded");
      if (match === "suggestion") reasons.push("suggestion_only");
      const revision = providerModelConfigurationRevision(connection, model);
      candidates.push({
        provider_connection_id: connection.connection_id, connection_name: connection.name,
        provider: connection.provider, model, model_deployment_id: `deployment_${connection.connection_id}_${slugify(model)}`,
        connection_revision: revision, match, catalog_source: "declared", status: connection.status,
        credential_configured: credential.credential_configured, credential_status: credential.credential_status,
        // The legacy probe has no stored configuration fingerprint. Do not claim otherwise.
        verification: { status: verification?.status ?? "unverified", tested_at: verification?.tested_at ?? null, configuration_revision: null },
        capabilities: observed, limits: { context_window: knownLimits ? limits.context_window : null, max_output_tokens: knownLimits ? limits.max_output_tokens : null, source: knownLimits ? "configured" : "inferred_or_legacy" },
        health, eligible: reasons.length === 0, reasons,
      });
    }
  }
  return candidates.sort((a, b) => a.provider_connection_id.localeCompare(b.provider_connection_id) || a.model.localeCompare(b.model));
}

export function searchProviderModels(input: ProviderModelSearchInput): { candidates: ProviderModelCandidate[]; total: number; offset: number; limit: number; next_offset: number | null } {
  const limit = input.limit ?? 20;
  const offset = input.offset ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 10000) return invalid("Model search requires limit 1–100 and offset 0–10000.");
  const all = allCandidates(input);
  return { candidates: all.slice(offset, offset + limit), total: all.length, offset, limit, next_offset: offset + limit < all.length ? offset + limit : null };
}

export interface AgentRouteResolution {
  status: "resolved" | "blocked" | "ambiguous";
  route: ResolvedModelRoute | null;
  reasons: string[];
  issues: string[];
  candidates: ProviderModelCandidate[];
}

export function resolveAgentRoute(input: {
  workspaceId: string;
  agentVersion?: AgentVersionRecord | null;
  modelPolicy?: AgentVersionRecord["model_policy"];
  requirement?: unknown;
  defaultRoute?: { provider_connection_id: string | null; model: string | null } | null;
  requiredTools?: string[];
}): AgentRouteResolution {
  const requirement = normalizeModelRequirement(input.requirement) || normalizeModelRequirement({ mode: "inherit" })!;
  const policy = input.agentVersion?.model_policy || input.modelPolicy;
  const routingMode = policy?.routing_mode || (!policy?.provider_connection_id && !policy?.model ? "inherit" : policy.allow_runtime_override === false ? "pinned" : "preferred");
  const pinned = routingMode === "pinned";
  const blocked = (reason: string, candidates: ProviderModelCandidate[] = []): AgentRouteResolution => ({ status: "blocked", route: null, reasons: [reason], issues: [reason], candidates });
  if (input.agentVersion && input.agentVersion.workspace_id !== input.workspaceId) return blocked("agent_workspace_mismatch");
  if (pinned && requirement.provider_connection_id && policy?.provider_connection_id && requirement.provider_connection_id !== policy.provider_connection_id) return blocked("pinned_provider_conflict");
  const requestedModel = requirement.model;
  const inheritTask = input.requirement != null && requirement.mode === "inherit" && !pinned;
  const model = requestedModel || (pinned ? policy?.model : null) || (inheritTask ? input.defaultRoute?.model : null) || (routingMode === "preferred" ? policy?.model : null) || input.defaultRoute?.model || null;
  const connectionId = requirement.provider_connection_id || (pinned ? policy?.provider_connection_id : null)
    || (inheritTask && input.defaultRoute?.model ? input.defaultRoute.provider_connection_id : null)
    || (!requestedModel && routingMode === "preferred" ? policy?.provider_connection_id : null)
    || (!requestedModel ? input.defaultRoute?.provider_connection_id : null) || null;
  const required = new Set<ProviderModelCapability>(["generation", ...requirement.required_capabilities]);
  if ((input.requiredTools?.length || 0) > 0) { required.add("tool_definitions"); required.add("tool_continuation"); }
  const evaluateSingleTarget = (targetModel: string | null, targetConnectionId: string | null): AgentRouteResolution => {
    const candidates = allCandidates({ workspaceId: input.workspaceId, query: targetModel, matchMode: "exact_or_alias", providerConnectionId: targetConnectionId, requiredCapabilities: [...required], minimumContextWindow: requirement.minimum_context_window, minimumOutputTokens: requirement.minimum_output_tokens });
    if (pinned && requestedModel && policy?.model && candidates.some((candidate) => candidate.model !== policy.model)) return blocked("pinned_model_conflict", candidates);
    const eligible = candidates.filter((candidate) => candidate.eligible && (!pinned || !policy?.model || candidate.model === policy.model));
    if (!eligible.length) {
      const reasons = candidates.length
        ? [...new Set(candidates.flatMap((candidate) => candidate.reasons))].concat(
            pinned && requestedModel && policy?.model && requestedModel !== policy.model ? ["pinned_model_conflict"] : [],
          )
        : [pinned && requestedModel && policy?.model && requestedModel !== policy.model ? "pinned_model_conflict" : "provider_model_unavailable"];
      return { status: "blocked", route: null, reasons, issues: reasons, candidates };
    }
    // A task's chosen connection breaks ties; an arbitrary catalog order never does.
    const preferred = !targetConnectionId && input.defaultRoute?.provider_connection_id
      ? eligible.filter((candidate) => candidate.provider_connection_id === input.defaultRoute!.provider_connection_id)
      : [];
    const choices = preferred.length ? preferred : eligible;
    if (choices.length !== 1) return { status: "ambiguous", route: null, reasons: ["provider_model_ambiguous"], issues: ["provider_model_ambiguous"], candidates };
    const selected = choices[0]!;
    return { status: "resolved", reasons: [], issues: [], candidates, route: {
      provider_connection_id: selected.provider_connection_id, model: selected.model, model_deployment_id: selected.model_deployment_id,
      connection_revision: selected.connection_revision, requirement: { ...requirement, required_capabilities: CAPABILITIES.filter((name) => required.has(name)) },
      verification_tested_at: selected.verification.tested_at,
    } };
  };
  const isPreferredMode = !pinned && (requirement.mode === "preferred" || (input.requirement == null && routingMode === "preferred"));
  if (isPreferredMode) {
    const targets: Array<{ model: string | null; connectionId: string | null }> = [];
    const seenTargets = new Set<string>();
    const pushTarget = (targetModel: string | null | undefined, targetConnectionId: string | null | undefined) => {
      const normalizedModel = targetModel?.trim() || null;
      const normalizedConn = targetConnectionId?.trim() || null;
      const key = `${normalizedConn || ""}\u0000${normalizedModel || ""}`;
      if (seenTargets.has(key)) return;
      seenTargets.add(key);
      targets.push({ model: normalizedModel, connectionId: normalizedConn });
    };
    if (requirement.model) {
      pushTarget(requirement.model, requirement.provider_connection_id || null);
    }
    if (routingMode === "preferred" && policy?.model) {
      pushTarget(policy.model, requirement.provider_connection_id || policy.provider_connection_id || null);
    }
    if (input.defaultRoute?.model) {
      pushTarget(input.defaultRoute.model, requirement.provider_connection_id || input.defaultRoute.provider_connection_id || null);
    }
    if (!targets.length) {
      pushTarget(null, requirement.provider_connection_id || null);
    }
    let primaryBlocked: AgentRouteResolution | null = null;
    for (const target of targets) {
      const resolution = evaluateSingleTarget(target.model, target.connectionId);
      if (resolution.status === "resolved" || resolution.status === "ambiguous") return resolution;
      primaryBlocked ??= resolution;
    }
    return primaryBlocked || blocked("provider_model_unavailable");
  }
  return evaluateSingleTarget(model, connectionId);
}

const MODEL_SELECTION_SIGNAL_PATTERN = /(?:(?:^|[^a-z0-9_])(?:gpt|o\d|claude|sonnet|opus|haiku|gemini|deepseek|kimi|glm|qwen|mistral|llama|minimax|doubao|hunyuan|codex|openrouter)[-\w.]*|模型|厂商|provider|连接)/iu;
const MODEL_SELECTION_STOPWORDS = new Set([
  "default", "local", "custom", "primary", "agent", "chat", "task", "main", "test",
]);
const PURE_ASCII_MODEL_TOKEN = /^[a-z0-9._-]+$/i;

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function hasWorkspaceModelSelectionSignal(userText: string, workspaceId = "default"): boolean {
  if (!userText || !userText.trim()) return false;
  if (MODEL_SELECTION_SIGNAL_PATTERN.test(userText)) return true;
  const normalizedWorkspaceId = workspaceId.trim() || "default";
  const lowerText = userText.toLowerCase();
  const connections = listProviderConnections("active", normalizedWorkspaceId).filter(
    (connection) => (connection.workspace_id || "default") === normalizedWorkspaceId,
  );
  for (const connection of connections) {
    const aliases = isPlainObject(connection.metadata?.model_aliases)
      ? Object.keys(connection.metadata.model_aliases)
      : [];
    const terms = [
      connection.name,
      connection.provider,
      ...connection.models,
      ...(connection.default_model ? [connection.default_model] : []),
      ...aliases,
    ];
    for (const rawTerm of terms) {
      const token = String(rawTerm || "").trim().toLowerCase();
      if (token.length < 3 || MODEL_SELECTION_STOPWORDS.has(token)) continue;
      if (PURE_ASCII_MODEL_TOKEN.test(token)) {
        const boundary = new RegExp(`(?:^|[^a-z0-9_])${escapeRegexLiteral(token)}(?:$|[^a-z0-9_])`, "i");
        if (boundary.test(lowerText)) return true;
      } else if (lowerText.includes(token)) {
        return true;
      }
    }
  }
  return false;
}
