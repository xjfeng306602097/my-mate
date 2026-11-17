import { createHash } from "node:crypto";
import path from "node:path";
import { ROLE_PERMISSIONS, type AuthenticatedPrincipal, type RequestAuthContext } from "@my-mate/shared-types/identity";
import { DATA_DIR } from "./config.js";
import { getConversationTurnLease, isConversationTurnLeaseActive } from "./conversation-turn-lease-store.js";
import { explicitMemoryMutation, explicitMemoryRequest } from "./memory-content-policy.js";
import { decryptMemoryReviewJob, encryptMemoryReviewJob } from "./memory-encryption.js";
import { memoryPrincipalId } from "./memory-identity.js";
import { getMemorySettings, memoryCaptureGeneration } from "./memory-settings-store.js";
import { runBackgroundMemoryReview } from "./memory-background-review.js";
import { getActiveWorkspaceId, getRequestAuthContext, runWithRequestContext, runWithoutRequestContext } from "./request-security.js";
import { listSessionMessages } from "./session-message-store.js";
import { getSession } from "./session-store.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import { getWorkspace, getWorkspaceMember } from "./workspace-store.js";

type ReviewOptions = NonNullable<Parameters<typeof runBackgroundMemoryReview>[1]>;
type JobPayload = Pick<ReviewOptions, "trigger" | "triggerId" | "sourceMessageId" | "sourceText"> & {
  principal: AuthenticatedPrincipal;
  local: boolean;
};
interface ReviewJob {
  id: string;
  workspace_id: string;
  session_id: string;
  principal_id: string;
  capture_generation: number;
  immediate: boolean;
  status: "pending" | "running" | "completed" | "skipped" | "failed" | "cancelled";
  attempts: number;
  due_at: number;
  updated_at: number;
  created_at?: number;
  last_error_code?: string;
  payload?: ReturnType<typeof encryptMemoryReviewJob>;
}
const QUIET_MS = 15_000;
const MAX_ATTEMPTS = 3;
const MAX_CONCURRENT_REVIEWS = 4;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const active = new Map<string, { id: string; controller: AbortController; promise: Promise<void> }>();
const waiting = new Map<string, { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void }>();
const fetchOverrides = new Map<string, typeof fetch>();
const directory = () => path.join(DATA_DIR, "memory-review-queue");
const fileFor = (id: string) => path.join(directory(), `${id}.json`);
const groupFor = (job: ReviewJob) => `${directory()}:${job.workspace_id}:${job.session_id}:${job.principal_id}`;
const pending = (job: ReviewJob) => job.status === "pending" || job.status === "running";
function jobs(): ReviewJob[] {
  const storage = getJsonStorageBackend();
  return storage.listJsonFiles(directory()).map((file) => storage.readJson<ReviewJob>(file));
}
function save(job: ReviewJob): void {
  job.updated_at = Date.now();
  getJsonStorageBackend().writeJson(fileFor(job.id), job);
}
function finish(job: ReviewJob, status: ReviewJob["status"]): void {
  job.status = status;
  if (status !== "failed") delete job.last_error_code;
  delete job.payload;
  save(job);
  fetchOverrides.delete(fileFor(job.id));
}

/** Operational metadata only: never expose the capture text, principal or encrypted payload. */
export function getMemoryReviewQueueStatus(workspaceId = getActiveWorkspaceId() || "default") {
  const counts = { pending: 0, running: 0, completed: 0, skipped: 0, failed: 0, cancelled: 0 };
  let retrying = 0, oldest: number | null = null, nextRetry: number | null = null;
  let lastSuccess: number | null = null, lastErrorAt: number | null = null, lastErrorCode: string | null = null;
  for (const job of jobs()) {
    if (job.workspace_id !== workspaceId) continue;
    counts[job.status] += 1;
    if (pending(job)) oldest = Math.min(oldest ?? Infinity, job.created_at ?? job.updated_at);
    if (job.status === "pending" && job.attempts > 0) {
      retrying += 1;
      nextRetry = Math.min(nextRetry ?? Infinity, job.due_at);
    }
    if (job.status === "completed" || job.status === "skipped") lastSuccess = Math.max(lastSuccess ?? -Infinity, job.updated_at);
    if (job.last_error_code && (lastErrorAt === null || job.updated_at >= lastErrorAt)) {
      lastErrorAt = job.updated_at; lastErrorCode = job.last_error_code;
    }
  }
  return { ...counts, retrying, max_concurrent: MAX_CONCURRENT_REVIEWS,
    oldest_pending_age_ms: oldest === null ? null : Math.max(0, Date.now() - oldest),
    next_retry_at: nextRetry === null ? null : new Date(nextRetry).toISOString(),
    last_success_at: lastSuccess === null ? null : new Date(lastSuccess).toISOString(),
    last_error_at: lastErrorAt === null ? null : new Date(lastErrorAt).toISOString(), last_error_code: lastErrorCode };
}

function startWaiting(): void {
  while (active.size < MAX_CONCURRENT_REVIEWS && waiting.size) {
    const [group, request] = waiting.entries().next().value!;
    waiting.delete(group);
    void drain(group).then(request.resolve, request.reject);
  }
}

function identity(job: ReviewJob, payload: JobPayload): RequestAuthContext | null {
  const member = getWorkspaceMember(job.workspace_id, job.principal_id);
  if (member?.status === "revoked" || getWorkspace(job.workspace_id)?.status === "archived") return null;
  if (!member && !payload.local) return null;
  if (!member && process.env.MY_MATE_ALLOW_DEV_IDENTITY !== "1") return null;
  const role = member?.role || "owner";
  if (!ROLE_PERMISSIONS[role].includes("memory.write")) return null;
  const workspace = { workspace_id: job.workspace_id, workspace_name: job.workspace_id, role };
  return {
    schema_version: 1, principal: payload.principal, memberships: [workspace], selected_workspace: workspace,
    permissions: ROLE_PERMISSIONS[role], auth_method: payload.local ? "development" : "bearer",
    issued_at: new Date().toISOString(), request_id: `memory-review:${job.id}`,
  };
}

function current(job: ReviewJob): boolean {
  const storage = getJsonStorageBackend();
  const settings = getMemorySettings(job.workspace_id);
  return storage.exists(fileFor(job.id)) && pending(storage.readJson<ReviewJob>(fileFor(job.id)))
    && settings.enabled && settings.background_review.enabled
    && memoryCaptureGeneration(job.workspace_id) === job.capture_generation;
}

function arm(group: string): void {
  const previous = timers.get(group);
  if (previous) clearTimeout(previous);
  timers.delete(group);
  if (active.has(group)) return;
  const next = jobs().filter((job) => groupFor(job) === group && pending(job)).sort((a, b) => a.due_at - b.due_at)[0];
  if (!next) return;
  const timer = setTimeout(() => {
    timers.delete(group);
    void drain(group).catch(() => { /* Durable jobs remain available to the server recovery scan. */ });
  }, Math.max(0, next.due_at - Date.now()));
  timer.unref?.();
  timers.set(group, timer);
}

async function drain(group: string): Promise<void> {
  if (active.has(group)) return active.get(group)!.promise;
  if (waiting.has(group)) return waiting.get(group)!.promise;
  if (active.size >= MAX_CONCURRENT_REVIEWS) {
    let resolve!: () => void, reject!: (error: unknown) => void;
    const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    waiting.set(group, { promise, resolve, reject });
    return promise;
  }
  const controller = new AbortController();
  const state = { id: "", controller, promise: Promise.resolve() };
  active.set(group, state);
  state.promise = (async () => {
    for (const candidate of jobs().filter((job) => groupFor(job) === group && pending(job) && job.due_at <= Date.now())
      .sort((a, b) => Number(b.immediate) - Number(a.immediate) || a.due_at - b.due_at).slice(0, 20)) {
      const job = getJsonStorageBackend().readJson<ReviewJob>(fileFor(candidate.id));
      if (!pending(job) || job.due_at > Date.now()) continue;
      state.id = job.id;
      if (!current(job)) { finish(job, "cancelled"); continue; }
      if (!job.immediate && isConversationTurnLeaseActive(getConversationTurnLease(job.workspace_id, job.session_id))) {
        job.due_at = Date.now() + QUIET_MS;
        save(job);
        continue;
      }
      if (job.attempts >= MAX_ATTEMPTS) { finish(job, "failed"); continue; }
      job.attempts += 1;
      job.status = "running";
      save(job);
      try {
        const payload = decryptMemoryReviewJob<JobPayload>(job.workspace_id, job.id, job.payload!);
        const context = identity(job, payload);
        const session = runWithoutRequestContext(() => getSession(job.session_id));
        if (!context || !session || session.workspace_id !== job.workspace_id) { finish(job, "cancelled"); continue; }
        const canCommit = () => current(job) && identity(job, payload) !== null
          && runWithoutRequestContext(() => getSession(job.session_id))?.workspace_id === job.workspace_id;
        const result = await runWithRequestContext(context, () => runBackgroundMemoryReview(job.session_id, {
          ...payload, fetchImpl: fetchOverrides.get(fileFor(job.id)), signal: controller.signal, canCommit, retryOnFailure: true,
        }));
        if (!canCommit() || controller.signal.aborted) finish(job, "cancelled");
        else if (result.status !== "failed") finish(job, result.status);
        else throw new Error("memory_extraction_failed");
      } catch (error) {
        // Error messages may contain provider responses or source text. Store only a fixed classification.
        const code = (error as { code?: unknown } | null)?.code;
        job.last_error_code = ["EACCES", "EPERM", "ENOSPC", "EIO"].includes(String(code))
          ? "memory_review_storage_error" : "memory_review_failed";
        if (!current(job) || controller.signal.aborted) finish(job, "cancelled");
        else if (job.attempts >= MAX_ATTEMPTS) finish(job, "failed");
        else {
          // Key rotation can rewrite this job while the provider is running.
          job.payload = getJsonStorageBackend().readJson<ReviewJob>(fileFor(job.id)).payload;
          job.status = "pending";
          job.due_at = Date.now() + QUIET_MS * 2 ** job.attempts;
          save(job);
        }
      }
      if (controller.signal.aborted) break;
    }
  })().finally(() => { active.delete(group); startWaiting(); arm(group); });
  return state.promise;
}

/** The server holds the data-directory lease; JSON/KV is the durable source of truth. */
export function scheduleBackgroundMemoryReview(sessionId: string, options: ReviewOptions = {}): void {
  const session = getSession(sessionId);
  if (!session) return;
  const workspaceId = session.workspace_id || "default";
  const settings = getMemorySettings(workspaceId);
  if (!settings.enabled || !settings.background_review.enabled) return;
  const messages = listSessionMessages(sessionId);
  const source = options.sourceMessageId ? messages.find((message) => message.message_id === options.sourceMessageId)
    : messages.filter((message) => message.role === "user" && message.kind === "text").at(-1);
  const text = options.sourceText?.trim() || String(source?.content?.text || "").trim();
  if (!text || source && source.role !== "user") return;
  const auth = getRequestAuthContext();
  const principalId = memoryPrincipalId(session);
  if (!principalId) return;
  const payload: JobPayload = {
    trigger: options.trigger, triggerId: options.triggerId, sourceMessageId: options.sourceMessageId || source?.message_id,
    sourceText: options.sourceText,
    principal: auth?.principal || { principal_id: principalId, display_name: principalId, principal_type: "development" },
    local: !auth || auth.auth_method === "development",
  };
  const id = createHash("sha256").update(JSON.stringify([workspaceId, sessionId, principalId, payload.trigger || "conversation_turn",
    payload.triggerId || null, payload.sourceMessageId || null, text])).digest("hex");
  if (getJsonStorageBackend().exists(fileFor(id))) return;
  const immediate = explicitMemoryMutation(text);
  const job: ReviewJob = {
    id, workspace_id: workspaceId, session_id: sessionId, principal_id: principalId,
    capture_generation: memoryCaptureGeneration(workspaceId), immediate, status: "pending", attempts: 0,
    due_at: Date.now() + (immediate ? 0 : QUIET_MS), updated_at: Date.now(), created_at: Date.now(),
    payload: encryptMemoryReviewJob(workspaceId, id, payload),
  };
  const group = groupFor(job);
  for (const older of jobs().filter((item) => groupFor(item) === group && pending(item) && !item.immediate)) {
    if (immediate && !explicitMemoryRequest(text)) {
      finish(older, "cancelled");
      if (active.get(group)?.id === older.id) active.get(group)!.controller.abort();
    } else if (!immediate && older.status === "pending" && older.attempts === 0) {
      older.due_at = job.due_at;
      save(older);
    }
  }
  save(job);
  if (options.fetchImpl) fetchOverrides.set(fileFor(id), options.fetchImpl);
  if (immediate) void drain(group).catch(() => { /* Recovery scan retries durable jobs. */ });
  else arm(group);
}

export async function recoverBackgroundMemoryReviews(): Promise<void> {
  // ponytail: bounded sequential work under the existing single-server lease; index when queue volume warrants it.
  const all = jobs();
  for (const job of all) {
    if (pending(job) && !current(job)) finish(job, "cancelled");
    else if (!pending(job) && Date.now() - job.updated_at > 90 * 86_400_000) getJsonStorageBackend().removeJson(fileFor(job.id));
  }
  for (const group of [...new Set(all.filter((job) => pending(job)).sort((a, b) => a.due_at - b.due_at).map(groupFor))].slice(0, 20)) await drain(group);
}

/** Purging a memory also cancels capture of its original source statements. */
export function cancelMemoryReviewSources(workspaceId: string, sources: Array<{ session_id: string | null; message_ids: string[] }>): void {
  for (const job of jobs().filter((job) => job.workspace_id === workspaceId && pending(job))) {
    const payload = decryptMemoryReviewJob<JobPayload>(workspaceId, job.id, job.payload!);
    if (!sources.some((source) => source.session_id === job.session_id && source.message_ids.includes(payload.sourceMessageId || ""))) continue;
    finish(job, "cancelled");
    const running = active.get(groupFor(job));
    if (running?.id === job.id) running.controller.abort();
  }
}

/** Called before retired workspace keys are destroyed. Invalidated jobs need no payload. */
export function reencryptMemoryReviewJobs(workspaceId: string): void {
  for (const job of jobs().filter((job) => job.workspace_id === workspaceId && job.payload)) {
    if (!current(job)) finish(job, "cancelled");
    else {
      job.payload = encryptMemoryReviewJob(workspaceId, job.id, decryptMemoryReviewJob(workspaceId, job.id, job.payload!));
      save(job);
    }
  }
}
