import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../config.js";
import { renameWithRetry } from "../storage-backend.js";
import { isPlainObject } from "../utils.js";
import {
  IM_PLATFORMS,
  isImPlatform,
  isImSessionMode,
  type ImApprovalAction,
  type ImBridgeCallbacks,
  type ImChannelConfig,
  type ImChannelConfigPatch,
  type ImChannelSecretStore,
  type ImChannelStatus,
  type ImDeliverableSummary,
  type ImInboundMessage,
  type ImOutboundReply,
  type ImPairingCode,
  type ImPlatform,
  type ImUserBinding,
} from "./im-types.js";

const PAIRING_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const PAIRING_CODE_LENGTH = 6;
const DEFAULT_PAIRING_TTL_MS = 5 * 60_000;
const DEFAULT_DEDUP_MAX_ENTRIES = 1000;
const DEFAULT_DEDUP_TTL_MS = 10 * 60_000;

interface PersistedWorkspaceState {
  schema_version: 1;
  workspace_id: string;
  channels: Record<ImPlatform, ImChannelConfig>;
  bindings: ImUserBinding[];
  allowlist_sessions?: Record<string, string>;
}

interface PersistedWorkspaceSecrets {
  schema_version: 1;
  workspace_id: string;
  channels: Record<ImPlatform, ImChannelSecretStore>;
}

interface PersistedPairingStore {
  schema_version: 1;
  workspace_id: string;
  codes: ImPairingCode[];
}

export interface ImBridgeCoreOptions {
  dataDir?: string;
  callbacks?: ImBridgeCallbacks;
  dedupMaxEntries?: number;
  dedupTtlMs?: number;
  pairingCodeTtlMs?: number;
  now?: () => number;
}

function normalizeWorkspaceId(workspaceId?: string): string {
  const trimmed = typeof workspaceId === "string" ? workspaceId.trim() : "";
  return trimmed || "default";
}

function workspaceStorageKey(workspaceId: string): string {
  const normalized = normalizeWorkspaceId(workspaceId);
  if (/^[A-Za-z0-9._-]{1,80}$/u.test(normalized) && !normalized.includes("..")) {
    return normalized;
  }
  const slug = normalized.replace(/[^A-Za-z0-9_-]+/gu, "_").slice(0, 40) || "ws";
  const hash = crypto.createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 12);
  return `${slug}_${hash}`;
}

function writeJsonFileAtomic(filePath: string, payload: unknown, mode: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf-8", mode });
    renameWithRetry(tempPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw error;
  }
}

function readJsonFileIfExists(filePath: string): unknown {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf-8")) as unknown;
  } catch {
    return null;
  }
}

function normalizeAllowedUsers(users: unknown): string[] {
  if (!Array.isArray(users)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of users) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

function hasNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function timingSafeTextEqual(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.length !== rightBuf.length) return false;
  return crypto.timingSafeEqual(leftBuf, rightBuf);
}

function generatePairingCodeString(): string {
  const bytes = crypto.randomBytes(PAIRING_CODE_LENGTH);
  let code = "";
  for (let i = 0; i < PAIRING_CODE_LENGTH; i += 1) {
    code += PAIRING_CODE_ALPHABET[bytes[i] % PAIRING_CODE_ALPHABET.length];
  }
  return code;
}

function extractPairingCodeCandidate(text: string): string | null {
  const trimmed = text.trim();
  const commandMatch = /^\/pair\s+([A-Za-z0-9]{6})$/iu.exec(trimmed);
  if (commandMatch) return commandMatch[1].toUpperCase();
  const bareMatch = /^([A-Za-z0-9]{6})$/u.exec(trimmed);
  if (bareMatch) return bareMatch[1].toUpperCase();
  return null;
}

function formatDeliverablesBlock(summary: ImDeliverableSummary): string {
  const lines: string[] = [];
  if (summary.title) lines.push(`[${summary.status}] ${summary.title}`);
  if (summary.summary) lines.push(summary.summary);
  if (summary.deliverables && summary.deliverables.length > 0) {
    lines.push("Deliverables:");
    for (const item of summary.deliverables) {
      const parts = [item.name];
      if (item.kind) parts.push(`(${item.kind})`);
      if (item.path) parts.push(`- ${item.path}`);
      if (item.summary) parts.push(`: ${item.summary}`);
      lines.push(`- ${parts.join(" ")}`);
    }
  }
  return lines.join("\n");
}

function buildHelpText(): string {
  return [
    "Available My Mate IM commands:",
    "- /help — Show this help message",
    "- /new [title] — Start a fresh conversation session",
    "- /status — Show the active session status",
    "- /stop — Stop the active session task",
    "- /approvals — List pending approval requests",
    "- /allow <approvalId> — Approve a pending request",
    "- /deny <approvalId> [reason] — Reject a pending request",
  ].join("\n");
}

export class ImBridgeCore {
  private readonly dataDir: string;
  private readonly callbacks: ImBridgeCallbacks;
  private readonly dedupMaxEntries: number;
  private readonly dedupTtlMs: number;
  private readonly pairingCodeTtlMs: number;
  private readonly now: () => number;
  private readonly dedupCache = new Map<string, number>();

  constructor(options: ImBridgeCoreOptions = {}) {
    this.dataDir = path.resolve(options.dataDir || path.join(DATA_DIR, "im-bridge"));
    this.callbacks = options.callbacks || {};
    this.dedupMaxEntries = Math.max(1, options.dedupMaxEntries ?? DEFAULT_DEDUP_MAX_ENTRIES);
    this.dedupTtlMs = Math.max(1_000, options.dedupTtlMs ?? DEFAULT_DEDUP_TTL_MS);
    this.pairingCodeTtlMs = Math.max(5_000, options.pairingCodeTtlMs ?? DEFAULT_PAIRING_TTL_MS);
    this.now = options.now || (() => Date.now());
  }

  private nowIsoString(): string {
    return new Date(this.now()).toISOString();
  }

  private workspaceDir(workspaceId: string): string {
    return path.join(this.dataDir, workspaceStorageKey(workspaceId));
  }

  private stateFilePath(workspaceId: string): string {
    return path.join(this.workspaceDir(workspaceId), "state.json");
  }

  private secretsFilePath(workspaceId: string): string {
    return path.join(this.workspaceDir(workspaceId), "secrets.json");
  }

  private pairingFilePath(workspaceId: string): string {
    return path.join(this.workspaceDir(workspaceId), "pairing-codes.json");
  }

  private defaultChannelConfig(workspaceId: string, platform: ImPlatform): ImChannelConfig {
    return {
      platform,
      enabled: false,
      workspace_id: workspaceId,
      app_id: "",
      has_app_secret: false,
      ...(platform === "wecom" ? { corp_id: "", agent_id: "" } : {}),
      has_verification_token: false,
      has_encrypt_key: false,
      allowed_user_ids: [],
      default_session_mode: "reuse",
      updated_at: this.nowIsoString(),
    };
  }

  private loadSecrets(workspaceId: string): PersistedWorkspaceSecrets {
    const normalized = normalizeWorkspaceId(workspaceId);
    const raw = readJsonFileIfExists(this.secretsFilePath(normalized));
    const channels: Record<ImPlatform, ImChannelSecretStore> = {
      feishu: {},
      wecom: {},
    };
    if (isPlainObject(raw) && isPlainObject(raw.channels)) {
      for (const platform of IM_PLATFORMS) {
        const entry = raw.channels[platform];
        if (!isPlainObject(entry)) continue;
        const secretStore: ImChannelSecretStore = {};
        if (hasNonEmptyString(entry.app_secret)) secretStore.app_secret = entry.app_secret.trim();
        if (hasNonEmptyString(entry.verification_token)) {
          secretStore.verification_token = entry.verification_token.trim();
        }
        if (hasNonEmptyString(entry.encrypt_key)) secretStore.encrypt_key = entry.encrypt_key.trim();
        channels[platform] = secretStore;
      }
    }
    return {
      schema_version: 1,
      workspace_id: normalized,
      channels,
    };
  }

  private saveSecrets(secrets: PersistedWorkspaceSecrets): void {
    writeJsonFileAtomic(this.secretsFilePath(secrets.workspace_id), secrets, 0o600);
  }

  private projectPublicConfig(
    workspaceId: string,
    platform: ImPlatform,
    rawConfig: unknown,
    secrets: ImChannelSecretStore,
  ): ImChannelConfig {
    const fallback = this.defaultChannelConfig(workspaceId, platform);
    if (!isPlainObject(rawConfig)) {
      return {
        ...fallback,
        has_app_secret: hasNonEmptyString(secrets.app_secret),
        has_verification_token: hasNonEmptyString(secrets.verification_token),
        has_encrypt_key: hasNonEmptyString(secrets.encrypt_key),
      };
    }
    const corpId = typeof rawConfig.corp_id === "string" ? rawConfig.corp_id.trim() : undefined;
    const agentId = typeof rawConfig.agent_id === "string" ? rawConfig.agent_id.trim() : undefined;
    const projected: ImChannelConfig = {
      platform,
      enabled: rawConfig.enabled === true,
      workspace_id: workspaceId,
      app_id: typeof rawConfig.app_id === "string" ? rawConfig.app_id.trim() : "",
      has_app_secret: hasNonEmptyString(secrets.app_secret),
      has_verification_token: hasNonEmptyString(secrets.verification_token),
      has_encrypt_key: hasNonEmptyString(secrets.encrypt_key),
      allowed_user_ids: normalizeAllowedUsers(rawConfig.allowed_user_ids),
      default_session_mode: isImSessionMode(rawConfig.default_session_mode)
        ? rawConfig.default_session_mode
        : "reuse",
      updated_at: typeof rawConfig.updated_at === "string" && rawConfig.updated_at.trim()
        ? rawConfig.updated_at
        : fallback.updated_at,
    };
    if (platform === "wecom" || corpId !== undefined) projected.corp_id = corpId ?? "";
    if (platform === "wecom" || agentId !== undefined) projected.agent_id = agentId ?? "";
    return projected;
  }

  private loadState(workspaceId: string): PersistedWorkspaceState {
    const normalized = normalizeWorkspaceId(workspaceId);
    const secrets = this.loadSecrets(normalized);
    const raw = readJsonFileIfExists(this.stateFilePath(normalized));
    const channels: Record<ImPlatform, ImChannelConfig> = {
      feishu: this.projectPublicConfig(
        normalized,
        "feishu",
        isPlainObject(raw) && isPlainObject(raw.channels) ? raw.channels.feishu : null,
        secrets.channels.feishu,
      ),
      wecom: this.projectPublicConfig(
        normalized,
        "wecom",
        isPlainObject(raw) && isPlainObject(raw.channels) ? raw.channels.wecom : null,
        secrets.channels.wecom,
      ),
    };
    const bindings: ImUserBinding[] = [];
    if (isPlainObject(raw) && Array.isArray(raw.bindings)) {
      for (const item of raw.bindings) {
        if (!isPlainObject(item)) continue;
        if (!isImPlatform(item.platform) || !hasNonEmptyString(item.external_user_id)) continue;
        const binding: ImUserBinding = {
          binding_id: hasNonEmptyString(item.binding_id)
            ? item.binding_id.trim()
            : `imb_${crypto.randomBytes(6).toString("hex")}`,
          platform: item.platform,
          workspace_id: normalized,
          external_user_id: item.external_user_id.trim(),
          display_name: hasNonEmptyString(item.display_name)
            ? item.display_name.trim()
            : item.external_user_id.trim(),
          paired_at: hasNonEmptyString(item.paired_at) ? item.paired_at : this.nowIsoString(),
          last_seen_at: hasNonEmptyString(item.last_seen_at) ? item.last_seen_at : this.nowIsoString(),
        };
        if (hasNonEmptyString(item.chat_id)) binding.chat_id = item.chat_id.trim();
        if (hasNonEmptyString(item.active_session_id)) {
          binding.active_session_id = item.active_session_id.trim();
        }
        if (isPlainObject(item.chat_sessions)) {
          const chatSessions: Record<string, string> = {};
          for (const [chatKey, sessVal] of Object.entries(item.chat_sessions)) {
            if (hasNonEmptyString(chatKey) && hasNonEmptyString(sessVal)) {
              chatSessions[chatKey] = sessVal.trim();
            }
          }
          if (Object.keys(chatSessions).length > 0) binding.chat_sessions = chatSessions;
        }
        bindings.push(binding);
      }
    }
    const allowlistSessions: Record<string, string> = {};
    if (isPlainObject(raw) && isPlainObject(raw.allowlist_sessions)) {
      for (const [key, value] of Object.entries(raw.allowlist_sessions)) {
        if (hasNonEmptyString(key) && hasNonEmptyString(value)) {
          allowlistSessions[key] = value.trim();
        }
      }
    }
    return {
      schema_version: 1,
      workspace_id: normalized,
      channels,
      bindings,
      allowlist_sessions: allowlistSessions,
    };
  }

  private saveState(state: PersistedWorkspaceState): void {
    const secrets = this.loadSecrets(state.workspace_id);
    const sanitizedState: PersistedWorkspaceState = {
      schema_version: 1,
      workspace_id: state.workspace_id,
      channels: {
        feishu: this.projectPublicConfig(
          state.workspace_id,
          "feishu",
          state.channels.feishu,
          secrets.channels.feishu,
        ),
        wecom: this.projectPublicConfig(
          state.workspace_id,
          "wecom",
          state.channels.wecom,
          secrets.channels.wecom,
        ),
      },
      bindings: state.bindings,
      allowlist_sessions: state.allowlist_sessions || {},
    };
    writeJsonFileAtomic(this.stateFilePath(state.workspace_id), sanitizedState, 0o644);
  }

  private loadActivePairingCodes(workspaceId: string): ImPairingCode[] {
    const normalized = normalizeWorkspaceId(workspaceId);
    const raw = readJsonFileIfExists(this.pairingFilePath(normalized));
    const nowMs = this.now();
    const active: ImPairingCode[] = [];
    let hadExpired = false;
    if (isPlainObject(raw) && Array.isArray(raw.codes)) {
      for (const item of raw.codes) {
        if (!isPlainObject(item)) continue;
        if (
          !hasNonEmptyString(item.code) ||
          !isImPlatform(item.platform) ||
          !hasNonEmptyString(item.expires_at) ||
          !hasNonEmptyString(item.created_at)
        ) {
          continue;
        }
        const expiresMs = Date.parse(item.expires_at);
        if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
          hadExpired = true;
          continue;
        }
        active.push({
          code: item.code.trim().toUpperCase(),
          platform: item.platform,
          workspace_id: normalized,
          expires_at: item.expires_at,
          created_at: item.created_at,
        });
      }
    }
    if (hadExpired) {
      this.savePairingCodes(normalized, active);
    }
    return active;
  }

  private savePairingCodes(workspaceId: string, codes: ImPairingCode[]): void {
    const normalized = normalizeWorkspaceId(workspaceId);
    const payload: PersistedPairingStore = {
      schema_version: 1,
      workspace_id: normalized,
      codes,
    };
    writeJsonFileAtomic(this.pairingFilePath(normalized), payload, 0o600);
  }

  getPublicChannelConfig(workspaceId: string, platform: ImPlatform): ImChannelConfig {
    const state = this.loadState(workspaceId);
    return structuredClone(state.channels[platform]);
  }

  getPublicChannelStatus(workspaceId: string, platform: ImPlatform): ImChannelStatus {
    const state = this.loadState(workspaceId);
    const activeCodes = this.loadActivePairingCodes(state.workspace_id).filter(
      (entry) => entry.platform === platform,
    );
    return {
      config: structuredClone(state.channels[platform]),
      bindings: state.bindings
        .filter((binding) => binding.platform === platform)
        .map((binding) => structuredClone(binding)),
      active_pairing_codes: activeCodes.length,
    };
  }

  listPublicChannelStatuses(workspaceId: string): ImChannelStatus[] {
    return IM_PLATFORMS.map((platform) => this.getPublicChannelStatus(workspaceId, platform));
  }

  getChannelSecrets(workspaceId: string, platform: ImPlatform): ImChannelSecretStore {
    const secrets = this.loadSecrets(workspaceId);
    return { ...secrets.channels[platform] };
  }

  configureChannel(
    workspaceId: string,
    platform: ImPlatform,
    patch: ImChannelConfigPatch,
  ): ImChannelConfig {
    const normalized = normalizeWorkspaceId(workspaceId);
    const secrets = this.loadSecrets(normalized);
    const state = this.loadState(normalized);
    const currentConfig = state.channels[platform];
    const currentSecrets = secrets.channels[platform];

    let secretsChanged = false;
    const applySecretPatch = (
      field: keyof ImChannelSecretStore,
      value: string | null | undefined,
    ): void => {
      if (value === null) {
        if (currentSecrets[field] !== undefined) {
          delete currentSecrets[field];
          secretsChanged = true;
        }
        return;
      }
      if (typeof value === "string" && value.trim().length > 0) {
        currentSecrets[field] = value.trim();
        secretsChanged = true;
      }
    };

    applySecretPatch("app_secret", patch.app_secret);
    applySecretPatch("verification_token", patch.verification_token);
    applySecretPatch("encrypt_key", patch.encrypt_key);

    if (secretsChanged) {
      this.saveSecrets(secrets);
    }

    const updated: ImChannelConfig = {
      ...currentConfig,
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : currentConfig.enabled,
      app_id: typeof patch.app_id === "string" ? patch.app_id.trim() : currentConfig.app_id,
      allowed_user_ids: Array.isArray(patch.allowed_user_ids)
        ? normalizeAllowedUsers(patch.allowed_user_ids)
        : currentConfig.allowed_user_ids,
      default_session_mode: isImSessionMode(patch.default_session_mode)
        ? patch.default_session_mode
        : currentConfig.default_session_mode,
      has_app_secret: hasNonEmptyString(currentSecrets.app_secret),
      has_verification_token: hasNonEmptyString(currentSecrets.verification_token),
      has_encrypt_key: hasNonEmptyString(currentSecrets.encrypt_key),
      updated_at: this.nowIsoString(),
    };
    if (typeof patch.corp_id === "string") {
      updated.corp_id = patch.corp_id.trim();
    }
    if (typeof patch.agent_id === "string") {
      updated.agent_id = patch.agent_id.trim();
    }

    state.channels[platform] = updated;
    this.saveState(state);
    return structuredClone(updated);
  }

  issuePairingCode(workspaceId: string, platform: ImPlatform): ImPairingCode {
    const normalized = normalizeWorkspaceId(workspaceId);
    const active = this.loadActivePairingCodes(normalized);
    const existingCodes = new Set(active.map((entry) => entry.code));
    let code = generatePairingCodeString();
    while (existingCodes.has(code)) {
      code = generatePairingCodeString();
    }
    const createdMs = this.now();
    const record: ImPairingCode = {
      code,
      platform,
      workspace_id: normalized,
      created_at: new Date(createdMs).toISOString(),
      expires_at: new Date(createdMs + this.pairingCodeTtlMs).toISOString(),
    };
    active.push(record);
    this.savePairingCodes(normalized, active);
    return { ...record };
  }

  listBindings(workspaceId: string, platform?: ImPlatform): ImUserBinding[] {
    const state = this.loadState(workspaceId);
    return state.bindings
      .filter((binding) => !platform || binding.platform === platform)
      .map((binding) => structuredClone(binding));
  }

  revokeBinding(workspaceId: string, platform: ImPlatform, externalUserId: string): boolean {
    const normalized = normalizeWorkspaceId(workspaceId);
    const targetUser = externalUserId.trim();
    if (!targetUser) return false;
    const state = this.loadState(normalized);
    const before = state.bindings.length;
    state.bindings = state.bindings.filter(
      (binding) => !(binding.platform === platform && binding.external_user_id === targetUser),
    );
    if (state.bindings.length === before) return false;
    this.saveState(state);
    return true;
  }

  isAuthorized(workspaceId: string, platform: ImPlatform, externalUserId: string): boolean {
    const userId = externalUserId.trim();
    if (!userId) return false;
    const state = this.loadState(workspaceId);
    const config = state.channels[platform];
    if (config.allowed_user_ids.includes(userId)) return true;
    return state.bindings.some(
      (binding) => binding.platform === platform && binding.external_user_id === userId,
    );
  }

  private checkAndRecordDeduplication(dedupKey: string): boolean {
    if (!dedupKey) return false;
    const nowMs = this.now();
    const existingExpiry = this.dedupCache.get(dedupKey);
    if (existingExpiry !== undefined) {
      if (existingExpiry > nowMs) {
        // Touch LRU entry.
        this.dedupCache.delete(dedupKey);
        this.dedupCache.set(dedupKey, existingExpiry);
        return true;
      }
      this.dedupCache.delete(dedupKey);
    }

    // Lazily prune expired entries from oldest side.
    for (const [key, expiresAt] of this.dedupCache.entries()) {
      if (expiresAt <= nowMs) {
        this.dedupCache.delete(key);
      } else {
        break;
      }
    }

    while (this.dedupCache.size >= this.dedupMaxEntries) {
      const oldestKey = this.dedupCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.dedupCache.delete(oldestKey);
    }
    this.dedupCache.set(dedupKey, nowMs + this.dedupTtlMs);
    return false;
  }

  private consumePairingCode(
    workspaceId: string,
    platform: ImPlatform,
    candidateCode: string,
  ): boolean {
    const normalized = normalizeWorkspaceId(workspaceId);
    const active = this.loadActivePairingCodes(normalized);
    let matchedIndex = -1;
    for (let i = 0; i < active.length; i += 1) {
      const entry = active[i];
      if (entry.platform !== platform) continue;
      if (timingSafeTextEqual(entry.code, candidateCode)) {
        matchedIndex = i;
        break;
      }
    }
    if (matchedIndex < 0) return false;
    active.splice(matchedIndex, 1);
    this.savePairingCodes(normalized, active);
    return true;
  }

  private allowlistSessionKey(
    platform: ImPlatform,
    externalUserId: string,
    chatId?: string,
    perChat?: boolean,
  ): string {
    return perChat && chatId
      ? `${platform}:${externalUserId}:chat:${chatId}`
      : `${platform}:${externalUserId}`;
  }

  private getTrackedSessionId(
    state: PersistedWorkspaceState,
    platform: ImPlatform,
    externalUserId: string,
    chatId?: string,
  ): string | undefined {
    const mode = state.channels[platform].default_session_mode;
    const binding = state.bindings.find(
      (entry) => entry.platform === platform && entry.external_user_id === externalUserId,
    );
    if (binding) {
      if (mode === "per_chat" && chatId && binding.chat_sessions?.[chatId]) {
        return binding.chat_sessions[chatId];
      }
      return binding.active_session_id;
    }
    const key = this.allowlistSessionKey(platform, externalUserId, chatId, mode === "per_chat");
    return state.allowlist_sessions?.[key];
  }

  private setTrackedSessionId(
    state: PersistedWorkspaceState,
    platform: ImPlatform,
    externalUserId: string,
    sessionId: string,
    chatId?: string,
  ): void {
    const mode = state.channels[platform].default_session_mode;
    const binding = state.bindings.find(
      (entry) => entry.platform === platform && entry.external_user_id === externalUserId,
    );
    if (binding) {
      binding.active_session_id = sessionId;
      binding.last_seen_at = this.nowIsoString();
      if (chatId) {
        binding.chat_id = chatId;
        if (mode === "per_chat") {
          binding.chat_sessions = { ...(binding.chat_sessions || {}), [chatId]: sessionId };
        }
      }
      this.saveState(state);
      return;
    }
    const key = this.allowlistSessionKey(platform, externalUserId, chatId, mode === "per_chat");
    state.allowlist_sessions = { ...(state.allowlist_sessions || {}), [key]: sessionId };
    this.saveState(state);
  }

  private touchBindingLastSeen(
    state: PersistedWorkspaceState,
    platform: ImPlatform,
    externalUserId: string,
    displayName?: string,
    chatId?: string,
  ): void {
    const binding = state.bindings.find(
      (entry) => entry.platform === platform && entry.external_user_id === externalUserId,
    );
    if (!binding) return;
    binding.last_seen_at = this.nowIsoString();
    if (hasNonEmptyString(displayName)) binding.display_name = displayName.trim();
    if (hasNonEmptyString(chatId)) binding.chat_id = chatId.trim();
    this.saveState(state);
  }

  private async ensureSessionId(
    state: PersistedWorkspaceState,
    platform: ImPlatform,
    externalUserId: string,
    chatId?: string,
    title?: string,
    forceNew = false,
  ): Promise<{ session_id: string; title?: string; created: boolean }> {
    if (!forceNew) {
      const existing = this.getTrackedSessionId(state, platform, externalUserId, chatId);
      if (existing) {
        return { session_id: existing, created: false };
      }
    }
    const created = this.callbacks.onCreateSession
      ? await this.callbacks.onCreateSession({
        workspace_id: state.workspace_id,
        platform,
        external_user_id: externalUserId,
        chat_id: chatId,
        title,
      })
      : {
        session_id: `im_${platform}_${this.now()}_${crypto.randomBytes(3).toString("hex")}`,
        title: title || `${platform} conversation`,
      };
    this.setTrackedSessionId(state, platform, externalUserId, created.session_id, chatId);
    return { session_id: created.session_id, title: created.title, created: true };
  }

  private async handleSlashCommand(
    state: PersistedWorkspaceState,
    message: ImInboundMessage,
    trimmedText: string,
  ): Promise<ImOutboundReply> {
    const parts = trimmedText.split(/\s+/u);
    const command = parts[0].toLowerCase();
    const argText = trimmedText.slice(parts[0].length).trim();

    if (command === "/help") {
      return {
        ok: true,
        kind: "command",
        command: "/help",
        text: buildHelpText(),
      };
    }

    if (command === "/new") {
      const title = argText || undefined;
      const created = await this.ensureSessionId(
        state,
        message.platform,
        message.external_user_id,
        message.chat_id,
        title,
        true,
      );
      const label = created.title ? ` (${created.title})` : "";
      return {
        ok: true,
        kind: "command",
        command: "/new",
        session_id: created.session_id,
        text: `Started a new session: ${created.session_id}${label}`,
      };
    }

    if (command === "/status") {
      const sessionId = this.getTrackedSessionId(
        state,
        message.platform,
        message.external_user_id,
        message.chat_id,
      );
      if (!sessionId) {
        return {
          ok: true,
          kind: "command",
          command: "/status",
          text: "No active session yet. Send a message or run /new to start one.",
        };
      }
      if (!this.callbacks.onGetSessionStatus) {
        return {
          ok: true,
          kind: "command",
          command: "/status",
          session_id: sessionId,
          text: `Active session: ${sessionId} (status: active)`,
        };
      }
      const snapshot = await this.callbacks.onGetSessionStatus({
        workspace_id: state.workspace_id,
        session_id: sessionId,
        external_user_id: message.external_user_id,
      });
      if (!snapshot) {
        return {
          ok: true,
          kind: "command",
          command: "/status",
          session_id: sessionId,
          text: `Session ${sessionId} was not found. Run /new to start a fresh session.`,
        };
      }
      const lines = [
        `Session: ${snapshot.session_id}${snapshot.title ? ` (${snapshot.title})` : ""}`,
        `Status: ${snapshot.status}`,
      ];
      if (typeof snapshot.pending_approvals === "number") {
        lines.push(`Pending approvals: ${snapshot.pending_approvals}`);
      }
      if (snapshot.summary) lines.push(`Summary: ${snapshot.summary}`);
      return {
        ok: true,
        kind: "command",
        command: "/status",
        session_id: snapshot.session_id,
        text: lines.join("\n"),
      };
    }

    if (command === "/stop") {
      const sessionId = this.getTrackedSessionId(
        state,
        message.platform,
        message.external_user_id,
        message.chat_id,
      );
      if (!sessionId) {
        return {
          ok: true,
          kind: "command",
          command: "/stop",
          text: "There is no active session to stop.",
        };
      }
      if (!this.callbacks.onStopSession) {
        return {
          ok: true,
          kind: "command",
          command: "/stop",
          session_id: sessionId,
          text: `Stop requested for session ${sessionId}.`,
        };
      }
      const result = await this.callbacks.onStopSession({
        workspace_id: state.workspace_id,
        session_id: sessionId,
        external_user_id: message.external_user_id,
      });
      return {
        ok: result.ok,
        kind: "command",
        command: "/stop",
        session_id: sessionId,
        text: result.message || (result.ok
          ? `Stopped session ${sessionId}.`
          : `Could not stop session ${sessionId}.`),
      };
    }

    if (command === "/approvals") {
      const sessionId = this.getTrackedSessionId(
        state,
        message.platform,
        message.external_user_id,
        message.chat_id,
      );
      const approvals = this.callbacks.onListApprovals
        ? await this.callbacks.onListApprovals({
          workspace_id: state.workspace_id,
          session_id: sessionId,
          external_user_id: message.external_user_id,
        })
        : [];
      if (approvals.length === 0) {
        return {
          ok: true,
          kind: "command",
          command: "/approvals",
          session_id: sessionId,
          text: "No pending approvals.",
        };
      }
      const lines = ["Pending approvals:"];
      for (const approval of approvals) {
        const meta = [approval.tool_name, approval.risk_level].filter(Boolean).join(" · ");
        lines.push(`- ${approval.approval_id}: ${approval.title}${meta ? ` (${meta})` : ""}`);
        if (approval.summary) lines.push(`  ${approval.summary}`);
      }
      lines.push("Reply with /allow <approvalId> or /deny <approvalId>.");
      return {
        ok: true,
        kind: "command",
        command: "/approvals",
        session_id: sessionId,
        text: lines.join("\n"),
      };
    }

    if (command === "/allow" || command === "/deny") {
      const decision = command === "/allow" ? "approve" : "reject";
      const approvalId = parts[1]?.trim() || "";
      if (!approvalId) {
        return {
          ok: false,
          kind: "command",
          command,
          text: `Usage: ${command} <approvalId>`,
        };
      }
      const reason = parts.slice(2).join(" ").trim() || undefined;
      if (!this.callbacks.onResolveApproval) {
        return {
          ok: false,
          kind: "command",
          command,
          text: "Approval resolution is not configured on this bridge.",
        };
      }
      const result = await this.callbacks.onResolveApproval({
        workspace_id: state.workspace_id,
        approval_id: approvalId,
        decision,
        external_user_id: message.external_user_id,
        platform: message.platform,
        reason,
      });
      return {
        ok: result.ok,
        kind: "approval_resolved",
        command,
        text: result.message || (result.ok
          ? `Approval ${approvalId} ${decision === "approve" ? "approved" : "rejected"}.`
          : `Failed to resolve approval ${approvalId}.`),
      };
    }

    return {
      ok: false,
      kind: "command",
      command,
      text: `Unknown command "${command}". Send /help to see available commands.`,
    };
  }

  async handleInboundMessage(message: ImInboundMessage): Promise<ImOutboundReply> {
    const workspaceId = normalizeWorkspaceId(message.workspace_id);
    const messageId = typeof message.message_id === "string" ? message.message_id.trim() : "";
    if (messageId && this.checkAndRecordDeduplication(`${message.platform}:${messageId}`)) {
      return {
        ok: true,
        kind: "duplicate",
        deduplicated: true,
        text: "",
      };
    }

    const externalUserId = typeof message.external_user_id === "string"
      ? message.external_user_id.trim()
      : "";
    if (!externalUserId) {
      return {
        ok: false,
        kind: "unauthorized",
        text: "Access denied. This account is not authorized.",
      };
    }

    const state = this.loadState(workspaceId);
    const trimmedText = typeof message.text === "string" ? message.text.trim() : "";

    const authorized = this.isAuthorized(workspaceId, message.platform, externalUserId);
    if (!authorized) {
      const candidateCode = extractPairingCodeCandidate(trimmedText);
      if (candidateCode && this.consumePairingCode(workspaceId, message.platform, candidateCode)) {
        const timestamp = this.nowIsoString();
        const binding: ImUserBinding = {
          binding_id: `imb_${crypto.randomBytes(6).toString("hex")}`,
          platform: message.platform,
          workspace_id: workspaceId,
          external_user_id: externalUserId,
          display_name: hasNonEmptyString(message.display_name)
            ? message.display_name.trim()
            : externalUserId,
          ...(hasNonEmptyString(message.chat_id) ? { chat_id: message.chat_id.trim() } : {}),
          paired_at: timestamp,
          last_seen_at: timestamp,
        };
        state.bindings.push(binding);
        this.saveState(state);
        return {
          ok: true,
          kind: "paired",
          text: "Pairing successful. Your account is now connected. Send /help to see available commands.",
        };
      }
      return {
        ok: false,
        kind: "unauthorized",
        text: "Access denied. This account is not authorized. Ask an administrator for a one-time pairing code and reply with /pair <CODE>.",
      };
    }

    this.touchBindingLastSeen(
      state,
      message.platform,
      externalUserId,
      message.display_name,
      message.chat_id,
    );

    if (trimmedText.startsWith("/")) {
      return this.handleSlashCommand(state, { ...message, external_user_id: externalUserId }, trimmedText);
    }

    const session = await this.ensureSessionId(
      state,
      message.platform,
      externalUserId,
      message.chat_id,
      undefined,
      false,
    );

    if (!this.callbacks.onDispatchMessage) {
      return {
        ok: true,
        kind: "reply",
        session_id: session.session_id,
        text: `Received message for session ${session.session_id}.`,
      };
    }

    const dispatched = await this.callbacks.onDispatchMessage({
      workspace_id: workspaceId,
      platform: message.platform,
      session_id: session.session_id,
      external_user_id: externalUserId,
      chat_id: message.chat_id,
      text: trimmedText,
      message_id: messageId,
    });

    const finalSessionId = dispatched.session_id || session.session_id;
    if (finalSessionId !== session.session_id) {
      this.setTrackedSessionId(state, message.platform, externalUserId, finalSessionId, message.chat_id);
    }

    let replyText = dispatched.reply_text || "";
    if (dispatched.deliverable_summary) {
      const deliverableText = formatDeliverablesBlock(dispatched.deliverable_summary);
      if (deliverableText && !replyText.includes(dispatched.deliverable_summary.title)) {
        replyText = replyText ? `${replyText}\n\n${deliverableText}` : deliverableText;
      }
    }

    return {
      ok: true,
      kind: "reply",
      session_id: finalSessionId,
      text: replyText,
      ...(dispatched.approval_card ? { approval_card: dispatched.approval_card } : {}),
      ...(dispatched.deliverable_summary ? { deliverable_summary: dispatched.deliverable_summary } : {}),
    };
  }

  async handleApprovalAction(action: ImApprovalAction): Promise<ImOutboundReply> {
    const workspaceId = normalizeWorkspaceId(action.workspace_id);
    const dedupSeed = action.action_id?.trim()
      || (action.message_id ? `${action.message_id}:${action.approval_id}:${action.decision}` : "");
    if (dedupSeed && this.checkAndRecordDeduplication(`${action.platform}:action:${dedupSeed}`)) {
      return {
        ok: true,
        kind: "duplicate",
        deduplicated: true,
        text: "",
      };
    }

    const externalUserId = typeof action.external_user_id === "string"
      ? action.external_user_id.trim()
      : "";
    if (!externalUserId || !this.isAuthorized(workspaceId, action.platform, externalUserId)) {
      return {
        ok: false,
        kind: "unauthorized",
        text: "Access denied. This account is not authorized to resolve approvals.",
      };
    }

    if (!this.callbacks.onResolveApproval) {
      return {
        ok: false,
        kind: "error",
        text: "Approval resolution is not configured on this bridge.",
      };
    }

    const result = await this.callbacks.onResolveApproval({
      workspace_id: workspaceId,
      approval_id: action.approval_id,
      decision: action.decision,
      external_user_id: externalUserId,
      platform: action.platform,
      reason: action.reason,
    });

    return {
      ok: result.ok,
      kind: "approval_resolved",
      text: result.message || (result.ok
        ? `Approval ${action.approval_id} ${action.decision === "approve" ? "approved" : "rejected"}.`
        : `Failed to resolve approval ${action.approval_id}.`),
    };
  }
}
