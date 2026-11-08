import { memoryPrincipalId, ownsUserMemory } from "./memory-identity.js";
import { equivalentMemoryContent } from "./memory-equivalence.js";
import { createHash } from "node:crypto";
import { durableAutomaticMemoryContent, explicitMemoryMutation, explicitMemoryRequest, feedbackSentenceKind, feedbackSignal, sensitiveTopicText, trivialMemoryMessage } from "./memory-content-policy.js";
import path from "node:path";
import { MEMORY_REVIEWS_DIR } from "./config.js";
import {
  decideMemoryMutation,
  deriveMemoryRisk,
  resolveMemoryAutonomyMode,
  resolveMemorySourceOrigin,
  shouldAutoCommitMemory,
} from "./memory-policy.js";
import { recordMemoryBackgroundReview } from "./memory-observability.js";
import { extractModelMemoryProposals } from "./memory-intelligence.js";
import { getMemorySettings, memoryCaptureGeneration } from "./memory-settings-store.js";
import {
  createMemory,
  createMemoryCandidate,
  listAllMemories,
  observeEquivalentMemory,
  getMemory,
  listMemoryCandidates,
  type MemoryProposalInput,
} from "./memory-store.js";
import { runWithSystemWorkspaceContext } from "./request-security.js";
import { listRecommendationFeedback, listTurnMemoryContexts } from "./memory-activation-store.js";
import { listSessionMessages } from "./session-message-store.js";
import { getSession } from "./session-store.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import { getTaskWorkspace } from "./task-workspace-store.js";
import type { MemoryIntelligenceProposal, MemoryKind, MemoryReviewRecord, MemoryReviewTrigger, MemoryScopeKind, MemorySource, SessionMessageRecord } from "./types.js";
import { nowIso } from "./utils.js";
import { sessionAgentMemoryPolicy } from "./agent-memory-policy.js";
import { resolveSessionAgentId } from "./session-agent-id.js";
import { listPrimaryMemoryReviews, readPrimaryMemoryReview, writePrimaryMemoryReview } from "./relational/memory/primary-store.js";
import { getConversationTurnLease, isConversationTurnLeaseActive } from "./conversation-turn-lease-store.js";

type ReviewOptions = NonNullable<Parameters<typeof runBackgroundMemoryReview>[1]>;
type PendingReviewSource = { options: ReviewOptions; immediate: boolean; controller: AbortController; captureGeneration: number };
interface PendingReview {
  timer?: ReturnType<typeof setTimeout>;
  sources: Map<string, PendingReviewSource>;
  draining: boolean;
  active?: PendingReviewSource;
}
const pendingReviews = new Map<string, PendingReview>();

/** Batch a burst after 15 quiet seconds; an explicit memory request bypasses the delay. */
export function scheduleBackgroundMemoryReview(sessionId: string, options: ReviewOptions = {}): void {
  const session = getSession(sessionId);
  if (!session) return;
  const workspaceId = session.workspace_id || "default";
  if (!getMemorySettings(workspaceId).enabled) return;
  const source = options.sourceMessageId
    ? listSessionMessages(sessionId).find((message) => message.message_id === options.sourceMessageId)
    : listSessionMessages(sessionId).filter((message) => message.role === "user").at(-1);
  const text = options.sourceText || (source ? messageText(source) : "");
  if (!text) return;
  const key = `${reviewPath(workspaceId, sessionId, "pending")}:${memoryPrincipalId(session)!}`;
  const pending: PendingReview = pendingReviews.get(key) || { sources: new Map(), draining: false };
  pendingReviews.set(key, pending);
  const immediate = explicitMemoryMutation(text);
  if (immediate && !explicitMemoryRequest(text)) {
    for (const [sourceId, queued] of pending.sources) {
      if (queued.immediate) continue;
      queued.controller.abort();
      pending.sources.delete(sourceId);
    }
    if (pending.active && !pending.active.immediate) pending.active.controller.abort();
  }
  const controller = new AbortController();
  const anchored = { ...options, sourceMessageId: options.sourceMessageId || source?.message_id, signal: controller.signal };
  pending.sources.set(options.triggerId || anchored.sourceMessageId || text, { options: anchored, immediate, controller, captureGeneration: memoryCaptureGeneration(workspaceId) });
  if (pending.timer) clearTimeout(pending.timer);
  const drain = async (immediateOnly = false): Promise<void> => {
    if (pending.draining) return;
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = undefined;
    pending.draining = true;
    try {
      const turnActive = isConversationTurnLeaseActive(getConversationTurnLease(workspaceId, sessionId));
      const sources = [...pending.sources.entries()]
        .filter(([, source]) => source.immediate || (!immediateOnly && !turnActive))
        .sort(([, left], [, right]) => Number(right.immediate) - Number(left.immediate));
      for (const [sourceId, source] of sources) {
        pending.sources.delete(sourceId);
        if (source.controller.signal.aborted || !getMemorySettings(workspaceId).enabled || source.captureGeneration !== memoryCaptureGeneration(workspaceId)) continue;
        pending.active = source;
        try { await runBackgroundMemoryReview(sessionId, source.options); } catch {}
        pending.active = undefined;
      }
    } catch {
      pending.sources.clear();
    } finally {
      pending.draining = false;
      pending.active = undefined;
      if (pending.timer) clearTimeout(pending.timer);
      if (!pending.sources.size) pendingReviews.delete(key);
      else {
        const delay = [...pending.sources.values()].some((source) => source.immediate) ? 0 : 15_000;
        pending.timer = setTimeout(() => { void drain(delay === 0); }, delay);
        pending.timer.unref?.();
      }
    }
  };
  if (immediate) void drain(true);
  else {
    pending.timer = setTimeout(() => { void drain(); }, 15_000);
    pending.timer.unref?.();
  }
}

interface ExtractedMemory {
  operation: "create";
  target_memory_id: null;
  kind: MemoryKind;
  content: string;
  scopeKind: MemoryScopeKind;
  scopeId: string;
  confidence: number;
  importance: number;
  tags: string[];
}

function reviewPath(workspaceId: string, sessionId: string, digest: string): string {
  return path.join(
    MEMORY_REVIEWS_DIR,
    encodeURIComponent(workspaceId),
    encodeURIComponent(sessionId),
    `${digest}.json`,
  );
}

function messageText(message: SessionMessageRecord): string {
  for (const key of ["text", "narrative_reply", "turn_summary", "summary"]) {
    const value = message.content?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function normalizeContent(value: string): string {
  return value.replace(/\s+/gu, " ").replace(/^[\s,，。.!！?？:：;；-]+|[\s]+$/gu, "").slice(0, 800);
}

function sentenceCandidates(text: string): string[] {
  return text
    .split(/(?<=[。！？!?;；\n])/u)
    .map(normalizeContent)
    .filter((item) => item.length >= 6 && item.length <= 800);
}

function classify(sentence: string): { kind: MemoryKind; confidence: number; importance: number; tags: string[] } | null {
  if (!durableAutomaticMemoryContent(sentence)) return null;
  const feedback = feedbackSentenceKind(sentence);
  if (feedback) {
    return { kind: "feedback", confidence: 0.86, importance: 0.7, tags: ["background-review", "feedback", feedback] };
  }
  if (/(?:文档|看板|仪表盘|监控|工单|频道|runbook|wiki).{0,24}(?:在|位于|地址是|链接是|:|：)\s*(?:https?:\/\/\S+|#[\w-]+)|\b(?:docs?|dashboard|tracker|board|runbook|wiki|channel)\b.{0,30}\b(?:is|are|lives?|at|in)\b.{0,20}(?:https?:\/\/\S+|#[\w-]+)/iu.test(sentence)) {
    return { kind: "reference", confidence: 0.86, importance: 0.6, tags: ["background-review", "reference"] };
  }
  if (/(?:我(?:更)?(?:喜欢|偏好|习惯|希望)|请(?:始终|默认)|以后(?:请|都)|\bI (?:prefer|like|usually|always want)\b|\bplease always\b)/iu.test(sentence)) {
    return { kind: "preference", confidence: 0.92, importance: 0.72, tags: ["background-review", "preference"] };
  }
  if (/(?:我们|这个项目|本项目).{0,18}(?:决定|采用|使用|约定|统一)|(?:决定|约定).{0,18}(?:使用|采用)|\bwe (?:decided|will use|agreed)\b|\bthis project (?:uses|will use)\b/iu.test(sentence)) {
    return { kind: "decision", confidence: 0.88, importance: 0.78, tags: ["background-review", "decision"] };
  }
  if (/(?:代码|项目|仓库|团队).{0,18}(?:必须|统一|应该|约定|规范)|\b(?:code|project|repository|team).{0,24}(?:must|should|convention)\b/iu.test(sentence)) {
    return { kind: "convention", confidence: 0.88, importance: 0.7, tags: ["background-review", "convention"] };
  }
  if (explicitMemoryRequest(sentence) || /(?:我的(?:职位|角色|时区|语言|姓名|名字|称呼)|我(?:是|常住|住在)|\bI (?:am (?:based|an?\b)|live in)\b|\bmy (?:role|timezone|language|name) is\b)/iu.test(sentence)) {
    return { kind: "fact", confidence: 0.86, importance: 0.58, tags: ["background-review", "fact"] };
  }
  return null;
}

function extract(message: SessionMessageRecord, max: number, stats?: { sensitiveExcluded: number }): ExtractedMemory[] {
  const session = getSession(message.session_id);
  if (!session) return [];
  const settings = getMemorySettings(session.workspace_id || "default");
  const taskWorkspace = getTaskWorkspace(message.session_id);
  const principalId = memoryPrincipalId(session)!;
  const agentId = resolveSessionAgentId(session);
  const extracted: ExtractedMemory[] = [];
  for (const sentence of sentenceCandidates(messageText(message))) {
    const classification = classify(sentence);
    if (!classification) continue;
    if (settings.automatic_capture.sensitive_topics === "exclude" && !explicitMemoryRequest(sentence) && sensitiveTopicText(sentence)) {
      if (stats) stats.sensitiveExcluded += 1;
      continue;
    }
    const projectOrConvention = classification.kind === "decision" || classification.kind === "convention" || classification.kind === "reference";
    const agentSpecific = /(?:这个|当前)?agent|智能体|助手/iu.test(sentence);
    const scopeKind: MemoryScopeKind = agentSpecific && settings.scope_policy.agent_memory_enabled
      ? "agent"
      : projectOrConvention && settings.scope_policy.project_memory_enabled && taskWorkspace
        ? "project"
        : projectOrConvention ? "workspace" : "user";
    const scopeId = scopeKind === "agent" ? agentId! : scopeKind === "project" ? taskWorkspace!.project_id : scopeKind === "workspace" ? session.workspace_id || "default" : principalId;
    extracted.push({ ...classification, operation: "create", target_memory_id: null, content: sentence, scopeKind, scopeId });
    if (extracted.length >= max) break;
  }
  return extracted;
}

function saveReview(record: MemoryReviewRecord): MemoryReviewRecord {
  writePrimaryMemoryReview(record);
  getJsonStorageBackend().writeJson(
    reviewPath(record.workspace_id, record.session_id, record.message_digest),
    record,
  );
  return record;
}

function normalizeReviewRecord(record: MemoryReviewRecord): MemoryReviewRecord {
  return {
    ...record,
    extractor: record.extractor || "deterministic",
    provider_connection_id: record.provider_connection_id || null,
    proposed_operations: record.proposed_operations || { create: 0, update: 0, supersede: 0, delete: 0 },
    trigger: record.trigger || "conversation_turn",
    trigger_id: record.trigger_id || record.message_digest,
  };
}

export interface MemoryReviewFunnel {
  review: MemoryReviewRecord;
  eligible: "eligible" | "skipped";
  extraction: "extracted" | "no_durable_memory" | "filtered" | "policy_denied" | "extraction_failed";
  candidate: { proposed: number; pending: number; approved: number; rejected: number };
  review_stage: "not_required" | "pending" | "approved" | "rejected" | "mixed";
  commit: { committed: number; status: "committed" | "not_committed" };
  recall: { recalled: number; status: "recalled" | "not_recalled" };
  user_selection: "selected" | "rejected" | "unknown";
  terminal_reason: string | null;
}

function funnelExtraction(review: MemoryReviewRecord): MemoryReviewFunnel["extraction"] {
  if (review.reason === "extraction_failed" || review.status === "failed") return "extraction_failed";
  if (review.reason === "filtered" || review.reason === "insufficient_event_content" || review.reason === "sensitive_topic_excluded") return "filtered";
  if (["policy_denied", "memory_disabled", "agent_memory_disabled", "agent_memory_write_disabled", "background_review_disabled"].includes(review.reason || "")) return "policy_denied";
  if (review.proposed_operations.create || review.proposed_operations.update || review.proposed_operations.supersede || review.proposed_operations.delete) return "extracted";
  return "no_durable_memory";
}

/**
 * Session-local attribution: reviews, recalled contexts, and feedback must
 * all originate from `sessionId`. Workspace-wide recall is intentionally not
 * aggregated here because it needs a separate cross-session metric contract.
 */
export function listSessionMemoryReviewFunnels(sessionId: string, targetWorkspaceId: string): MemoryReviewFunnel[] {
  const storage = getJsonStorageBackend();
  const relational = listPrimaryMemoryReviews(targetWorkspaceId, sessionId);
  const reviews = (relational !== undefined
    ? relational
    : storage.listJsonFiles(path.dirname(reviewPath(targetWorkspaceId, sessionId, "placeholder")))
      .map((file) => storage.readJson<MemoryReviewRecord>(file))
  ).map(normalizeReviewRecord)
    .filter((item) => item.workspace_id === targetWorkspaceId && item.session_id === sessionId)
    .sort((left, right) => right.reviewed_at.localeCompare(left.reviewed_at));
  const candidates = runWithSystemWorkspaceContext(targetWorkspaceId, () => listMemoryCandidates("all"));
  const contexts = listTurnMemoryContexts(sessionId, targetWorkspaceId);
  const feedback = listRecommendationFeedback(sessionId, targetWorkspaceId);
  return reviews.map((review) => {
    const reviewCandidates = candidates.filter((candidate) => review.candidate_ids.includes(candidate.candidate_id));
    const approvedMemoryIds = reviewCandidates
      .filter((candidate) => candidate.status === "approved" && candidate.committed_memory_id)
      .map((candidate) => candidate.committed_memory_id!);
    const committedIds = new Set([...review.committed_memory_ids, ...approvedMemoryIds]);
    const recalled = contexts.reduce((count, context) => count + context.entries.filter((entry) => committedIds.has(entry.memory_id)).length, 0);
    const relevantFeedback = feedback.filter((item) => committedIds.has(item.memory_id));
    const userSelection = relevantFeedback.some((item) => item.action === "use_next_turn" || item.action === "keep_for_session")
      ? "selected"
      : relevantFeedback.some((item) => item.action === "not_relevant" || item.action === "dismiss_for_session")
        ? "rejected"
        : "unknown";
    const pending = reviewCandidates.filter((candidate) => candidate.status === "pending").length;
    const approved = reviewCandidates.filter((candidate) => candidate.status === "approved").length;
    const rejected = reviewCandidates.filter((candidate) => candidate.status === "rejected").length;
    const reviewStage = !reviewCandidates.length
      ? "not_required"
      : pending
        ? "pending"
        : approved && rejected
          ? "mixed"
          : approved
            ? "approved"
            : "rejected";
    return {
      review,
      eligible: review.status === "skipped" ? "skipped" : "eligible",
      extraction: funnelExtraction(review),
      candidate: { proposed: review.candidate_ids.length, pending, approved, rejected },
      review_stage: reviewStage,
      commit: { committed: committedIds.size, status: committedIds.size ? "committed" : "not_committed" },
      recall: { recalled, status: recalled ? "recalled" : "not_recalled" },
      user_selection: userSelection,
      terminal_reason: review.reason,
    };
  });
}

export async function runBackgroundMemoryReview(
  sessionId: string,
  options: {
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    trigger?: MemoryReviewTrigger;
    triggerId?: string;
    sourceText?: string;
    sourceMessageId?: string;
  } = {},
): Promise<MemoryReviewRecord> {
  const session = getSession(sessionId);
  if (!session) throw new Error("SESSION_NOT_FOUND");
  const workspaceId = session.workspace_id || "default";
  const settings = getMemorySettings(workspaceId);
  const captureGeneration = memoryCaptureGeneration(workspaceId);
  const agentMemoryPolicy = sessionAgentMemoryPolicy(session);
  const messages = listSessionMessages(sessionId);
  const sourceMessage = options.sourceMessageId ? messages.find((message) => message.message_id === options.sourceMessageId) : undefined;
  const latestUser = options.sourceMessageId && !options.sourceText
    ? sourceMessage?.role === "user" && sourceMessage.kind === "text" ? sourceMessage : undefined
    : messages.filter((message) => message.role === "user" && message.kind === "text").at(-1);
  const text = options.sourceText?.trim() || (latestUser ? messageText(latestUser) : "");
  const trigger = options.trigger || "conversation_turn";
  const triggerId = options.triggerId || latestUser?.message_id || "latest";
  const digest = createHash("sha256").update(JSON.stringify([latestUser?.message_id || null, options.sourceMessageId || null, text, trigger, triggerId])).digest("hex");
  const file = reviewPath(workspaceId, sessionId, digest);
  const relational = readPrimaryMemoryReview(workspaceId, sessionId, digest);
  if (relational) return normalizeReviewRecord(relational);
  const storage = getJsonStorageBackend();
  if (storage.exists(file)) return normalizeReviewRecord(storage.readJson<MemoryReviewRecord>(file));
  const base: MemoryReviewRecord = {
    schema_version: 1,
    workspace_id: workspaceId,
    session_id: sessionId,
    message_digest: digest,
    status: "completed",
    reviewed_message_ids: options.sourceMessageId ? [options.sourceMessageId] : latestUser ? [latestUser.message_id] : [],
    candidate_ids: [],
    committed_memory_ids: [],
    extractor: "deterministic",
    provider_connection_id: null,
    proposed_operations: { create: 0, update: 0, supersede: 0, delete: 0 },
    reason: null,
    reviewed_at: nowIso(),
    trigger,
    trigger_id: triggerId,
  };
  if (options.sourceText && sourceMessage && sourceMessage.role !== "user") {
    base.status = "skipped";
    base.reason = "filtered";
    return saveReview(base);
  }
  if (!agentMemoryPolicy.enabled || agentMemoryPolicy.write_mode === "disabled" || !settings.background_review.enabled || !text || (text.length < settings.background_review.min_user_characters && !explicitMemoryMutation(text) && !feedbackSignal(text) && !(settings.intelligence.extraction_mode === "hybrid" && !trivialMemoryMessage(text)))) {
    base.status = "skipped";
    base.reason = !settings.enabled
      ? "memory_disabled"
      : !agentMemoryPolicy.enabled
      ? "agent_memory_disabled"
      : agentMemoryPolicy.write_mode === "disabled"
        ? "agent_memory_write_disabled"
        : !settings.background_review.enabled
          ? "background_review_disabled"
      : "insufficient_event_content";
    return saveReview(base);
  }
  try {
    const sourceMessage: SessionMessageRecord = latestUser && !options.sourceText
      ? latestUser
      : {
          message_id: options.sourceMessageId || `memory-event:${triggerId}`,
          session_id: sessionId,
          role: "user",
          kind: "text",
          content: { text },
          created_at: nowIso(),
          linked_run_id: null,
          linked_node_run_id: null,
        };
    // Hybrid: the model's own "ignore" is the filter, so only trivial messages are dropped up front.
    // Deterministic: only rule hits can produce a memory, so require one.
    const eligible = explicitMemoryMutation(text) || (settings.intelligence.extraction_mode === "hybrid" && !options.sourceText
      ? !trivialMemoryMessage(text)
      : sentenceCandidates(text).some((sentence) => classify(sentence)));
    if (!eligible) {
      base.reason = "no_durable_memory";
      return saveReview(base);
    }
    const modeled = options.sourceText
      ? null
      : await extractModelMemoryProposals({ session, sourceMessageId: latestUser?.message_id, fetchImpl: options.fetchImpl, signal: options.signal });
    if (options.signal?.aborted || !getMemorySettings(workspaceId).enabled || captureGeneration !== memoryCaptureGeneration(workspaceId)) {
      base.status = "skipped";
      base.reason = "filtered";
      return saveReview(base);
    }
    const sensitiveStats = { sensitiveExcluded: 0 };
    const items: Array<MemoryIntelligenceProposal | ExtractedMemory> = modeled
      ? modeled.proposals.filter((proposal) => proposal.operation !== "ignore")
      : extract(sourceMessage, settings.background_review.max_candidates_per_review, sensitiveStats);
    if (modeled) {
      base.extractor = "model";
      base.provider_connection_id = modeled.providerConnectionId;
    }
    let canonicalDuplicates = 0;
    let pendingDuplicates = 0;
    let policyDenied = 0;
    const filtered = modeled ? modeled.proposals.length - items.length : 0;
    for (const item of items) {
      if (item.operation === "ignore") continue;
      if (item.operation === "create" && explicitMemoryMutation(text) && !explicitMemoryRequest(text)) continue;
      if (item.operation !== "delete" && !durableAutomaticMemoryContent(item.content)) continue;
      const explicitRequest = explicitMemoryRequest(text);
      const sensitiveTopic = ("sensitive_topic" in item && item.sensitive_topic === true) || sensitiveTopicText(item.content);
      if (sensitiveTopic && !explicitRequest && item.operation !== "delete" && settings.automatic_capture.sensitive_topics === "exclude") {
        sensitiveStats.sensitiveExcluded += 1;
        continue;
      }
      const scopeKind = "scopeKind" in item ? item.scopeKind : item.scope_kind;
      const scopeId = "scopeId" in item ? item.scopeId : item.scope_id;
      base.proposed_operations[item.operation] += 1;
      const itemSensitivity = "sensitivity" in item ? item.sensitivity : "normal";
      // An explicit "remember this" about a sensitive topic is allowed but never stored as plain "normal".
      const sensitivity = sensitiveTopic && explicitRequest && itemSensitivity === "normal" ? "private" : itemSensitivity;
      const policyOperation = item.operation === "supersede" ? "create" : item.operation;
      const risk = deriveMemoryRisk({ operation: policyOperation, kind: item.kind, sensitivity, confidence: item.confidence });
      const mode = resolveMemoryAutonomyMode(session);
      const source: MemorySource = {
        origin: "background_review", session_id: sessionId,
        message_ids: options.sourceMessageId ? [options.sourceMessageId] : latestUser ? [latestUser.message_id] : [],
        action_id: null, provider_id: modeled?.providerConnectionId || null, note: "Extracted after a successful Conversation turn.",
        references: [{ session_id: sessionId, message_ids: options.sourceMessageId ? [options.sourceMessageId] : latestUser ? [latestUser.message_id] : [],
          observed_at: base.reviewed_at, title: session.title.slice(0, 160) }],
      };
      const equivalent = item.operation === "create" ? listAllMemories({ status: "all", scopeKind, kind: item.kind })
        .filter(memory => (memory.scope_id === scopeId || scopeKind === "user" && ownsUserMemory(memory.scope_id, scopeId))
          && memory.sensitivity === sensitivity && !memory.valid_from && !memory.valid_until && !memory.expires_at)
        .filter(memory => memory.status === "active" || !explicitMemoryRequest(text) && ["deleted", "superseded"].includes(memory.status))
        .sort((left, right) => Number(right.status === "active") - Number(left.status === "active"))
        .find(memory => equivalentMemoryContent(memory.content, item.content, item.kind)) : undefined;
      if (equivalent) {
        if (equivalent.status === "active" && shouldAutoCommitMemory({ operation: "create", kind: item.kind, sensitivity, risk, mode })) {
          observeEquivalentMemory(equivalent, source, "agent:background-review");
        }
        canonicalDuplicates += 1;
        continue;
      }
      const pendingDuplicate = listMemoryCandidates("pending").some((candidate) =>
        candidate.operation === (item.operation === "supersede" ? "create" : item.operation) &&
        candidate.target_memory_id === item.target_memory_id &&
        candidate.proposed_memory?.scope_kind === scopeKind &&
        candidate.proposed_memory.scope_id === scopeId &&
        candidate.proposed_memory.kind === item.kind &&
        equivalentMemoryContent(candidate.proposed_memory.content, item.content, item.kind),
      );
      if (pendingDuplicate) {
        pendingDuplicates += 1;
        continue;
      }
      const target = item.target_memory_id ? getMemory(item.target_memory_id) : null;
      const proposal: MemoryProposalInput = {
        scope_kind: scopeKind,
        scope_id: scopeId,
        kind: item.kind,
        content: item.content,
        confidence: item.confidence,
        importance: item.importance,
        sensitivity,
        tags: item.tags,
          source,
        supersedes_memory_id: item.operation === "supersede" ? item.target_memory_id : null,
      };
      const origin = resolveMemorySourceOrigin(session, policyOperation).origin;
      // Only a genuine create of a low-risk personal fact/preference auto-commits.
      // Update, supersede, and delete are conflict-resolving or destructive and stay
      // reviewed, regardless of the create-shaped risk `policyOperation`.
      if (item.operation === "create" && shouldAutoCommitMemory({ operation: "create", kind: item.kind, sensitivity, risk, mode })) {
        const memory = createMemory(proposal, { origin: "background_review", createdBy: "agent:background-review" });
        if (memory) base.committed_memory_ids.push(memory.memory_id);
      } else {
        const decision = decideMemoryMutation({ session, operation: policyOperation, origin, risk, sensitivity });
        if (decision.outcome === "reject") {
          policyDenied += 1;
          continue;
        }
        const candidate = createMemoryCandidate({
          operation: policyOperation,
          target_memory_id: item.target_memory_id,
          proposed_memory: policyOperation === "delete" ? undefined : proposal,
          source: proposal.source,
          rationale: `${decision.reason} ${"rationale" in item ? item.rationale : ""}`.trim(),
          risk: decision.risk,
          autonomy_mode: decision.mode,
          proposed_by: "agent:background-review",
        });
        base.candidate_ids.push(candidate.candidate_id);
      }
    }
    base.reason = base.candidate_ids.length || base.committed_memory_ids.length
      ? null
      : canonicalDuplicates
        ? "duplicate_canonical"
        : pendingDuplicates
          ? "duplicate_pending"
          : policyDenied
            ? "policy_denied"
            : sensitiveStats.sensitiveExcluded
              ? "sensitive_topic_excluded"
              : filtered
              ? "filtered"
              : "no_durable_memory";
    recordMemoryBackgroundReview(base.candidate_ids.length, base.committed_memory_ids.length);
    return saveReview(base);
  } catch {
    base.status = "failed";
    base.reason = "extraction_failed";
    recordMemoryBackgroundReview(0, 0);
    return saveReview(base);
  }
}
