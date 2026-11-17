import { CONVERSATION_INBOX_SCHEMA_SQL } from "./relational/conversation/primary-schema.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { ROLE_PERMISSIONS, type RequestAuthContext } from "@my-mate/shared-types/identity";
import { DATA_DIR } from "./config.js";
import { openRelationalDatabase, type RelationalDatabase } from "./db/sqlite-database.js";
import { getSession } from "./session-store.js";
import { getWorkspace, getWorkspaceMember } from "./workspace-store.js";
import { getConversationTurnLease, isConversationTurnLeaseActive } from "./conversation-turn-lease-store.js";

export interface ConversationCommand {
  type: "conversation.send";
  request_id: string;
  content?: string;
  resume_latest_user?: boolean;
  provider_connection_id?: string;
  model?: string;
  target_artifact_id?: string;
  /** A new interactive message may join the durable queue if a turn wins the lease. */
  queue_if_busy?: boolean;
  mode?: "follow_up" | "steer";
  target_request_id?: string;
  /** Optional per-turn budgets (headless clients); clamped to server maxima when applied. */
  max_tool_rounds?: number;
  max_tool_calls?: number;
}
export type InboxStatus = "queued" | "dispatching" | "completed" | "cancelled" | "recovery_required";
export interface ConversationInboxItem {
  sequence: number;
  workspace_id: string;
  session_id: string;
  request_id: string;
  request_digest: string;
  command: ConversationCommand;
  context: RequestAuthContext;
  status: InboxStatus;
  lease_id: string | null;
  queued_at: string;
  updated_at: string;
  last_error: string | null;
  predecessor_request_id: string | null;
}

export function conversationRequestDigest(command: ConversationCommand): string {
  return createHash("sha256").update(JSON.stringify({
    content: command.content ?? null,
    resume_latest_user: command.resume_latest_user === true,
    provider_connection_id: command.provider_connection_id ?? null,
    model: command.model ?? null,
    target_artifact_id: command.target_artifact_id ?? null,
    ...(command.mode === "steer" ? { mode: "steer", target_request_id: command.target_request_id ?? null } : {}),
  }), "utf8").digest("hex");
}

// The inbox always needs cross-process transactions, including file-json deployments.
// Reuse the existing SQLite database/adapter; it has no compatibility JSON writer.
function withInbox<T>(callback: (db: RelationalDatabase) => T): T {
  const db = openRelationalDatabase(process.env.MY_MATE_SQLITE_PATH || path.join(DATA_DIR, "_storage", "control-plane.sqlite3"));
  try {
    db.exec(CONVERSATION_INBOX_SCHEMA_SQL);
    return callback(db);
  } finally { db.close(); }
}

function item(row: unknown): ConversationInboxItem | null {
  if (!row) return null;
  const value = row as Record<string, unknown>;
  const { command_json, context_json, ...fields } = value;
  return { ...fields, command: JSON.parse(String(command_json)), context: JSON.parse(String(context_json)) } as unknown as ConversationInboxItem;
}

export function revalidateInboxContext(context: RequestAuthContext, sessionId: string): RequestAuthContext {
  const workspaceId = context.selected_workspace.workspace_id;
  const member = getWorkspaceMember(workspaceId, context.principal.principal_id);
  const workspace = getWorkspace(workspaceId);
  const session = getSession(sessionId);
  if (!member || member.status !== "active" || workspace?.status !== "active" ||
      !session || (session.workspace_id || "default") !== workspaceId || session.archived) {
    throw new Error("Queued message no longer has access to an active workspace and session.");
  }
  const permissions = ROLE_PERMISSIONS[member.role].filter((permission) => context.permissions.includes(permission));
  if (!permissions.includes("mission.edit")) throw new Error("Queued message mission.edit permission was revoked.");
  return { ...context, permissions, selected_workspace: { ...context.selected_workspace, role: member.role } };
}

export function enqueueConversationInbox(sessionId: string, command: ConversationCommand, context: RequestAuthContext): ConversationInboxItem {
  revalidateInboxContext(context, sessionId);
  if (!command.content?.trim() || command.resume_latest_user || !command.provider_connection_id?.trim() || !command.model?.trim() ||
      command.request_id.length > 200 || Buffer.byteLength(JSON.stringify(command)) > 1_000_000) {
    throw new Error("Queue requires bounded content, request_id, and an explicit Provider/model; resume is not a queued follow-up.");
  }
  const workspaceId = context.selected_workspace.workspace_id;
  const digest = conversationRequestDigest(command);
  return withInbox((db) => db.transaction(() => {
    const existing = item(db.prepare("SELECT * FROM conversation_inbox WHERE workspace_id=? AND session_id=? AND request_id=?").get(workspaceId, sessionId, command.request_id));
    if (existing) {
      if (existing.status === "cancelled" && existing.request_digest === "" && existing.context.principal.principal_id === context.principal.principal_id) return existing;
      if (existing.request_digest !== digest || existing.context.principal.principal_id !== context.principal.principal_id) {
        throw new Error("Queued request_id conflicts with the original payload or submitting principal.");
      }
      return existing;
    }
    const count = db.prepare("SELECT count(*) AS n FROM conversation_inbox WHERE workspace_id=? AND session_id=? AND status NOT IN ('completed','cancelled')").get(workspaceId, sessionId) as { n: number };
    if (count.n >= 100) throw new Error("This session already has 100 pending messages.");
    const previous = db.prepare("SELECT request_id FROM conversation_inbox WHERE workspace_id=? AND session_id=? AND status NOT IN ('completed','cancelled') ORDER BY sequence DESC LIMIT 1").get(workspaceId, sessionId) as { request_id: string } | undefined;
    const lease = getConversationTurnLease(workspaceId, sessionId);
    if (command.mode === "steer" && (!command.target_request_id || !isConversationTurnLeaseActive(lease)
      || lease?.request_id !== command.target_request_id || lease.cancel_requested_at || command.target_artifact_id)) {
      throw Object.assign(new Error("Steering requires the matching active turn; review saved state if the turn has ended."), { code: "steering_target_inactive" });
    }
    const predecessor = previous?.request_id || (isConversationTurnLeaseActive(lease) ? lease?.request_id : null) || null;
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO conversation_inbox(workspace_id,session_id,request_id,request_digest,command_json,context_json,status,queued_at,updated_at,predecessor_request_id,lease_id)
      VALUES(?,?,?,?,?,?,'queued',?,?,?,?)`).run(workspaceId, sessionId, command.request_id, digest, JSON.stringify(command), JSON.stringify(context), now, now, predecessor, command.mode === "steer" ? lease!.lease_id : null);
    return item(db.prepare("SELECT * FROM conversation_inbox WHERE workspace_id=? AND session_id=? AND request_id=?").get(workspaceId, sessionId, command.request_id))!;
  }));
}

export function listConversationInbox(workspaceId: string, sessionId: string): ConversationInboxItem[] {
  return withInbox((db) => db.prepare("SELECT * FROM conversation_inbox WHERE workspace_id=? AND session_id=? AND status NOT IN ('completed','cancelled') ORDER BY sequence LIMIT 100")
    .all(workspaceId, sessionId).map((row) => item(row)!));
}

export function getConversationInbox(workspaceId: string, sessionId: string, requestId: string): ConversationInboxItem | null {
  return withInbox((db) => item(db.prepare("SELECT * FROM conversation_inbox WHERE workspace_id=? AND session_id=? AND request_id=?").get(workspaceId, sessionId, requestId)));
}

export function conversationInboxHeads(): ConversationInboxItem[] {
  return withInbox((db) => db.prepare(`SELECT q.* FROM conversation_inbox q
    WHERE q.status IN ('queued','dispatching') AND NOT EXISTS (
      SELECT 1 FROM conversation_inbox p WHERE p.workspace_id=q.workspace_id AND p.session_id=q.session_id
      AND p.sequence<q.sequence AND p.status NOT IN ('completed','cancelled')) ORDER BY q.sequence LIMIT 100`)
    .all().map((row) => item(row)!));
}

export function claimConversationInbox(entry: ConversationInboxItem, leaseId: string): boolean {
  if (entry.command.mode === "steer") return false;
  return withInbox((db) => db.transaction(() => {
    db.prepare(`UPDATE conversation_inbox SET status='dispatching',lease_id=?,updated_at=?
      WHERE sequence=? AND status='queued' AND NOT EXISTS (SELECT 1 FROM conversation_inbox p
      WHERE p.workspace_id=? AND p.session_id=? AND p.sequence<? AND p.status NOT IN ('completed','cancelled'))`)
      .run(leaseId, new Date().toISOString(), entry.sequence, entry.workspace_id, entry.session_id, entry.sequence);
    return (db.prepare("SELECT changes() AS n").get() as { n: number }).n === 1;
  }));
}

export function settleConversationInbox(entry: ConversationInboxItem, status: "completed" | "recovery_required", error: string | null = null): void {
  withInbox((db) => db.prepare("UPDATE conversation_inbox SET status=?,last_error=?,updated_at=? WHERE sequence=? AND status=? AND lease_id IS ?")
    .run(status, error, new Date().toISOString(), entry.sequence, entry.status, entry.lease_id));
}

export function cancelConversationInbox(workspaceId: string, sessionId: string, requestId: string, context: RequestAuthContext): void {
  revalidateInboxContext(context, sessionId);
  if (context.selected_workspace.workspace_id !== workspaceId || !requestId.trim() || requestId.length > 200) throw new Error("Invalid queue cancellation scope.");
  withInbox((db) => db.transaction(() => {
    const entry = item(db.prepare("SELECT * FROM conversation_inbox WHERE workspace_id=? AND session_id=? AND request_id=?").get(workspaceId, sessionId, requestId));
    if (!entry) {
      // A cancellation can beat a delayed enqueue. Keep a tombstone for that id.
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO conversation_inbox(workspace_id,session_id,request_id,request_digest,command_json,context_json,status,queued_at,updated_at)
        VALUES(?,?,?,'',?,?,'cancelled',?,?)`).run(workspaceId, sessionId, requestId, JSON.stringify({ type: "conversation.send", request_id: requestId }), JSON.stringify(context), now, now);
      return;
    }
    if (entry.context.principal.principal_id !== context.principal.principal_id) throw new Error("Queued message is not available to this principal.");
    if (entry.status === "dispatching") throw new Error("Message execution was already claimed; use Stop for the active turn.");
    db.prepare("UPDATE conversation_inbox SET status='cancelled',updated_at=? WHERE sequence=? AND status IN ('queued','recovery_required')")
      .run(new Date().toISOString(), entry.sequence);
  }));
}

export function publicInboxItem(entry: ConversationInboxItem) {
  const internal = entry.request_id.startsWith("dag-coordination:");
  return { ...entry.command, ...(internal ? { internal: true, content: "My Mate is reviewing Agent progress." } : {}), queue_id: entry.request_id, queued_at: entry.queued_at,
    delivery_state: entry.status, server_accepted: true, last_error: entry.last_error };
}
