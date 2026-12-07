import path from "node:path";
import { validateNativeWebSearchSetting } from "./provider-native-web-search.js";
import { DESKTOP_CLAUDE_CONNECTION_ID, DESKTOP_CODEX_CONNECTION_ID, isDesktopAgentConnection, getDesktopAgentConnection } from "./desktop-codex-conversation.js";
import { createHash } from "node:crypto";
import { getProviderDescriptor, providerCredentialEnvNames } from "@my-mate/shared-types/provider-descriptor";
import { PROVIDER_CONNECTIONS_DIR } from "./config.js";
import { getActiveWorkspaceId } from "./request-security.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import type {
  ProviderConnectionRecord,
  ProviderConnectionSnapshot,
  AgentBindingSnapshot,
  ProviderConnectionVerification,
  ProviderModelDescriptor,
  RegistryStatus,
  UpsertProviderConnectionRequest,
} from "./types.js";
import { ensureDir, nowIso, slugify, writeJsonAtomic } from "./utils.js";
import { validateProviderConnection } from "./validators.js";
import {
  createManagedProviderCredentialEnvelope,
  managedProviderCredentialStatus,
  writeManagedProviderCredentialCompatibilityEnvelope,
} from "./provider-secret-store.js";
import { deletePrimaryProvider, listPrimaryProviders, readPrimaryProvider, writePrimaryModelDeployment, writePrimaryProvider, writePrimaryProviderDefinition, writePrimaryProviderWithSecretEnvelope } from "./relational/registry/primary-store.js";

export const DEFAULT_PROVIDER_MAX_INPUT_TOKENS = 524_288;
export const DEFAULT_PROVIDER_MAX_OUTPUT_TOKENS = 65_536;
export const DEFAULT_CONTEXT_COMPRESSION_ENABLED = true;
export const DEFAULT_CONTEXT_COMPRESSION_THRESHOLD_PERCENT = 75;
export const DEFAULT_MAX_CONTINUATION_ROUNDS = 8;
export const DEFAULT_MAX_TOOL_ROUNDS = 32;
export const MAX_PROVIDER_INPUT_TOKENS = 1_048_576;
export const MAX_PROVIDER_OUTPUT_TOKENS = 131_072;
export const MAX_PROVIDER_TOOL_ROUNDS = 128;

function syncRelationalProviderIdentity(record: ProviderConnectionRecord): void {
  const providerId = `provider_${slugify(record.provider || record.name || record.connection_id)}`;
  const provider = {
    provider_id: providerId, workspace_id: record.workspace_id || "default", name: record.provider || record.name,
    protocol: record.protocol, provider_family: record.provider || "custom", capabilities: ["chat", "streaming", ...(record.max_tool_rounds > 0 ? ["tools"] : [])],
    status: record.status, metadata: { source: "provider-connection", connection_id: record.connection_id }, created_at: record.created_at, updated_at: record.updated_at,
  };
  writePrimaryProviderDefinition(provider);
  for (const model of [...new Set([record.default_model, ...record.models].filter((value): value is string => typeof value === "string" && !!value.trim()))]) {
    const limits = resolveProviderModelLimits(record, model);
    writePrimaryModelDeployment({ deployment_id: `deployment_${record.connection_id}_${slugify(model)}`, workspace_id: record.workspace_id || "default", provider_id: providerId, connection_id: record.connection_id, model, display_name: `${record.name} / ${model}`, modalities: ["text"], context_window: limits.context_window, max_output_tokens: limits.max_output_tokens, supports_tools: record.max_tool_rounds > 0, supports_streaming: true, status: record.status, connection_revision: providerModelConfigurationRevision(record, model), metadata: { source: "provider-connection" }, created_at: record.created_at, updated_at: record.updated_at });
  }
}

function normalizeTokenLimit(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
  field = "token_limit",
): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= maximum) return value;
  throw new Error(`${field} must be an integer between ${minimum} and ${maximum}.`);
}

function finiteNonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function requireTokenLimit(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
  field: string,
): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= maximum) return value;
  throw new Error(`${field} must be an integer between ${minimum} and ${maximum}.`);
}

function inferredModelLimits(agentRuntime: string): Omit<ProviderModelDescriptor, "model"> {
  if (agentRuntime === "kimi") return { context_window: 131_072, max_output_tokens: 8_192 };
  if (agentRuntime === "claude-sdk") return { context_window: 200_000, max_output_tokens: 65_536 };
  if (agentRuntime === "codex") return { context_window: 400_000, max_output_tokens: 128_000 };
  if (agentRuntime === "glm") return { context_window: 200_000, max_output_tokens: 65_536 };
  return { context_window: 131_072, max_output_tokens: 16_384 };
}

function normalizeModelDescriptors(
  values: unknown,
  models: string[],
  agentRuntime: string,
  strict = false,
): ProviderModelDescriptor[] {
  if (strict && values !== undefined && !Array.isArray(values)) {
    throw new Error("model_descriptors must be an array.");
  }
  const candidates = Array.isArray(values) ? values : [];
  const byModel = new Map<string, ProviderModelDescriptor>();
  for (const candidate of candidates) {
    const value = candidate && typeof candidate === "object" && !Array.isArray(candidate)
      ? candidate as Record<string, unknown>
      : null;
    const model = typeof value?.model === "string" ? value.model.trim() : "";
    const valid = !!model && models.includes(model) &&
      typeof value?.context_window === "number" && Number.isInteger(value.context_window) && value.context_window >= 4_096 && value.context_window <= MAX_PROVIDER_INPUT_TOKENS &&
      typeof value?.max_output_tokens === "number" && Number.isInteger(value.max_output_tokens) && value.max_output_tokens >= 1_024 && value.max_output_tokens <= MAX_PROVIDER_OUTPUT_TOKENS;
    if (!valid) {
      if (strict) throw new Error("Every model descriptor must reference a configured model and contain valid token limits.");
      continue;
    }
    if (byModel.has(model)) {
      if (strict) throw new Error(`Duplicate model descriptor for ${model}.`);
      continue;
    }
    byModel.set(model, {
      model,
      context_window: value!.context_window as number,
      max_output_tokens: value!.max_output_tokens as number,
    });
  }
  const inferred = inferredModelLimits(agentRuntime);
  return models.map((model) => byModel.get(model) || { model, ...inferred });
}

function uniqueModels(values: unknown, defaultModel?: string | null): string[] {
  const candidates = Array.isArray(values) ? values : [];
  return [...new Set([
    ...candidates.filter((item): item is string => typeof item === "string").map((item) => item.trim()),
    defaultModel?.trim() || "",
  ].filter(Boolean))];
}

function normalizeVerification(
  value: (Omit<ProviderConnectionVerification, "capabilities" | "timings"> & {
    capabilities?: Partial<ProviderConnectionVerification["capabilities"]>;
    timings?: Partial<ProviderConnectionVerification["timings"]>;
  }) | null | undefined,
  trustExplicitLegacyVerification = false,
): ProviderConnectionRecord["verification"] {
  if (!value) return null;
  const stored = value as ProviderConnectionVerification & {
    capabilities?: Partial<ProviderConnectionVerification["capabilities"]>;
    timings?: Partial<ProviderConnectionVerification["timings"]>;
  };
  const hasCompleteCapabilities = typeof stored.capabilities?.generation === "boolean" &&
    typeof stored.capabilities?.tool_definitions === "boolean" &&
    typeof stored.capabilities?.tool_continuation === "boolean";
  const legacyVerified = trustExplicitLegacyVerification && stored.status === "verified";
  const capabilities = {
    generation: hasCompleteCapabilities ? stored.capabilities!.generation! : legacyVerified,
    tool_definitions: hasCompleteCapabilities ? stored.capabilities!.tool_definitions! : legacyVerified,
    tool_continuation: hasCompleteCapabilities ? stored.capabilities!.tool_continuation! : legacyVerified,
  };
  const basicVerified = stored.status === "verified" &&
    capabilities.generation && capabilities.tool_definitions;
  return {
    status: basicVerified ? "verified" : "failed",
    tested_at: stored.tested_at,
    detail: !hasCompleteCapabilities && stored.status === "verified" && !trustExplicitLegacyVerification
      ? "Retest required: the previous Connection test did not verify tool-result continuation."
      : stored.detail,
    duration_ms: stored.duration_ms,
    model: stored.model,
    capabilities,
    timings: {
      model_catalog_ms: finiteNonNegativeNumber(stored.timings?.model_catalog_ms),
      tool_call_ms: finiteNonNegativeNumber(stored.timings?.tool_call_ms),
      tool_continuation_ms: finiteNonNegativeNumber(stored.timings?.tool_continuation_ms),
    },
  };
}

function modelVerifications(record: ProviderConnectionRecord): ProviderConnectionVerification[] {
  if (isDesktopAgentConnection(record.connection_id)) return record.verification ? [record.verification] : [];
  const byModel = new Map<string, ProviderConnectionVerification>();
  // The latest model probe remains authoritative for its model, including
  // failures. A model-less verification is a connection-level assertion and
  // is used only when no model-specific result exists.
  for (const candidate of [...(record.model_verifications || []), record.verification]) {
    const verification = normalizeVerification(candidate);
    if (!verification) continue;
    if (verification.model === null) {
      byModel.set("__connection__", verification);
    } else if (record.models.includes(verification.model)) {
      byModel.set(verification.model, verification);
    }
  }
  return [...byModel.values()];
}

export function providerModelVerification(
  record: ProviderConnectionRecord,
  model: string | null | undefined,
): ProviderConnectionVerification | null {
  const verifications = modelVerifications(record);
  return verifications.find((item) => item.model === model)
    || verifications.find((item) => item.model === null)
    || null;
}

export function hasVerifiedProviderModel(record: ProviderConnectionRecord): boolean {
  return modelVerifications(record).some((item) => item.status === "verified");
}

function normalizeRecord(record: ProviderConnectionRecord): ProviderConnectionRecord {
  const defaultModel = record.default_model?.trim() || null;
  const models = uniqueModels(record.models, defaultModel);
  return {
    ...record,
    protocol: record.protocol || getProviderDescriptor(record.agent_runtime)?.default_protocol || "openai-compatible",
    models,
    default_model: defaultModel,
    model_descriptors: normalizeModelDescriptors(record.model_descriptors, models, record.agent_runtime),
    max_input_tokens: normalizeTokenLimit(
      record.max_input_tokens,
      DEFAULT_PROVIDER_MAX_INPUT_TOKENS,
      4_096,
      MAX_PROVIDER_INPUT_TOKENS,
      "max_input_tokens",
    ),
    max_output_tokens: normalizeTokenLimit(
      record.max_output_tokens,
      DEFAULT_PROVIDER_MAX_OUTPUT_TOKENS,
      1_024,
      MAX_PROVIDER_OUTPUT_TOKENS,
      "max_output_tokens",
    ),
    context_compression_enabled:
      typeof record.context_compression_enabled === "boolean"
        ? record.context_compression_enabled
        : DEFAULT_CONTEXT_COMPRESSION_ENABLED,
    context_compression_threshold_percent: normalizeTokenLimit(
      record.context_compression_threshold_percent,
      DEFAULT_CONTEXT_COMPRESSION_THRESHOLD_PERCENT,
      50,
      95,
      "context_compression_threshold_percent",
    ),
    max_continuation_rounds: normalizeTokenLimit(
      record.max_continuation_rounds,
      DEFAULT_MAX_CONTINUATION_ROUNDS,
      0,
      32,
      "max_continuation_rounds",
    ),
    max_tool_rounds: normalizeTokenLimit(
      record.max_tool_rounds,
      DEFAULT_MAX_TOOL_ROUNDS,
      1,
      MAX_PROVIDER_TOOL_ROUNDS,
      "max_tool_rounds",
    ),
    credential_source: record.credential_source || "environment",
    verification: normalizeVerification(record.verification),
    model_verifications: modelVerifications({ ...record, models }),
  };
}

function readAndMigrateRecord(file: string): ProviderConnectionRecord {
  const stored = getJsonStorageBackend().readJson<ProviderConnectionRecord>(file);
  const normalized = normalizeRecord(stored);
  const storedVerification = stored.verification as (ProviderConnectionVerification & {
    capabilities?: unknown;
    timings?: unknown;
  }) | null;
  if (
    !Array.isArray(stored.model_descriptors) ||
    (storedVerification && (!storedVerification.capabilities || !storedVerification.timings))
  ) {
    getJsonStorageBackend().writeJson(file, normalized);
  }
  return normalized;
}

function connectionPath(connectionId: string): string {
  return path.join(PROVIDER_CONNECTIONS_DIR, `${connectionId}.json`);
}

function normalizeStatus(value: unknown): RegistryStatus {
  return value === "disabled" ? "disabled" : "active";
}

function normalizeUrl(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  const parsed = new URL(value.trim());
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname))) {
    throw new Error("Provider base_url must use HTTPS, except for localhost development.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Provider base_url must not contain credentials, query parameters, or fragments.");
  }
  return parsed.toString().replace(/\/+$/, "");
}

function assertSecretFreeMetadata(value: unknown, path = "metadata"): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSecretFreeMetadata(item, `${path}[${index}]`));
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (/(?:secret|token|password|api[_-]?key|authorization|credential)/i.test(key)) {
      throw new Error(`Provider Connection ${path}.${key} cannot store secret material.`);
    }
    assertSecretFreeMetadata(nested, `${path}.${key}`);
  }
}

function assertValid(record: ProviderConnectionRecord): void {
  if (isDesktopAgentConnection(record.connection_id)) throw new Error("This connection is managed by My Mate Desktop.");
  const allowed = providerCredentialEnvNames(record.agent_runtime);
  if (!allowed.includes(record.credential_env)) {
    throw new Error(`Credential env ${record.credential_env} is not allowed for ${record.agent_runtime}.`);
  }
  if (getProviderDescriptor(record.agent_runtime)?.requires_base_url && !record.base_url) {
    throw new Error(`${record.agent_runtime} Provider Connection requires a configured base_url.`);
  }
  assertSecretFreeMetadata(record.metadata);
  if (!validateProviderConnection(record)) {
    const detail = validateProviderConnection.errors?.map((item) => `${item.instancePath} ${item.message}`).join("; ");
    throw new Error(`Provider Connection validation failed: ${detail || "unknown error"}`);
  }
}

export function listProviderConnections(status?: RegistryStatus, explicitWorkspaceId?: string): ProviderConnectionRecord[] {
  const workspaceId = explicitWorkspaceId?.trim() || getActiveWorkspaceId();
  const relational = listPrimaryProviders(workspaceId || undefined);
  if (relational !== undefined) return relational.map(normalizeRecord).filter((item) => !status || item.status === status);
  return getJsonStorageBackend().listJsonFiles(PROVIDER_CONNECTIONS_DIR)
    .map((file) => readAndMigrateRecord(file))
    .filter((item) => !workspaceId || (item.workspace_id || "default") === workspaceId)
    .filter((item) => !status || item.status === status)
    .sort((left, right) => left.connection_id.localeCompare(right.connection_id));
}

/** Native text transports are discoverable for delegation only within the trusted desktop owner context. */
export function listDelegationProviderConnections(status?: RegistryStatus): ProviderConnectionRecord[] {
  const desktop = [getDesktopAgentConnection("codex"), getDesktopAgentConnection("claude")]
    .filter((item): item is ProviderConnectionRecord => item !== null && (!status || item.status === status));
  return [...listProviderConnections(status), ...desktop];
}

export function getProviderConnection(connectionId: string): ProviderConnectionRecord | null {
  if (connectionId === DESKTOP_CODEX_CONNECTION_ID) return getDesktopAgentConnection("codex");
  if (connectionId === DESKTOP_CLAUDE_CONNECTION_ID) return getDesktopAgentConnection("claude");
  const relational = readPrimaryProvider(connectionId, getActiveWorkspaceId() || undefined);
  if (relational !== undefined) return relational ? normalizeRecord(relational) : null;
  const file = connectionPath(connectionId);
  if (!getJsonStorageBackend().exists(file)) return null;
  const record = readAndMigrateRecord(file);
  const workspaceId = getActiveWorkspaceId();
  return workspaceId && record.workspace_id !== workspaceId ? null : record;
}

function canRetainVerification(
  current: ProviderConnectionRecord | null,
  next: ProviderConnectionRecord,
  apiKeyChanged: boolean,
): boolean {
  if (!current || apiKeyChanged) return false;

  const connectionChanged =
    current.agent_runtime !== next.agent_runtime ||
    current.provider !== next.provider ||
    current.protocol !== next.protocol ||
    current.base_url !== next.base_url ||
    current.workspace_id !== next.workspace_id ||
    current.credential_source !== next.credential_source ||
    current.credential_env !== next.credential_env ||
    current.status !== next.status;
  return !connectionChanged;
}

export function upsertProviderConnection(input: UpsertProviderConnectionRequest): ProviderConnectionRecord {
  if (isDesktopAgentConnection(input.connection_id?.trim())) throw new Error("This connection is managed by My Mate Desktop.");
  const connectionId = slugify(input.connection_id || input.name) || "provider-connection";
  ensureDir(PROVIDER_CONNECTIONS_DIR);
  const existingPath = connectionPath(connectionId);
  const activeWorkspaceId = getActiveWorkspaceId();
  if (getJsonStorageBackend().exists(existingPath)) {
    const existing = getJsonStorageBackend().readJson<ProviderConnectionRecord>(existingPath);
    if (activeWorkspaceId && existing.workspace_id !== activeWorkspaceId) {
      throw new Error("PROVIDER_CONNECTION_ID_CONFLICT");
    }
  }
  const current = getProviderConnection(connectionId);
  const timestamp = nowIso();
  const agentRuntime = input.agent_runtime.trim();
  if (agentRuntime === "openclaw") {
    throw new Error("OpenClaw Provider Connections are retired. Configure the model provider directly.");
  }
  const defaultModel = input.default_model?.trim() || null;
  const models = uniqueModels(input.models ?? current?.models, defaultModel);
  const credentialSource = input.api_key?.trim()
    ? "managed"
    : input.credential_source || current?.credential_source || "environment";
  const credentialEnv = input.credential_env?.trim() || current?.credential_env || providerCredentialEnvNames(agentRuntime)[0] || "PROVIDER_API_KEY";
  const record: ProviderConnectionRecord = {
    connection_id: connectionId,
    workspace_id: getActiveWorkspaceId() || current?.workspace_id || "default",
    name: input.name.trim(),
    agent_runtime: agentRuntime,
    provider: input.provider?.trim() || agentRuntime,
    protocol: input.protocol || current?.protocol || getProviderDescriptor(agentRuntime)?.default_protocol || "openai-compatible",
    base_url: normalizeUrl(input.base_url),
    models,
    default_model: defaultModel || models[0] || null,
    model_descriptors: normalizeModelDescriptors(
      input.model_descriptors ?? current?.model_descriptors,
      models,
      agentRuntime,
      input.model_descriptors !== undefined,
    ),
    max_input_tokens: requireTokenLimit(
      input.max_input_tokens,
      current?.max_input_tokens || DEFAULT_PROVIDER_MAX_INPUT_TOKENS,
      4_096,
      MAX_PROVIDER_INPUT_TOKENS,
      "max_input_tokens",
    ),
    max_output_tokens: requireTokenLimit(
      input.max_output_tokens,
      current?.max_output_tokens || DEFAULT_PROVIDER_MAX_OUTPUT_TOKENS,
      1_024,
      MAX_PROVIDER_OUTPUT_TOKENS,
      "max_output_tokens",
    ),
    context_compression_enabled:
      typeof input.context_compression_enabled === "boolean"
        ? input.context_compression_enabled
        : current?.context_compression_enabled ?? DEFAULT_CONTEXT_COMPRESSION_ENABLED,
    context_compression_threshold_percent: normalizeTokenLimit(
      input.context_compression_threshold_percent,
      current?.context_compression_threshold_percent || DEFAULT_CONTEXT_COMPRESSION_THRESHOLD_PERCENT,
      50,
      95,
      "context_compression_threshold_percent",
    ),
    max_continuation_rounds: normalizeTokenLimit(
      input.max_continuation_rounds,
      current?.max_continuation_rounds ?? DEFAULT_MAX_CONTINUATION_ROUNDS,
      0,
      32,
      "max_continuation_rounds",
    ),
    max_tool_rounds: normalizeTokenLimit(
      input.max_tool_rounds,
      current?.max_tool_rounds ?? DEFAULT_MAX_TOOL_ROUNDS,
      1,
      MAX_PROVIDER_TOOL_ROUNDS,
      "max_tool_rounds",
    ),
    credential_source: credentialSource,
    credential_env: credentialEnv,
    verification: null,
    status: normalizeStatus(input.status || current?.status),
    metadata: {
      ...(input.metadata || current?.metadata || {}),
      // Limits inferred for legacy records cannot prove a model's capacity.
      // Keep model names in values rather than object keys: metadata key
      // validation treats arbitrary keys as field names and may reject a
      // perfectly valid model such as `workspace-authorization-retry-model`
      // as if it were a secret-bearing field. The resolver accepts the legacy
      // object representation when reading older records.
      model_descriptor_sources: models.map((model) => ({
        model,
        source: input.model_descriptors?.some((descriptor) => descriptor.model === model)
          ? "configured"
          : input.model_descriptors === undefined
            ? ((current?.metadata.model_descriptor_sources as Record<string, unknown> | undefined)?.[model] === "configured"
              ? "configured"
              : "inferred_or_legacy")
            : "inferred_or_legacy",
      })),
    },
    created_at: current?.created_at || timestamp,
    updated_at: timestamp,
  };
  validateNativeWebSearchSetting(record);
  if (current && canRetainVerification(current, record, Boolean(input.api_key?.trim()))) {
    record.verification = current.verification && (!current.verification.model || record.models.includes(current.verification.model))
      ? current.verification : null;
    record.model_verifications = modelVerifications(current).filter((item) => !item.model || record.models.includes(item.model));
  } else {
    record.model_verifications = [];
  }
  assertValid(record);
  const credential = input.api_key?.trim()
    ? createManagedProviderCredentialEnvelope({
      connectionId,
      workspaceId: record.workspace_id,
      apiKey: input.api_key,
    })
    : null;
  const relationalPrimary = credential
    ? writePrimaryProviderWithSecretEnvelope(record, credential)
    : writePrimaryProvider(record);
  syncRelationalProviderIdentity(record);
  const writeMirrors = () => {
    writeJsonAtomic(connectionPath(connectionId), record);
    if (credential) writeManagedProviderCredentialCompatibilityEnvelope(credential);
  };
  // Legacy storage can commit both mirror records together. Relational-primary
  // has already committed its authoritative pair in one SQLite transaction.
  if (relationalPrimary) writeMirrors();
  else {
    const storage = getJsonStorageBackend();
    if (storage.transaction) storage.transaction(writeMirrors);
    else writeMirrors();
  }
  return record;
}

export function resolveProviderModelLimits(
  connection: ProviderConnectionRecord,
  model: string,
): ProviderModelDescriptor {
  const descriptor = connection.model_descriptors?.find((item) => item.model === model)
    || { model, ...inferredModelLimits(connection.agent_runtime) };
  return {
    model,
    context_window: Math.min(connection.max_input_tokens, descriptor.context_window),
    max_output_tokens: Math.min(connection.max_output_tokens, descriptor.max_output_tokens),
  };
}

/** Request-affecting configuration only; labels and repeated probes do not change a route. */
export function providerModelConfigurationRevision(connection: ProviderConnectionRecord, model: string): string {
  return createHash("sha256").update(JSON.stringify({
    connection_id: connection.connection_id, workspace_id: connection.workspace_id,
    agent_runtime: connection.agent_runtime, provider: connection.provider, protocol: connection.protocol,
    base_url: connection.base_url, credential_source: connection.credential_source, credential_env: connection.credential_env,
    status: connection.status, model, limits: resolveProviderModelLimits(connection, model),
    max_tool_rounds: connection.max_tool_rounds, max_continuation_rounds: connection.max_continuation_rounds,
    context_compression_enabled: connection.context_compression_enabled,
    context_compression_threshold_percent: connection.context_compression_threshold_percent,
    openai_tool_schema_dialect: connection.metadata.openai_tool_schema_dialect ?? null,
    native_web_search: connection.metadata.native_web_search === true,
    context_compression_model: connection.metadata.context_compression_model ?? null,
  })).digest("hex");
}

export function recordProviderConnectionVerification(
  connectionId: string,
  verification: Omit<ProviderConnectionVerification, "capabilities" | "timings"> & {
    capabilities?: ProviderConnectionVerification["capabilities"];
    timings?: ProviderConnectionVerification["timings"];
  },
): ProviderConnectionRecord {
  const current = getProviderConnection(connectionId);
  if (!current) throw new Error("PROVIDER_CONNECTION_NOT_FOUND");
  if (verification.model && !current.models.includes(verification.model)) {
    throw new Error("PROVIDER_VERIFICATION_MODEL_NOT_DECLARED");
  }
  // Direct callers are trusted internal fixtures/services that historically
  // used status=verified as the complete assertion. Persist the explicit
  // capability shape for them; stored legacy records still require a retest.
  const next = { ...current, verification: normalizeVerification(verification, true) };
  next.model_verifications = modelVerifications(next);
  assertValid(next);
  writePrimaryProvider(next);
  syncRelationalProviderIdentity(next);
  writeJsonAtomic(connectionPath(connectionId), next);
  return next;
}

export function disableProviderConnection(connectionId: string): ProviderConnectionRecord {
  const current = getProviderConnection(connectionId);
  if (!current) throw new Error("PROVIDER_CONNECTION_NOT_FOUND");
  const next = { ...current, status: "disabled" as const, updated_at: nowIso() };
  assertValid(next);
  writePrimaryProvider(next);
  syncRelationalProviderIdentity(next);
  writeJsonAtomic(connectionPath(connectionId), next);
  return next;
}

export function enableProviderConnection(connectionId: string): ProviderConnectionRecord {
  const current = getProviderConnection(connectionId);
  if (!current) throw new Error("PROVIDER_CONNECTION_NOT_FOUND");
  const next = { ...current, status: "active" as const, updated_at: nowIso() };
  assertValid(next);
  writePrimaryProvider(next);
  syncRelationalProviderIdentity(next);
  writeJsonAtomic(connectionPath(connectionId), next);
  return next;
}

export function deleteProviderConnectionRecord(connectionId: string): boolean {
  const current = getProviderConnection(connectionId);
  if (!current) throw new Error("PROVIDER_CONNECTION_NOT_FOUND");
  if (current.status !== "disabled") throw new Error("PROVIDER_CONNECTION_MUST_BE_DISABLED");
  const file = connectionPath(connectionId);
  deletePrimaryProvider(connectionId);
  getJsonStorageBackend().removeJson(file);
  return true;
}

export function snapshotProviderConnection(
  connectionId: string | null | undefined,
  modelOverride?: string | null,
  pin?: { binding: AgentBindingSnapshot; workspaceId: string },
): ProviderConnectionSnapshot | null {
  if (!connectionId) return null;
  const record = getProviderConnection(connectionId);
  if (pin?.binding.runtime_policy?.executor === "deepseek-harness" &&
      (!record || (record.workspace_id || "default") !== pin.workspaceId || record.status !== "active" ||
        providerModelVerification(record, pin.binding.model)?.status !== "verified" || !record.models.includes(pin.binding.model) ||
        record.protocol !== "openai-compatible" || connectionId !== pin.binding.provider_connection_id || modelOverride !== pin.binding.model ||
        providerModelConfigurationRevision(record, pin.binding.model) !== pin.binding.connection_revision)) {
    throw Object.assign(new Error("The pinned DeepSeek Harness model connection changed. Review its route before continuing."), { code: "agent_model_route_changed" });
  }
  if (!record || record.status !== "active") return null;
  return {
    connection_id: record.connection_id,
    agent_runtime: record.agent_runtime,
    provider: record.provider,
    protocol: record.protocol,
    base_url: record.base_url,
    model: modelOverride?.trim() || record.default_model,
    ...(pin?.binding.runtime_policy?.executor === "deepseek-harness" ? { max_output_tokens: resolveProviderModelLimits(record, pin.binding.model).max_output_tokens } : {}),
    credential_source: record.credential_source,
    credential_env: record.credential_env,
  };
}

export function providerConnectionStatus(record: ProviderConnectionRecord): {
  credential_configured: boolean;
  credential_status: "configured" | "missing" | "unavailable";
} {
  const credentialStatus = record.credential_source === "managed"
    ? managedProviderCredentialStatus(record.connection_id)
    : typeof process.env[record.credential_env] === "string" && !!process.env[record.credential_env]?.trim()
      ? "configured"
      : "missing";
  return {
    credential_configured: credentialStatus === "configured",
    credential_status: credentialStatus,
  };
}
