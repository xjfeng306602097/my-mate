import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { WEB_SOURCES_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import { ensureDir, nowIso } from "./utils.js";
import { getSession } from "./session-store.js";
import { appendConversationEvent } from "./conversation-event-store.js";
import { unavailableWebPage } from "./web-page-status.js";
import type { ConversationActionRecord, SessionRecord } from "./types.js";

export type WebSourceKind = "search_result" | "native_search" | "page" | "document" | "browser_snapshot";
export type WebSourceUsability = "usable" | "login_or_challenge" | "empty" | "snippet_only";

export interface WebSourceRecord {
  schema_version: 1;
  source_id: string;
  label: string;
  workspace_id: string;
  root_session_id: string;
  session_id: string;
  node_id?: string | null;
  action_id: string;
  result_locator: { action_id: string; digest: string } | null;
  kind: WebSourceKind;
  url: string;
  canonical_url: string;
  title: string;
  snippet: string;
  provider: string | null;
  query: string | null;
  rank: number | null;
  retrieved_at: string;
  http_status: number | null;
  content_type: string | null;
  evidence_kind: string | null;
  truncated: boolean;
  content_digest: string;
  content_bytes: number;
  usability: WebSourceUsability;
  created_at: string;
}

function sessionPath(sessionId: string): string { return path.join(WEB_SOURCES_DIR, encodeURIComponent(sessionId)); }
function sourcePath(rootSessionId: string, sourceId: string): string { return path.join(sessionPath(rootSessionId), `${encodeURIComponent(sourceId)}.json`); }
function indexPath(rootSessionId: string): string { return path.join(sessionPath(rootSessionId), "_index.json"); }
function digestOf(value: string): string { return createHash("sha256").update(value, "utf8").digest("hex"); }
function canonicalUrl(value: unknown): string {
  try {
    const url = new URL(String(value || ""));
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) if (/^(?:utm_|fbclid$|gclid$)/iu.test(key)) url.searchParams.delete(key);
    url.hostname = url.hostname.toLowerCase();
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/u, "");
    return url.toString();
  } catch { return String(value || "").trim(); }
}
function text(value: unknown, max: number): string { return String(value || "").replace(/[\u0000-\u001f]/gu, " ").trim().slice(0, max); }
function rootSessionId(session: SessionRecord): string {
  let current = session;
  const seen = new Set<string>();
  while (typeof current.metadata?.parent_session_id === "string" && !seen.has(current.session_id)) {
    seen.add(current.session_id);
    const parent = getSession(String(current.metadata.parent_session_id));
    if (!parent) break;
    current = parent;
  }
  return current.session_id;
}
function loadIndex(root: string): { next: number; ids: string[] } {
  const storage = getJsonStorageBackend();
  const file = indexPath(root);
  if (!storage.exists(file)) return { next: 1, ids: [] };
  try {
    const value = storage.readJson<Partial<{ next: number; ids: string[] }>>(file);
    return { next: Number.isInteger(value.next) && Number(value.next) > 0 ? Number(value.next) : 1, ids: Array.isArray(value.ids) ? value.ids.filter((id): id is string => typeof id === "string") : [] };
  } catch { return { next: 1, ids: [] }; }
}
function saveIndex(root: string, index: { next: number; ids: string[] }): void {
  const storage = getJsonStorageBackend(); ensureDir(sessionPath(root)); storage.writeJson(indexPath(root), index);
}
export function listWebSources(rootSessionId: string, filter?: { nodeId?: string; usability?: WebSourceUsability }): WebSourceRecord[] {
  const storage = getJsonStorageBackend();
  const index = loadIndex(rootSessionId);
  return index.ids.flatMap((id) => {
    try { const source = storage.readJson<WebSourceRecord>(sourcePath(rootSessionId, id));
      if (filter?.nodeId && source.node_id !== filter.nodeId) return [];
      if (filter?.usability && source.usability !== filter.usability) return [];
      return [source];
    } catch { return []; }
  });
}

export function dependencyWebSources(rootSessionId: string | undefined, evidenceRefs: unknown) {
  if (!rootSessionId || !Array.isArray(evidenceRefs)) return [];
  const prefix = "web-source:";
  const ids = evidenceRefs.filter((ref): ref is string => typeof ref === "string" && ref.startsWith(prefix)).map(ref => ref.slice(prefix.length));
  if (!ids.length) return [];
  const sources = new Map(listWebSources(rootSessionId).map(source => [source.source_id, source]));
  return ids.flatMap(id => {
    const source = sources.get(id);
    if (!source) return [];
    const { label, source_id, kind, url, title, retrieved_at, usability } = source;
    return [{ label, source_id, kind, url, title, retrieved_at, usability }];
  }).slice(0, 30);
}

export function getWebSource(rootSessionId: string, sourceId: string): WebSourceRecord | null {
  const storage = getJsonStorageBackend(); const file = sourcePath(rootSessionId, sourceId);
  return storage.exists(file) ? storage.readJson<WebSourceRecord>(file) : null;
}
export function findWebSource(sourceId: string): WebSourceRecord | null {
  const storage = getJsonStorageBackend();
  for (const directory of storage.listDirs(WEB_SOURCES_DIR)) {
    const candidate = path.join(WEB_SOURCES_DIR, directory, `${encodeURIComponent(sourceId)}.json`);
    if (storage.exists(candidate)) {
      try { return storage.readJson<WebSourceRecord>(candidate); } catch { return null; }
    }
  }
  return null;
}
function sourcePayload(action: ConversationActionRecord, session: SessionRecord): Array<Omit<WebSourceRecord, "schema_version" | "source_id" | "label" | "root_session_id" | "created_at">> {
  const result = action.result || {};
  const root = rootSessionId(session);
  const nodeId = typeof session.metadata?.node_id === "string" ? session.metadata.node_id : typeof session.metadata?.agent_dag_node_id === "string" ? session.metadata.agent_dag_node_id : null;
  const base = { workspace_id: session.workspace_id || "default", session_id: session.session_id, node_id: nodeId, action_id: action.action_id, result_locator: null, retrieved_at: nowIso(), http_status: Number.isFinite(Number(result.status)) ? Number(result.status) : null, content_type: typeof result.content_type === "string" ? result.content_type : null, evidence_kind: typeof result.evidence_kind === "string" ? result.evidence_kind : null, truncated: result.truncated === true };
  if (action.tool_name === "web_search" && result.search_status === "results" && Array.isArray(result.results)) return result.results.flatMap((item, index) => {
    if (!item || typeof item !== "object") return [];
    const value = item as Record<string, unknown>; const url = String(value.url || "").trim(); if (!url) return [];
    const title = text(value.title, 500); const snippet = text(value.description ?? value.snippet, 1_000); const body = `${title}\n${snippet}`;
    return [{ ...base, kind: result.native_search === true ? "native_search" as const : "search_result" as const, url, canonical_url: canonicalUrl(url), title, snippet, provider: typeof result.provider === "string" ? result.provider : null, query: typeof result.query === "string" ? result.query : null, rank: Number.isFinite(Number(value.position ?? index + 1)) ? Number(value.position ?? index + 1) : index + 1, content_digest: digestOf(body), content_bytes: Buffer.byteLength(body) , usability: "snippet_only" as const }];
  });
  if ((action.tool_name === "web_fetch" || action.tool_name === "browser_snapshot") && result.ok !== false) {
    const url = String(result.url || action.arguments.url || "").trim(); if (!url) return [];
    const title = text(result.title, 500); const content = text(result.content ?? result.text, 100_000); const snippet = content.slice(0, 1_000);
    const unavailable = unavailableWebPage(title, content);
    const challenge = unavailable === "challenge" || /(?:captcha|verify (?:you are )?human|access denied|登录|验证码|安全检查|checking your browser)/iu.test(`${title}\n${content}`);
    const usability: WebSourceUsability = challenge ? "login_or_challenge" : unavailable === "not_found" ? "empty" : content.length >= 120 ? "usable" : "empty";
    const kind: WebSourceKind = action.tool_name === "browser_snapshot" ? "browser_snapshot" : /pdf|spreadsheet|excel|csv/iu.test(String(result.content_type || result.format || "")) ? "document" : "page";
    return [{ ...base, kind, url, canonical_url: canonicalUrl(url), title, snippet, provider: null, query: null, rank: null, content_digest: digestOf(content || `${title}\n${snippet}`), content_bytes: Buffer.byteLength(content), usability }];
  }
  return [];
}
export function registerWebSources(input: { session: SessionRecord; action: ConversationActionRecord }): { sources: WebSourceRecord[]; reused: boolean } {
  const candidates = sourcePayload(input.action, input.session); if (!candidates.length) return { sources: [], reused: false };
  const root = rootSessionId(input.session); const storage = getJsonStorageBackend(); const index = loadIndex(root); const existing = listWebSources(root);
  const output: WebSourceRecord[] = []; let reused = false;
  for (const candidate of candidates) {
    const found = existing.find((source) => source.canonical_url === candidate.canonical_url && source.content_digest === candidate.content_digest);
    if (found) { output.push(found); reused = true; continue; }
    const source: WebSourceRecord = { ...candidate, schema_version: 1, source_id: `wsrc_${randomUUID().replaceAll("-", "")}`, label: `S${index.next++}`, root_session_id: root, created_at: nowIso() };
    storage.writeJson(sourcePath(root, source.source_id), source); index.ids.push(source.source_id); output.push(source);
    appendConversationEvent({ workspaceId: source.workspace_id, sessionId: source.session_id, type: "web.source_registered", payload: { source_id: source.source_id, label: source.label, kind: source.kind, url: source.url, usability: source.usability }, idempotencyKey: `web.source_registered:${source.source_id}` });
  }
  saveIndex(root, index);
  return { sources: output, reused };
}
export function annotateWebResult(result: Record<string, unknown>, sources: WebSourceRecord[]): Record<string, unknown> {
  if (!sources.length) return result;
  if (Array.isArray(result.results)) {
    const byUrl = new Map(sources.map((source) => [source.canonical_url, source]));
    return { ...result, results: result.results.map((item) => {
      if (!item || typeof item !== "object") return item;
      const value = item as Record<string, unknown>; const source = byUrl.get(canonicalUrl(value.url));
      return source ? { ...value, source_label: source.label, source_id: source.source_id } : value;
    }) };
  }
  const source = sources[0]!;
  return { ...result, source_label: source.label, source_id: source.source_id };
}
export function rootSessionFor(session: SessionRecord): string { return rootSessionId(session); }

function cleanCitationUrl(value: string): string {
  return value
    .replaceAll('\\"', '"')
    .replaceAll('\\\\', '\\')
    .replace(/^[\s"'`]+/u, "")
    .replace(/[\s"'`,.;:!?}\]>]+$/u, "");
}

function citationUrlTokens(textValue: string): Array<{ value: string; start: number; end: number }> {
  return [...textValue.matchAll(/https?:\/\/[^\s<>"'`\\]+/giu)].flatMap((match) => {
    const raw = match[0] || "";
    const value = cleanCitationUrl(raw);
    if (!value) return [];
    const offset = match.index ?? 0;
    const start = offset + raw.indexOf(value);
    return [{ value, start, end: start + value.length }];
  });
}

function structuredCitationRefs(textValue: string): Array<{ label: string; start: number; end: number }> {
  const refs: Array<{ label: string; start: number; end: number }> = [];
  const pattern = /(?:["'`]?)(?:source_ref|source_label)(?:["'`]?)\s*[:=]\s*["'`]?\s*(S\d+)\b/giu;
  for (const match of textValue.matchAll(pattern)) {
    const label = String(match[1]).toUpperCase();
    const offset = match.index ?? 0;
    const valueStart = offset + match[0].lastIndexOf(match[1]!);
    refs.push({ label, start: valueStart, end: valueStart + match[1]!.length });
  }
  return refs;
}

export function resolveWebCitations(session: SessionRecord, content: Record<string, unknown>): Record<string, unknown> {
  if (typeof content.text !== "string") return content;
  const textValue = content.text;
  const sources = listWebSources(rootSessionId(session));
  const byLabel = new Map(sources.map((source) => [source.label.toUpperCase(), source]));
  const byCanonicalUrl = new Map(sources.map((source) => [source.canonical_url, source]));
  const citations: Array<Record<string, unknown>> = [];
  const citationKeys = new Set<string>();
  const unknown: string[] = [];
  const addCitation = (source: WebSourceRecord, start: number, end: number, kind: "label" | "url" | "structured_ref"): void => {
    const key = `${source.source_id}:${start}:${end}`;
    if (citationKeys.has(key)) return;
    citationKeys.add(key);
    citations.push({ label: source.label, source_id: source.source_id, url: source.url, title: source.title, start, end, kind });
  };
  const pattern = /(?:\[|［)(S\d+)(?:\]|］)/giu;
  for (const match of textValue.matchAll(pattern)) {
    const label = String(match[1]).toUpperCase();
    const source = byLabel.get(label);
    const start = match.index ?? 0;
    if (!source) { unknown.push(label); continue; }
    addCitation(source, start, start + match[0].length, "label");
  }
  for (const ref of structuredCitationRefs(textValue)) {
    const source = byLabel.get(ref.label);
    if (source) addCitation(source, ref.start, ref.end, "structured_ref");
  }
  const urlTokens = citationUrlTokens(textValue);
  for (const token of urlTokens) {
    const source = byCanonicalUrl.get(canonicalUrl(token.value));
    if (source) addCitation(source, token.start, token.end, "url");
  }
  const registeredUrls = new Set(sources.map((source) => source.canonical_url));
  const unregisteredUrls = urlTokens.map((token) => token.value).filter((url) => !registeredUrls.has(canonicalUrl(url)));
  if (!sources.length && !citations.length && !unknown.length && !unregisteredUrls.length) return content;
  return { ...content, citations, citation_check: { cited: citations.length, unknown_labels: [...new Set(unknown)], unregistered_urls: [...new Set(unregisteredUrls)], usable_sources_available: sources.filter((source) => source.usability === "usable").length } };
}

export function registerWebSourcesFailOpen(input: { session: SessionRecord; action: ConversationActionRecord }): { result: Record<string, unknown>; sources: WebSourceRecord[] } {
  try {
    const registered = registerWebSources(input);
    return { result: annotateWebResult(input.action.result || {}, registered.sources), sources: registered.sources };
  } catch {
    try {
      appendConversationEvent({ workspaceId: input.session.workspace_id || "default", sessionId: input.session.session_id, type: "web.source_registration_failed", payload: { action_id: input.action.action_id, tool_name: input.action.tool_name } });
    } catch { /* Source observability is best-effort by contract. */ }
    return { result: input.action.result || {}, sources: [] };
  }
}
