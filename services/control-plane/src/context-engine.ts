import fs from "node:fs";
import { withLifecycleSpan } from "./lifecycle-tracing.js";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { boundContextHistory } from "./context-budget.js";
import { CONTEXT_COMPACTION_LEASES_DIR } from "./config.js";
import type { SessionMessageRecord, SessionRecord } from "./types.js";
import { maintainMemoryTiers } from "./memory-tier-store.js";
import { listAllMemories } from "./memory-store.js";
import { TURN_CONTEXT_HEADER, TURN_DIRECTIVE_HEADER, TURN_MEMORY_HEADER } from "./context-turn-header.js";
import { getActiveSessionWorkspaceBinding } from "./workspace-binding-store.js";
import { loadProjectInstructionsCached } from "./project-instructions.js";
import { applyTurnContextLog, isRealUser, nextTurnContextLog, pinBlocks, readTurnContextLog, restoreBlocks, TURN_CONTEXT_LOG_KEY } from "./context-turn-log.js";

export { TURN_CONTEXT_HEADER, TURN_DIRECTIVE_HEADER };

/** Per-turn instructions: rendered after the latest user message, never logged or retained. */
const TURN_DIRECTIVE_SEGMENT_IDS = new Set([
  "response_contract", "current_lookup_contract", "web_runtime_configuration",
  "web_source_interpretation", "durable_orchestration_context", "active_skill",
]);

export type ContextWorkingSetMessage =
  | { role: "user"; content: string; origin?: "control_plane"; turnContext?: true }
  | { role: "assistant"; content: string; reasoningContent?: string };

export interface ContextSegment {
  id: string;
  content: string | null;
  priority: number;
  required?: boolean;
  /** A locator or other structured reference must be rendered whole. */
  atomic?: boolean;
  max_token_share?: number;
  /**
   * "turn" marks content that changes between turns (world state, recall,
   * clocks, per-turn contracts). Under the cache-stable layout it is moved out
   * of the system prefix and delivered next to the latest user message, so
   * tools + system + earlier history stay byte-identical across turns.
   * Directive ids (contracts, active skill) are promoted to "turn_directive":
   * an ephemeral block after the latest user message that is never retained.
   */
  placement?: "stable" | "turn" | "turn_directive";
}

export type PromptCacheLayout = "split" | "legacy";

/** `MY_MATE_PROMPT_CACHE_LAYOUT=legacy` restores the single system block. */
export function promptCacheLayout(): PromptCacheLayout {
  return process.env.MY_MATE_PROMPT_CACHE_LAYOUT?.trim().toLowerCase() === "legacy" ? "legacy" : "split";
}


type HistoryMessage = { role: string; origin?: string; turnContext?: boolean };

function insertBeforeLatestUser<T extends HistoryMessage>(history: T[], message: T): T[] {
  let index = -1;
  for (let cursor = history.length - 1; cursor >= 0; cursor -= 1) {
    const item = history[cursor]!;
    if (item.role === "user" && (!item.origin || item.origin === "user") && !item.turnContext) { index = cursor; break; }
  }
  return index < 0 ? [...history, message] : [...history.slice(0, index), message, ...history.slice(index)];
}

/**
 * Place turn context immediately before the latest real user message. Earlier
 * turns never carry it, so their bytes stay identical in later requests.
 */
export function withTurnContext<T extends HistoryMessage>(
  history: T[],
  turnContext: string | null,
  make: (content: string) => T,
): T[] {
  return turnContext ? insertBeforeLatestUser(history, make(`${TURN_CONTEXT_HEADER}\n\n${turnContext}`)) : history;
}

/** Ephemeral directive block directly after the latest real user message (end of history if none). */
export function withTurnDirective<T extends HistoryMessage>(history: T[], directive: string, make: (content: string) => T): T[] {
  let index = history.length - 1;
  while (index >= 0 && !isRealUser(history[index]!)) index -= 1;
  const block = make(`${TURN_DIRECTIVE_HEADER}\n\n${directive}`);
  return index < 0 ? [...history, block] : [...history.slice(0, index + 1), block, ...history.slice(index + 1)];
}

/**
 * Turn context is required instruction state, not conversation. History
 * compaction must neither count it as a message nor summarize it away, so
 * callers pin it out first and restore it afterwards.
 */
export function pinTurnContext<T extends HistoryMessage>(history: T[]): { history: T[]; pinned: T | null } {
  return pinBlocks(history);
}

export function restoreTurnContext<T extends HistoryMessage>(history: T[], pinned: T | null): T[] {
  return restoreBlocks(history, pinned);
}

export interface ContextAssemblyResult {
  /** Stable prefix under the split layout; every rendered segment under legacy. */
  system: string;
  /** Rendered turn-placed segments (split layout only), already inserted into history. */
  turn_context: string | null;
  layout: PromptCacheLayout;
  history: ContextWorkingSetMessage[];
  query: string;
  metrics: {
    schema_version: 1;
    max_input_tokens: number;
    reserved_tokens: number;
    system_tokens: number;
    history_tokens: number;
    included_segments: string[];
    omitted_segments: string[];
    turn_context_tokens: number;
  };
}

export interface ContextEngine {
  ingest(session: SessionRecord, messages: SessionMessageRecord[], textOf: (message: SessionMessageRecord) => string): string;
  assemble(input: {
    session: SessionRecord;
    messages: SessionMessageRecord[];
    segments: ContextSegment[];
    maxInputTokens: number;
    reservedTokens: number;
    estimateTokens: (value: string) => number;
    selectHistory: (maxTokens: number) => ContextWorkingSetMessage[];
    truncate: (value: string, maxTokens: number) => string;
    textOf: (message: SessionMessageRecord) => string;
  }): ContextAssemblyResult;
  compact<T>(input: { workspaceId: string; sessionId: string; execute: () => Promise<T> }): Promise<{ acquired: boolean; value: T | null }>;
  afterTurn(session: SessionRecord, assembly: ContextAssemblyResult): void;
  maintain(workspaceId: string): void;
}

interface CompactionLease {
  lease_id: string;
  owner_id: string;
  expires_at: string;
}

function leasePath(workspaceId: string, sessionId: string): string {
  return path.join(
    CONTEXT_COMPACTION_LEASES_DIR,
    encodeURIComponent(workspaceId),
    `${encodeURIComponent(sessionId)}.json`,
  );
}

function readLease(file: string): CompactionLease | null {
  try {
    return parseLease(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function parseLease(raw: string): CompactionLease | null {
  try {
    const value = JSON.parse(raw) as CompactionLease | null;
    return value && typeof value.lease_id === "string" && typeof value.owner_id === "string" && Number.isFinite(Date.parse(value.expires_at)) ? value : null;
  } catch { return null; }
}

function compactionLeaseTtlMs(): number {
  const configured = Number(process.env.MY_MATE_CONTEXT_COMPACTION_LEASE_TTL_MS);
  return Number.isFinite(configured)
    ? Math.max(120_000, Math.min(60 * 60_000, Math.trunc(configured)))
    : 35 * 60_000;
}

function ownerMayBeAlive(lease: CompactionLease): boolean {
  const prefix = `${os.hostname()}:`;
  // This lock is local to one host. Unknown/remote owners cannot be probed;
  // TTL alone must not let this process delete a live foreign owner's chain.
  if (!lease.owner_id.startsWith(prefix)) return true;
  const pid = Number(lease.owner_id.slice(prefix.length));
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function acquireLease(workspaceId: string, sessionId: string): { file: string; lease: CompactionLease } | null {
  const base = leasePath(workspaceId, sessionId);
  fs.mkdirSync(path.dirname(base), { recursive: true });
  let file = base;
  // Expired/crash-truncated locks are immutable predecessors. Two reclaimers
  // choose the same successor; neither can unlink the other's new live lock.
  for (let depth = 0; depth < 32; depth += 1) {
    let raw: string | null = null;
    try { raw = fs.readFileSync(file, "utf8"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (raw !== null) {
      const current = parseLease(raw);
      if (current ? Date.parse(current.expires_at) > Date.now() || ownerMayBeAlive(current)
        : fs.statSync(file).mtimeMs + compactionLeaseTtlMs() > Date.now()) return null;
      const successor = createHash("sha256").update(path.basename(file)).update("\0").update(raw).digest("hex");
      file = `${base}.after-${successor}.json`;
      continue;
    }
    const lease: CompactionLease = { lease_id: randomUUID(), owner_id: `${os.hostname()}:${process.pid}`,
      expires_at: new Date(Date.now() + compactionLeaseTtlMs()).toISOString() };
    const temporary = `${file}.${lease.lease_id}.tmp`;
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(lease, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
      // link is exclusive and publishes only the fully written file (also on NTFS).
      fs.linkSync(temporary, file);
      return { file, lease };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
      throw error;
    } finally {
      try { fs.rmSync(temporary, { force: true }); } catch { /* orphaned temp files never own a lease */ }
    }
  }
  throw Object.assign(new Error("Context compaction lease recovery exceeded 32 stale predecessors; inspect the local compaction lease directory before retrying."), { code: "context_compaction_lease_chain_limit" });
}

function releaseLease(acquired: { file: string; lease: CompactionLease }): void {
  const current = readLease(acquired.file);
  if (current?.lease_id !== acquired.lease.lease_id) return;
  // An expired owner may already have a successor. Keep its predecessor so
  // later contenders cannot create a second active chain at this path.
  if (Date.parse(current.expires_at) <= Date.now() && !ownerMayBeAlive(current)) return;
  try { fs.rmSync(acquired.file, { force: true }); } catch { /* the lease expires if cleanup is interrupted */ }
}

function headTail(value: string, maxTokens: number, estimateTokens: (value: string) => number, truncate: (value: string, maxTokens: number) => string): string {
  if (estimateTokens(value) <= maxTokens) return value;
  const headBudget = Math.max(1, Math.floor(maxTokens * 0.7));
  const tailBudget = Math.max(1, maxTokens - headBudget - 16);
  const characters = Array.from(value);
  let tail = "";
  for (let index = characters.length - 1; index >= 0; index -= 1) {
    const candidate = `${characters[index]}${tail}`;
    if (estimateTokens(candidate) > tailBudget) break;
    tail = candidate;
  }
  const rendered = `${truncate(value, headBudget)}\n[Context segment truncated]\n${tail}`;
  return estimateTokens(rendered) <= maxTokens ? rendered : truncate(rendered, maxTokens);
}

/**
 * Trusted, user-bound workspace instructions (AGENTS.md etc.) as a stable-prefix
 * segment. Stable placement: bytes only change when the instruction content
 * hash changes, so the cached prefix survives across turns.
 */
function projectInstructionSegment(session: SessionRecord, existing: ContextSegment[]): ContextSegment {
  const empty: ContextSegment = { id: "project_instructions", content: null, priority: 90, required: true, placement: "stable" };
  if (existing.some((segment) => segment.id === "project_instructions") || process.env.MY_MATE_PROJECT_INSTRUCTIONS === "off") return empty;
  try {
    const owner = session.metadata?.coding_workspace_owner_session_id;
    const binding = getActiveSessionWorkspaceBinding(typeof owner === "string" && owner.trim() ? owner.trim() : session.session_id);
    if (!binding?.root_path) return empty;
    return { ...empty, content: loadProjectInstructionsCached(binding.root_path).text, max_token_share: 0.15 };
  } catch { return empty; }
}

export class DefaultContextEngine implements ContextEngine {
  ingest(session: SessionRecord, messages: SessionMessageRecord[], textOf: (message: SessionMessageRecord) => string): string {
    const recentUserTurns = messages
      .filter((message) => message.role === "user")
      .map(textOf)
      .filter(Boolean)
      .slice(-3);
    return [session.current_goal, session.current_plan_summary, ...recentUserTurns]
      .filter((value): value is string => typeof value === "string" && !!value.trim())
      .join("\n\n")
      .slice(0, 8_000);
  }

  assemble(input: Parameters<ContextEngine["assemble"]>[0]): ContextAssemblyResult {
    const query = this.ingest(input.session, input.messages, input.textOf);
    let available = Math.max(0, input.maxInputTokens - input.reservedTokens);
    const included: string[] = [];
    const omitted: string[] = [];
    const rendered: Array<{ content: string; placement: "stable" | "turn" | "turn_directive" | "turn_memory" }> = [];
    const layout = promptCacheLayout();
    const populated = [...input.segments, projectInstructionSegment(input.session, input.segments)]
      .filter((segment): segment is ContextSegment & { content: string } => !!segment.content?.trim())
      .sort((left, right) => Number(right.required) - Number(left.required) || right.priority - left.priority);
    const historyFloor = Math.min(Math.floor(available * 0.3), 16_384);
    const selected = input.selectHistory(available);
    const latestUser = [...selected].reverse().find(isRealUser);
    const latestUserTokens = latestUser ? input.estimateTokens(latestUser.content) + 8 : 0;
    const headers = { stable: "", turn: TURN_CONTEXT_HEADER, turn_memory: TURN_MEMORY_HEADER, turn_directive: TURN_DIRECTIVE_HEADER };
    for (const segment of populated) {
      const wanted = segment.id === "activated_memory" ? "turn_memory"
        : segment.placement === "turn" && TURN_DIRECTIVE_SEGMENT_IDS.has(segment.id) ? "turn_directive" : segment.placement;
      const placement = wanted && wanted !== "stable" && layout === "split" ? wanted : "stable";
      const overhead = rendered.some((item) => item.placement === placement) ? input.estimateTokens("\n\n")
        : placement === "stable" ? 0 : input.estimateTokens(`${headers[placement]}\n\n`) + 8;
      const contentTokens = input.estimateTokens(segment.content);
      const maximum = segment.max_token_share
        ? Math.max(128, Math.floor(input.maxInputTokens * segment.max_token_share))
        : contentTokens;
      const spendable = Math.max(0, available - overhead - (segment.required ? latestUserTokens : Math.max(historyFloor, latestUserTokens)));
      const boundedBudget = Math.min(contentTokens, maximum, spendable);
      const budget = segment.atomic && boundedBudget < contentTokens ? 0 : boundedBudget;
      if (segment.required && budget <= 0 && segment.id !== "project_instructions") {
        throw Object.assign(new Error("Required context and the latest user message exceed the input token budget."), { code: "context_input_budget_exceeded" });
      }
      if (budget <= 0 || (!segment.required && budget < 64)) {
        omitted.push(segment.id);
        continue;
      }
      const content = headTail(segment.content, budget, input.estimateTokens, input.truncate);
      if (!content) {
        omitted.push(segment.id);
        continue;
      }
      rendered.push({ content, placement });
      included.push(segment.id);
      available -= input.estimateTokens(content) + overhead;
    }
    // Stable segments keep their priority order so the prefix is deterministic.
    const system = rendered.filter((item) => item.placement === "stable").map((item) => item.content).join("\n\n");
    const joined = (placement: string) => rendered.filter((item) => item.placement === placement).map((item) => item.content).join("\n\n") || null;
    const turnContext = joined("turn");
    const directive = joined("turn_directive");
    const memory = joined("turn_memory");
    // Append-only: blocks already sent stay at their anchors; see context-turn-log.ts.
    const make = (content: string) => ({ role: "user" as const, origin: "control_plane" as const, turnContext: true as const, content });
    const logged = layout === "split"
      ? applyTurnContextLog(selected, readTurnContextLog(input.session.metadata), turnContext && `${TURN_CONTEXT_HEADER}\n\n${turnContext}`, make)
      : selected;
    // Directives are ephemeral: never logged (no later real user anchors them) and rebuilt every turn.
    const withMemory = memory ? insertBeforeLatestUser(logged, make(`${TURN_MEMORY_HEADER}\n\n${memory}`)) : logged;
    const history = boundContextHistory(directive ? withTurnDirective(withMemory, directive, make) : withMemory,
      Math.max(0, input.maxInputTokens - input.reservedTokens - input.estimateTokens(system)), input.estimateTokens,
      new Set([
        turnContext && `${TURN_CONTEXT_HEADER}\n\n${turnContext}`,
        memory && `${TURN_MEMORY_HEADER}\n\n${memory}`,
        directive && `${TURN_DIRECTIVE_HEADER}\n\n${directive}`,
      ].filter((text): text is string => Boolean(text))));
    const historyTokens = history.reduce((total, message) => total + (!("turnContext" in message) || !message.turnContext ? input.estimateTokens(message.content) + 8 : 0), 0);
    const contextTokens = history.reduce((total, message) => total + ("turnContext" in message && message.turnContext ? input.estimateTokens(message.content) + 8 : 0), 0);
    const turnText = [turnContext, memory, directive].filter(Boolean).join("\n\n");
    return {
      system,
      turn_context: turnText || null,
      layout,
      history,
      query,
      metrics: {
        schema_version: 1,
        max_input_tokens: input.maxInputTokens,
        reserved_tokens: input.reservedTokens,
        system_tokens: input.estimateTokens(system),
        turn_context_tokens: contextTokens,
        history_tokens: historyTokens,
        included_segments: included,
        omitted_segments: omitted,
      },
    };
  }

  async compact<T>(input: { workspaceId: string; sessionId: string; execute: () => Promise<T> }): Promise<{ acquired: boolean; value: T | null }> {
    const acquired = acquireLease(input.workspaceId, input.sessionId);
    if (!acquired) return { acquired: false, value: null };
    try {
      return { acquired: true, value: await withLifecycleSpan("my_mate.context.compact", { "my_mate.phase": "compaction" }, input.execute) };
    } finally {
      releaseLease(acquired);
    }
  }

  afterTurn(session: SessionRecord, assembly: ContextAssemblyResult): void {
    session.metadata = {
      ...(session.metadata || {}),
      ...(assembly.layout === "split" ? { [TURN_CONTEXT_LOG_KEY]: nextTurnContextLog(assembly.history) } : {}),
      context_engine: "default-v1",
      context_working_set_query: assembly.query,
      context_assembly_metrics: assembly.metrics,
      context_assembled_at: new Date().toISOString(),
    };
  }

  maintain(workspaceId: string): void {
    maintainMemoryTiers(listAllMemories({ status: "active" }).filter((memory) => memory.workspace_id === workspaceId));
  }
}

let contextEngine: ContextEngine = new DefaultContextEngine();

export function getContextEngine(): ContextEngine {
  return contextEngine;
}

export function setContextEngineForTests(engine?: ContextEngine): void {
  contextEngine = engine || new DefaultContextEngine();
}
