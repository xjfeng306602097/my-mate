import { createHmac, timingSafeEqual } from "node:crypto";
import type { Express, Request, Response } from "express";
import { getSession } from "../session-store.js";
import { getCapabilityRegistry } from "../capability-registry.js";
import { conversationActionArgumentsDigest, getConversationAction, listConversationActions, markConversationActionApproved, completeConversationAction, saveConversationAction } from "../conversation-action-store.js";
import { publicConversationActionValue } from "../conversation-action-presentation.js";
import { getConversationTurnLease, isConversationTurnLeaseActive } from "../conversation-turn-lease-store.js";
import { appendAuditEvent } from "../audit-store.js";
import { appendConversationEvent } from "../conversation-event-store.js";
import { latestConversationEventSequence } from "../conversation-event-store.js";
import { getLatestTaskCheckpoint } from "../task-checkpoint-store.js";
import type { ConversationActionRecord } from "../types.js";

const deliveredApprovals = new Set<string>();

export function remoteApprovalDelivered(sessionId: string, actionId: string): boolean {
  return deliveredApprovals.has(`${sessionId}:${actionId}`);
}

function recordApprovalDelivery(action: ConversationActionRecord): void {
  const key = `${action.session_id}:${action.action_id}`;
  if (deliveredApprovals.has(key)) return;
  deliveredApprovals.add(key);
  setTimeout(() => deliveredApprovals.delete(key), 10 * 60_000).unref();
}

function remoteEligible(action: ConversationActionRecord): boolean {
  const capability = getCapabilityRegistry().getCapability(action.tool_name);
  const request = action.approval_request;
  const lease = getConversationTurnLease(action.workspace_id, action.session_id);
  // Worker/MCP tools can be negotiated without a local registry descriptor;
  // their persisted approval request is still the canonical action contract.
  return action.status === "pending_approval" &&
    ["mcp", "runtime-worker"].includes(action.executor) &&
    (!capability || capability.enabled && capability.executor === (action.executor === "runtime-worker" ? "worker" : "mcp")) &&
    request?.executor === (action.executor === "runtime-worker" ? "worker" : "mcp") &&
    request?.capability_id === action.tool_name && request.risk_level === action.risk_level &&
    conversationActionArgumentsDigest(action.arguments) === action.arguments_digest &&
    conversationActionArgumentsDigest(request.arguments) === action.arguments_digest &&
    isConversationTurnLeaseActive(lease) && !lease?.cancel_requested_at &&
    Boolean(action.turn_request_id && action.turn_request_id === lease?.request_id);
}

/** This bridge is called only by Desktop's paired-device host, never by Gateway. */
export function registerDesktopRemoteSessionRoutes(app: Express, options: {
  secret: string;
  isDesktopAuthorized(req: Request): boolean;
}): void {
  const proof = (action: ConversationActionRecord, expiresAt: string) => createHmac("sha256", options.secret)
    .update(JSON.stringify([action.workspace_id, action.session_id, action.action_id, action.tool_name,
      action.arguments_digest, action.executor, action.risk_level, action.turn_request_id, action.updated_at, expiresAt])).digest("base64url");
  const sessionFor = (req: Request) => {
    const session = getSession(String(req.params.sessionId));
    return session && session.workspace_id === req.get("x-my-mate-workspace-id") ? session : null;
  };
  app.get("/api/internal/desktop/remote/sessions/:sessionId/state", (req: Request, res: Response) => {
    if (!options.secret || !options.isDesktopAuthorized(req)) return res.status(401).json({ code: "unauthorized" });
    const session = sessionFor(req);
    if (!session) return res.status(404).json({ code: "not_found" });
    const checkpoint = getLatestTaskCheckpoint(session.session_id, session.workspace_id);
    return res.json({ title: session.title, latest_sequence: latestConversationEventSequence(session.session_id, session.workspace_id),
      provider_connection_id: session.metadata?.conversation_provider_connection_id || null,
      model: session.metadata?.conversation_model || null,
      checkpoint_status: checkpoint?.status || null });
  });
  app.get("/api/internal/desktop/remote/sessions/:sessionId/approvals", (req: Request, res: Response) => {
    if (!options.secret || !options.isDesktopAuthorized(req)) return res.status(401).json({ code: "unauthorized" });
    const session = sessionFor(req);
    if (!session) return res.status(404).json({ code: "not_found" });
    return res.json({ items: listConversationActions(session.session_id).filter(action => action.status === "pending_approval").map(action => {
      const eligible = remoteEligible(action);
      if (eligible) recordApprovalDelivery(action);
      const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
      return { action_id: action.action_id, tool_name: action.tool_name, risk_level: action.risk_level,
        arguments: publicConversationActionValue(action.arguments), desktop_required: !eligible,
        ...(eligible ? { proof: proof(action, expiresAt), expires_at: expiresAt } : {}) };
    }) });
  });
  app.post("/api/internal/desktop/remote/sessions/:sessionId/approvals/:actionId", (req: Request, res: Response) => {
    if (!options.secret || !options.isDesktopAuthorized(req)) return res.status(401).json({ code: "unauthorized" });
    const session = sessionFor(req);
    if (!session) return res.status(404).json({ code: "not_found" });
    const action = getConversationAction(session.session_id, String(req.params.actionId));
    const body = req.body || {};
    if (!["approve", "reject"].includes(body.decision) || typeof body.proof !== "string" || typeof body.expires_at !== "string" ||
      typeof body.request_id !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(body.request_id) ||
      typeof body.device_id !== "string" || body.device_id.length > 100 || typeof body.principal_id !== "string" || body.principal_id.length > 200) {
      return res.status(400).json({ code: "invalid_request" });
    }
    if (!action || !remoteEligible(action)) return res.status(409).json({ code: "approval_not_pending", message: "审批已变化或需要在电脑端处理。" });
    const expires = Date.parse(body.expires_at);
    if (!Number.isFinite(expires) || expires <= Date.now() || expires > Date.now() + 5 * 60_000) return res.status(410).json({ code: "approval_expired", message: "审批已过期，请刷新后重新核对。" });
    const expected = Buffer.from(proof(action, body.expires_at)), actual = Buffer.from(body.proof);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return res.status(409).json({ code: "approval_changed", message: "操作内容已变化，请重新核对。" });
    const actor = { device_id: body.device_id, device_name: String(body.device_name || "手机").slice(0, 80), principal_id: body.principal_id, request_id: body.request_id };
    // Audit first: an unavailable audit store must fail closed before granting
    // permission. No asynchronous gap is allowed between validation and consume.
    appendAuditEvent({ workspaceId: action.workspace_id, principalId: actor.principal_id,
      action: `remote.approval.${body.decision}`, method: "POST", path: req.path, resourceType: "conversation_action",
      resourceId: action.action_id, outcome: "allowed", statusCode: 200, requestId: body.request_id, metadata: actor });
    const result = body.decision === "approve"
      ? saveConversationAction({ ...markConversationActionApproved(action), result: { approved: true, desktop_attested: true, approval_origin: "paired_device", approval_actor: actor } })
      : completeConversationAction({ action, errorCode: `${action.executor === "mcp" ? "mcp" : "worker"}_action_denied`,
        result: { ok: false, desktop_attested: true, approval_origin: "paired_device", approval_actor: actor, message: "用户从已配对手机拒绝了该操作。" } });
    appendConversationEvent({ workspaceId: action.workspace_id, sessionId: action.session_id, type: "conversation.approval_resolved",
      payload: { action_id: action.action_id, decision: body.decision, device_id: actor.device_id }, idempotencyKey: `remote-approval:${action.action_id}` });
    return res.json({ action_id: result.action_id, status: body.decision === "approve" ? "approved" : "rejected" });
  });
}
