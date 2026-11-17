import { createHash } from "node:crypto";
import { TURN_DIRECTIVE_HEADER, TURN_MEMORY_HEADER } from "./context-turn-header.js";

/**
 * Append-only turn-context log. Each block that was actually sent is recorded
 * with the real user message it preceded, so later requests re-insert it at the
 * same position and the provider prefix cache keeps every earlier byte.
 */
export interface TurnContextLogEntry { version: 2; anchor: string; digest: string; content: string }

export const TURN_CONTEXT_LOG_KEY = "turn_context_log";
/** Dropping only happens once the earlier history it anchors is long gone (compaction). */
export const TURN_CONTEXT_LOG_MAX_ENTRIES = 64;
export const TURN_CONTEXT_LOG_MAX_BYTES = 256 * 1024;

type Msg = { role: string; origin?: string; turnContext?: boolean; content?: unknown };

export const isDirective = (m: Msg) => m.turnContext === true && typeof m.content === "string" && m.content.startsWith(TURN_DIRECTIVE_HEADER);
export const isEphemeralContext = (m: Msg) => isDirective(m) || (m.turnContext === true && typeof m.content === "string" && m.content.startsWith(TURN_MEMORY_HEADER));
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
export const isRealUser = (m: Msg) => m.role === "user" && (!m.origin || m.origin === "user") && !m.turnContext;

/** Anchor per real user message index: content digest plus ordinal among equal digests. */
function anchorsOf(history: Msg[]): Map<number, string> {
  const seen = new Map<string, number>();
  const anchors = new Map<number, string>();
  history.forEach((message, index) => {
    if (!isRealUser(message)) return;
    const digest = sha(typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""));
    const ordinal = seen.get(digest) ?? 0;
    seen.set(digest, ordinal + 1);
    anchors.set(index, `${digest}:${ordinal}`);
  });
  return anchors;
}

export function readTurnContextLog(metadata: Record<string, unknown> | undefined): TurnContextLogEntry[] {
  const raw = metadata?.[TURN_CONTEXT_LOG_KEY];
  if (!Array.isArray(raw)) return [];
  // Earlier logs mixed private memory with world state and cannot be safely replayed.
  return raw.filter((e): e is TurnContextLogEntry => !!e && e.version === 2 && typeof e.anchor === "string" && typeof e.content === "string")
    .map((e) => ({ version: 2, anchor: e.anchor, digest: typeof e.digest === "string" ? e.digest : sha(e.content), content: e.content }));
}

/** Re-insert logged blocks at their anchors; add the current block unless it equals the latest sent one. */
export function applyTurnContextLog<T extends Msg>(
  history: T[],
  log: TurnContextLogEntry[],
  current: string | null,
  make: (content: string) => T,
): T[] {
  const anchors = anchorsOf(history);
  const latest = [...anchors.keys()].pop();
  const byAnchor = new Map<string, TurnContextLogEntry>();
  for (const entry of log) byAnchor.set(entry.anchor, entry);
  let lastSent: string | null = null;
  const out: T[] = [];
  history.forEach((message, index) => {
    const anchor = anchors.get(index);
    const entry = anchor ? byAnchor.get(anchor) : undefined;
    const isLatest = index === latest;
    // A retried turn (same latest anchor, new content) is superseded by the current block.
    if (entry && !(isLatest && current !== null && entry.content !== current)) {
      out.push(make(entry.content));
      lastSent = entry.content;
    }
    if (isLatest && current !== null && lastSent !== current) out.push(make(current));
    out.push(message);
  });
  if (latest === undefined && current !== null) out.push(make(current));
  return out;
}

/** Rebuild the log from the history that was actually sent; prunes dropped anchors, then caps size. */
export function nextTurnContextLog(history: Msg[]): TurnContextLogEntry[] {
  const anchors = anchorsOf(history);
  const next: TurnContextLogEntry[] = [];
  history.forEach((message, index) => {
    if (!message.turnContext || typeof message.content !== "string" || isEphemeralContext(message)) return;
    const target = history.findIndex((m, i) => i > index && isRealUser(m));
    const anchor = target >= 0 ? anchors.get(target) : undefined;
    if (anchor) next.push({ version: 2, anchor, digest: sha(message.content), content: message.content });
  });
  let bytes = next.reduce((total, e) => total + e.content.length + 100, 0);
  while (next.length > 1 && (next.length > TURN_CONTEXT_LOG_MAX_ENTRIES || bytes > TURN_CONTEXT_LOG_MAX_BYTES)) {
    bytes -= next.shift()!.content.length + 100;
  }
  return next;
}

const pinnedBlocks = new WeakMap<object, Array<{ block: Msg; before: Msg | null }>>();

/** Remove every turn-context block; the returned pin merges their text so token estimates stay honest. */
export function pinBlocks<T extends Msg>(history: T[]): { history: T[]; pinned: T | null } {
  const blocks = history.filter((m) => m.turnContext === true);
  if (!blocks.length) return { history, pinned: null };
  const records = blocks.map((block) => ({ block, before: isDirective(block) ? null : history.slice(history.indexOf(block) + 1).find((m) => isRealUser(m)) ?? null }));
  const pinned = blocks.length === 1 ? blocks[0]! : ({ ...blocks[blocks.length - 1]!, content: blocks.map((b) => String(b.content)).join("\n\n") } as T);
  pinnedBlocks.set(pinned, records);
  return { history: history.filter((m) => m.turnContext !== true), pinned };
}

export function restoreBlocks<T extends Msg>(history: T[], pinned: T | null): T[] {
  if (!pinned) return history;
  const records = pinnedBlocks.get(pinned) ?? [{ block: pinned, before: null }];
  if (records.every(({ block }) => history.includes(block as T))) return history;
  const out = [...history];
  const latest = () => { for (let i = out.length - 1; i >= 0; i -= 1) if (isRealUser(out[i]!)) return i; return -1; };
  const lastState = records.map(({ block }) => !isEphemeralContext(block)).lastIndexOf(true);
  records.forEach(({ block, before }, position) => {
    if (out.includes(block as T)) return;
    if (isDirective(block)) { const user = latest(); if (user < 0) out.push(block as T); else out.splice(user + 1, 0, block as T); return; }
    if (isEphemeralContext(block)) { const user = latest(); if (user < 0) out.push(block as T); else out.splice(user, 0, block as T); return; }
    let at = before ? out.indexOf(before as T) : -1;
    if (at < 0 && position === lastState) at = latest();
    if (at < 0 && position < lastState) return; // anchor summarized away
    if (at < 0) out.push(block as T); else out.splice(at, 0, block as T);
  });
  return out;
}
