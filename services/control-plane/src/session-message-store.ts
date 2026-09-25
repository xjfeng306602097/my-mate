import path from "node:path";
import { SESSION_MESSAGES_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import { getSession } from "./session-store.js";
import { appendSessionRecallJournal } from "./session-recall-store.js";
import {
  normalizePersistedCompletionContract,
  type PersistedConversationCompletionContract,
} from "./conversation-completion-contract.js";
import type {
  SessionMessageKind,
  SessionMessageRecord,
  SessionMessageRole,
} from "./types.js";
import {
  ensureDir,
  generateSessionMessageId,
  nowIso,
  writeJsonAtomic,
} from "./utils.js";
import {
  listPrimarySessionMessagePage,
  listPrimarySessionMessages,
  listPrimarySessionMessagesDescending,
  listRecentPrimarySessionMessages,
  writePrimarySessionMessage,
} from "./relational/conversation/primary-store.js";

function sessionMessageDir(sessionId: string): string {
  return path.join(SESSION_MESSAGES_DIR, sessionId);
}

function sessionMessagePath(sessionId: string, messageId: string): string {
  return path.join(sessionMessageDir(sessionId), `${messageId}.json`);
}

function normalizeSessionMessage(message: SessionMessageRecord): SessionMessageRecord {
  const content = message.content && typeof message.content === "object" && !Array.isArray(message.content)
    ? message.content
    : {};
  const contract = content.completion_contract;
  if (!contract || typeof contract !== "object" || Array.isArray(contract)) return message;
  return {
    ...message,
    content: {
      ...content,
      completion_contract: normalizePersistedCompletionContract(
        contract as PersistedConversationCompletionContract,
        content.finish_reason,
      ),
    },
  };
}

/**
 * Removes the persisted `reasoning_content` field from a message's `content`
 * for wire/rendering projections.
 *
 * `reasoning_content` is a provider-internal artifact (DeepSeek "thinking mode")
 * that must remain persisted so the next request's continuation round-trip can
 * echo it back verbatim, but the Studio renderer never reads it and it can be
 * tens of KiB per assistant message. Stripping it at the projection boundary
 * keeps SSE snapshots and session detail responses small without affecting the
 * provider continuation path (which reads `content.reasoning_content` straight
 * from the persisted record, not through this projection helper).
 *
 * Returns the same reference when there is nothing to strip, so callers pay no
 * allocation on the common (non-reasoning) message path.
 */
export function stripMessageReasoningContent(message: SessionMessageRecord): SessionMessageRecord {
  const content = message.content;
  if (
    !content ||
    typeof content !== "object" ||
    Array.isArray(content) ||
    !Object.prototype.hasOwnProperty.call(content, "reasoning_content")
  ) {
    return message;
  }
  const { reasoning_content: _reasoningContent, ...rest } = content as Record<string, unknown> & {
    reasoning_content?: unknown;
  };
  return { ...message, content: rest };
}

export function saveSessionMessage(message: SessionMessageRecord): SessionMessageRecord {
  const session = getSession(message.session_id);
  if (!session) throw new Error("SESSION_NOT_FOUND");
  ensureDir(sessionMessageDir(message.session_id));
  writePrimarySessionMessage(message);
  // The relation is authoritative after cutover, while this mirror keeps
  // current non-conversation stores and rollback tooling able to read history.
  writeJsonAtomic(sessionMessagePath(message.session_id, message.message_id), message);
  try {
    appendSessionRecallJournal(session, message);
  } catch {
    // Recall is a rebuildable derived index and must not invalidate canonical message writes.
  }
  return message;
}

export function createSessionMessage(input: {
  session_id: string;
  role: SessionMessageRole;
  kind: SessionMessageKind;
  content: Record<string, unknown>;
  created_at?: string;
  linked_run_id?: string | null;
  linked_node_run_id?: string | null;
}): SessionMessageRecord {
  const message: SessionMessageRecord = {
    message_id: generateSessionMessageId(),
    session_id: input.session_id,
    role: input.role,
    kind: input.kind,
    content: input.content,
    created_at: input.created_at || nowIso(),
    linked_run_id: input.linked_run_id ?? null,
    linked_node_run_id: input.linked_node_run_id ?? null,
  };

  return saveSessionMessage(message);
}

export function listSessionMessages(sessionId: string): SessionMessageRecord[] {
  if (!getSession(sessionId)) return [];
  const relationalMessages = listPrimarySessionMessages(sessionId);
  if (relationalMessages !== undefined) {
    return relationalMessages.map(normalizeSessionMessage);
  }
  const dirPath = sessionMessageDir(sessionId);
  const storage = getJsonStorageBackend();
  const files = storage.listJsonFiles(dirPath);

  const messages = files.map((filePath) =>
    normalizeSessionMessage(storage.readJson<SessionMessageRecord>(filePath)),
  );

  messages.sort((a, b) => {
    if (a.created_at === b.created_at) {
      return a.message_id.localeCompare(b.message_id);
    }
    return a.created_at.localeCompare(b.created_at);
  });
  return messages;
}

export function listRecentSessionMessages(sessionId: string, limit = 250): SessionMessageRecord[] {
  if (!getSession(sessionId)) return [];
  const boundedLimit = Math.max(1, Math.min(1_000, Math.floor(limit)));
  const relationalMessages = listRecentPrimarySessionMessages(sessionId, boundedLimit);
  if (relationalMessages !== undefined) {
    relationalMessages.sort((left, right) => {
      if (left.created_at === right.created_at) return left.message_id.localeCompare(right.message_id);
      return left.created_at.localeCompare(right.created_at);
    });
    return relationalMessages.map(normalizeSessionMessage);
  }
  const storage = getJsonStorageBackend();
  const messages = storage
    .listJsonFilesPage(sessionMessageDir(sessionId), { descending: true, limit: boundedLimit })
    .map((filePath) => normalizeSessionMessage(storage.readJson<SessionMessageRecord>(filePath)));
  messages.sort((left, right) => {
    if (left.created_at === right.created_at) return left.message_id.localeCompare(right.message_id);
    return left.created_at.localeCompare(right.created_at);
  });
  return messages;
}

export function findLatestSessionMessage(
  sessionId: string,
  predicate: (message: SessionMessageRecord) => boolean,
  pageSize = 100,
): SessionMessageRecord | null {
  if (!getSession(sessionId)) return null;
  const relationalMessages = listPrimarySessionMessagesDescending(sessionId);
  if (relationalMessages !== undefined) {
    for (const message of relationalMessages) {
      const normalized = normalizeSessionMessage(message);
      if (predicate(normalized)) return normalized;
    }
    return null;
  }
  const storage = getJsonStorageBackend();
  const boundedPageSize = Math.max(1, Math.min(500, Math.floor(pageSize)));
  let afterName = "";
  while (true) {
    const files = storage.listJsonFilesPage(sessionMessageDir(sessionId), {
      afterName,
      descending: true,
      limit: boundedPageSize,
    });
    for (const filePath of files) {
      const message = normalizeSessionMessage(storage.readJson<SessionMessageRecord>(filePath));
      if (predicate(message)) return message;
    }
    if (files.length < boundedPageSize) return null;
    afterName = path.basename(files.at(-1)!);
  }
}

/**
 * Finds the newest matching message for each requested key during one
 * newest-first scan. This keeps independent workflow summaries from causing
 * one full Session history traversal per Workflow Run in a list response.
 */
export function findLatestSessionMessagesByKey<Key extends string>(
  sessionId: string,
  keys: Iterable<Key>,
  keyForMessage: (message: SessionMessageRecord) => Key | null,
  pageSize = 100,
): Map<Key, SessionMessageRecord> {
  const pending = new Set(keys);
  const found = new Map<Key, SessionMessageRecord>();
  if (!pending.size || !getSession(sessionId)) return found;
  const relationalMessages = listPrimarySessionMessagesDescending(sessionId);
  if (relationalMessages !== undefined) {
    for (const rawMessage of relationalMessages) {
      const message = normalizeSessionMessage(rawMessage);
      const key = keyForMessage(message);
      if (!key || !pending.has(key)) continue;
      found.set(key, message);
      pending.delete(key);
      if (!pending.size) break;
    }
    return found;
  }
  const storage = getJsonStorageBackend();
  const boundedPageSize = Math.max(1, Math.min(500, Math.floor(pageSize)));
  let afterName = "";
  while (pending.size) {
    const files = storage.listJsonFilesPage(sessionMessageDir(sessionId), {
      afterName,
      descending: true,
      limit: boundedPageSize,
    });
    for (const filePath of files) {
      const message = normalizeSessionMessage(storage.readJson<SessionMessageRecord>(filePath));
      const key = keyForMessage(message);
      if (!key || !pending.has(key)) continue;
      found.set(key, message);
      pending.delete(key);
      if (!pending.size) break;
    }
    if (files.length < boundedPageSize) break;
    afterName = path.basename(files.at(-1)!);
  }
  return found;
}

export function listSessionMessagePage(
  sessionId: string,
  options: { beforeMessageId?: string; limit?: number } = {},
): { items: SessionMessageRecord[]; hasMore: boolean; nextBeforeMessageId: string | null } {
  if (!getSession(sessionId)) return { items: [], hasMore: false, nextBeforeMessageId: null };
  const limit = Math.max(1, Math.min(500, Math.floor(options.limit || 50)));
  const beforeMessageId = String(options.beforeMessageId || "").replace(/\.json$/u, "");
  const relationalPage = listPrimarySessionMessagePage(sessionId, beforeMessageId, limit + 1);
  if (relationalPage !== undefined) {
    const items = relationalPage.slice(0, limit).map(normalizeSessionMessage).sort((left, right) => {
      if (left.created_at === right.created_at) return left.message_id.localeCompare(right.message_id);
      return left.created_at.localeCompare(right.created_at);
    });
    return {
      items,
      hasMore: relationalPage.length > limit,
      nextBeforeMessageId: items[0]?.message_id || null,
    };
  }
  const storage = getJsonStorageBackend();
  const page = storage.listJsonFilesPage(sessionMessageDir(sessionId), {
    afterName: beforeMessageId ? `${beforeMessageId}.json` : "",
    descending: true,
    limit: limit + 1,
  });
  const items = page.slice(0, limit)
    .map((filePath) => normalizeSessionMessage(storage.readJson<SessionMessageRecord>(filePath)))
    .sort((left, right) => {
      if (left.created_at === right.created_at) return left.message_id.localeCompare(right.message_id);
      return left.created_at.localeCompare(right.created_at);
    });
  return {
    items,
    hasMore: page.length > limit,
    nextBeforeMessageId: items[0]?.message_id || null,
  };
}
