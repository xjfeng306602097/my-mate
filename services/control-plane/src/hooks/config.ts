import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../config.js";
import { getCapabilityRegistry } from "../capability-registry.js";
import { grantCapabilityScopes, hasCapabilityGrant, type CapabilityGrantSubject } from "../capability-grant-store.js";
import {
  HOOK_DEFAULT_TIMEOUT_MS, HOOK_EVENTS, HOOK_MAX_TIMEOUT_MS,
  type HookDefinition, type HookEventName, type HookSource,
} from "./types.js";

export const PROJECT_HOOKS_FILE = ".my-mate/hooks.json";
export const HOOKS_RUN_SCOPE = "hooks.run";
const MAX_HOOK_FILE_BYTES = 64 * 1024;
const MAX_HOOKS_PER_SOURCE = 64;

/** Tool-name matcher: `/regex/`, glob (`*`, `?`), or exact/regex-free name. */
export function hookMatches(matcher: string, toolName: string | undefined): boolean {
  const m = (matcher || "").trim();
  if (!m || m === "*") return true;
  if (!toolName) return false;
  try {
    if (m.length > 2 && m.startsWith("/") && m.endsWith("/")) return new RegExp(m.slice(1, -1), "u").test(toolName);
    if (/[*?]/u.test(m)) {
      const source = m.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*").replace(/\?/gu, ".");
      return new RegExp(`^(?:${source})$`, "u").test(toolName);
    }
  } catch { return false; }
  return m.split("|").map((part) => part.trim()).includes(toolName);
}

function parseTimeout(value: unknown): number {
  const ms = typeof value === "number" && Number.isFinite(value) ? value : HOOK_DEFAULT_TIMEOUT_MS;
  return Math.min(HOOK_MAX_TIMEOUT_MS, Math.max(100, Math.floor(ms)));
}

/** Validate one raw entry; returns null if malformed (never throws). */
export function normalizeHook(raw: unknown, event: HookEventName, source: HookSource, id: string): HookDefinition | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const type = r.type === "http" ? "http" : r.type === undefined || r.type === "command" ? "command" : null;
  if (!type) return null;
  const required = r.required === true;
  const onError = r.on_error === "deny" || r.on_error === "allow" ? r.on_error : (required && event === "PreToolUse" ? "deny" : "allow");
  const base = { id: typeof r.id === "string" && r.id ? r.id : id, event, source, matcher: typeof r.matcher === "string" ? r.matcher : "*",
    timeout_ms: parseTimeout(r.timeout_ms), required, on_error: onError } as const;
  if (type === "command") {
    const command = r.command;
    if (!Array.isArray(command) || command.length === 0 || command.length > 64 ||
      command.some((part) => typeof part !== "string" || part.length === 0 || part.length > 4_000)) return null;
    return { ...base, type, command: command as string[] };
  }
  if (typeof r.url !== "string" || r.url.length > 2_000) return null;
  return { ...base, type, url: r.url };
}

/** Parse `{ "hooks": { "PreToolUse": [ {matcher, type, command, ...} ] } }`. */
export function parseHooksDocument(text: string, source: HookSource, idPrefix: string): HookDefinition[] {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return []; }
  const table = (doc as { hooks?: unknown } | null)?.hooks;
  if (!table || typeof table !== "object") return [];
  const out: HookDefinition[] = [];
  for (const event of HOOK_EVENTS) {
    const list = (table as Record<string, unknown>)[event];
    if (!Array.isArray(list)) continue;
    list.forEach((raw, index) => {
      const hook = normalizeHook(raw, event, source, `${idPrefix}:${event}:${index}`);
      if (hook && out.length < MAX_HOOKS_PER_SOURCE) out.push(hook);
    });
  }
  return out;
}

function readBounded(file: string): string | null {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_HOOK_FILE_BYTES) return null;
    return fs.readFileSync(file, "utf8");
  } catch { return null; }
}

export function hooksFileDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function workspaceHooksSubject(workspaceId: string, digest: string): CapabilityGrantSubject {
  return { workspace_id: workspaceId, subject_kind: "plugin", subject_id: "workspace-hooks", version: "1", digest };
}

export interface WorkspaceHooksStatus {
  present: boolean;
  approved: boolean;
  digest: string | null;
  hooks: HookDefinition[];
}

export type TrustCheck = (subject: CapabilityGrantSubject) => boolean;
const defaultTrust: TrustCheck = (subject) => hasCapabilityGrant(subject, [HOOKS_RUN_SCOPE]);

/** Inspect the project hooks file so a UI/CLI can show its content hash and commands for approval. */
export function inspectWorkspaceHooks(workspaceId: string, workspaceRoot: string, trust: TrustCheck = defaultTrust): WorkspaceHooksStatus {
  const text = readBounded(path.join(workspaceRoot, PROJECT_HOOKS_FILE));
  if (text === null) return { present: false, approved: false, digest: null, hooks: [] };
  const digest = hooksFileDigest(text);
  return { present: true, digest, approved: trust(workspaceHooksSubject(workspaceId, digest)),
    hooks: parseHooksDocument(text, "project", "project") };
}

/** Records approval of exactly this content hash. A changed file requires a new approval. */
export function approveWorkspaceHooks(workspaceId: string, digest: string, approvedBy: string) {
  return grantCapabilityScopes(workspaceHooksSubject(workspaceId, digest), [HOOKS_RUN_SCOPE], approvedBy);
}

export function loadUserHooks(dataDir: string = process.env.MY_MATE_DATA_DIR?.trim() || DATA_DIR): HookDefinition[] {
  const text = readBounded(path.join(dataDir, "hooks.json"));
  return text === null ? [] : parseHooksDocument(text, "user", "user");
}

export function loadPluginHooks(workspaceId?: string): HookDefinition[] {
  const out: HookDefinition[] = [];
  for (const cap of getCapabilityRegistry().listCapabilities(workspaceId)) {
    if (cap.kind !== "hook" || !cap.enabled) continue;
    const event = cap.metadata.event as HookEventName;
    if (!HOOK_EVENTS.includes(event)) continue;
    const hook = normalizeHook({ ...cap.metadata, id: cap.capability_id }, event, "plugin", cap.capability_id);
    if (hook) out.push(hook);
  }
  return out;
}

export function loadHooks(input: { workspaceId?: string | null; workspaceRoot?: string | null; dataDir?: string; trust?: TrustCheck }): HookDefinition[] {
  const hooks = [...loadUserHooks(input.dataDir), ...loadPluginHooks(input.workspaceId || undefined)];
  if (input.workspaceId && input.workspaceRoot) {
    const status = inspectWorkspaceHooks(input.workspaceId, input.workspaceRoot, input.trust);
    if (status.approved) hooks.push(...status.hooks);
  }
  return hooks;
}
