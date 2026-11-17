import fs from "node:fs";
import path from "node:path";
import type { Express, Request, Response } from "express";
import { isPlainObject, nowIso } from "../utils.js";
import { getSession, saveSession } from "../session-store.js";
import { getRequestAuthContext } from "../request-security.js";
import { appendAuditEvent } from "../audit-store.js";
import { completeConversationAction, getConversationAction, listConversationActions, saveConversationAction } from "../conversation-action-store.js";
import { publicConversationActionValue } from "../conversation-action-presentation.js";
import { recordSessionLifecycleMarker } from "../lifecycle-tracing.js";
import { listSessionMessages } from "../session-message-store.js";
import { listSessionAttachments } from "../session-attachment-store.js";
import { isConversationGeneratedArtifact } from "../conversation-artifact-sources.js";
import { getLocalProject, registerLocalProject, validateProjectCapability } from "../local-project-store.js";
import { bindTaskWorkspace } from "../task-workspace-store.js";
import { publicWorkspaceBinding, registerWorkspaceBinding } from "../workspace-binding-store.js";
import type { ConversationActionRecord } from "../types.js";

const HEADLESS_INSTANCE_ID = "headless-cli";
const HEADLESS_CAPABILITY_ID = "headless.workspace";
const LOW_RISK_LEVELS = new Set(["T0", "T1"]);

export function headlessApprovalsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ["1", "true", "yes"].includes(String(env.MY_MATE_HEADLESS_APPROVALS || "").toLowerCase());
}

/** Realpath'd allowlist of parent directories; empty means the feature is off. */
export function headlessWorkspaceRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots: string[] = [];
  for (const raw of String(env.MY_MATE_HEADLESS_WORKSPACE_ROOTS || "").split(path.delimiter)) {
    if (!raw.trim()) continue;
    try { roots.push(fs.realpathSync(path.resolve(raw.trim()))); } catch { /* missing root never matches */ }
  }
  return roots;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Server-side low-risk classification: T0/T1 and never public network. */
export function isLowRiskPendingAction(action: ConversationActionRecord): boolean {
  const risk = action.approval_request?.risk_level || action.risk_level;
  const args = action.approval_request?.arguments || action.arguments || {};
  return LOW_RISK_LEVELS.has(String(risk)) && args.network !== "public" &&
    !["workspace_start_service", "workspace_stop_service"].includes(action.tool_name);
}

function pendingView(action: ConversationActionRecord) {
  return {
    action_id: action.action_id,
    approval_id: action.approval_id || `conversation_${action.action_id}`,
    tool_name: action.tool_name,
    capability_id: action.approval_request?.capability_id || action.tool_name,
    risk_level: action.approval_request?.risk_level || action.risk_level,
    low_risk: isLowRiskPendingAction(action),
    requested_at: action.updated_at,
    arguments: publicConversationActionValue(action.approval_request?.arguments || {}),
  };
}

function audit(req: Request, action: string, sessionId: string, outcome: "allowed" | "denied", status: number, metadata: Record<string, string | number | boolean | null> = {}): void {
  try {
    appendAuditEvent({ context: getRequestAuthContext(), action, method: req.method, path: req.originalUrl.split("?")[0], resourceType: "session",
      resourceId: sessionId, outcome, statusCode: status, requestId: req.header("x-request-id") || "unknown", metadata });
  } catch { /* audit must never mask the decision */ }
}

export function registerHeadlessSessionRoutes(app: Express, getSingleParam: (value: unknown) => string | null): void {
  app.get("/api/sessions/:sessionId/pending-approvals", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId) || "";
    if (!getSession(sessionId)) return res.status(404).json({ code: "not_found", message: "Session not found." });
    const items = listConversationActions(sessionId)
      .filter((a) => a.status === "pending_approval" && a.approval_request?.type === "capability.approve").map(pendingView);
    return res.json({ items, headless_approvals_enabled: headlessApprovalsEnabled() });
  });

  app.post("/api/sessions/:sessionId/pending-approvals/:actionId/:decision", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId) || "";
    const actionId = getSingleParam(req.params.actionId) || "";
    const decision = getSingleParam(req.params.decision);
    if (decision !== "approve" && decision !== "reject") return res.status(404).json({ code: "not_found", message: "Unknown decision." });
    if (!headlessApprovalsEnabled()) {
      audit(req, `conversation_action.headless_${decision}`, sessionId, "denied", 403, { reason: "headless_approvals_disabled" });
      return res.status(403).json({ code: "headless_approvals_disabled", message: "Headless approvals are not enabled (MY_MATE_HEADLESS_APPROVALS)." });
    }
    if (!getSession(sessionId)) return res.status(404).json({ code: "not_found", message: "Session not found." });
    const action = getConversationAction(sessionId, actionId);
    if (!action) return res.status(404).json({ code: "not_found", message: "Conversation Action not found." });
    if (action.status !== "pending_approval" || action.approval_request?.type !== "capability.approve") {
      return res.status(409).json({ code: "conversation_action_not_pending", message: "Conversation Action is not awaiting approval.", status: action.status });
    }
    const body = isPlainObject(req.body) ? req.body : {};
    if (decision === "approve" && body.only_if_low_risk === true && !isLowRiskPendingAction(action)) {
      audit(req, "conversation_action.headless_approve", sessionId, "denied", 403, { action_id: actionId, reason: "not_low_risk" });
      return res.status(403).json({ code: "not_low_risk", message: "This action is not classified low-risk and needs an explicit approval.", action: pendingView(action) });
    }
    const principal = getRequestAuthContext()?.principal.principal_id || "unknown";
    if (decision === "approve") {
      const approved = saveConversationAction({ ...action, status: "running",
        result: { approved: true, headless_approved: true, approved_by: principal }, updated_at: nowIso() });
      recordSessionLifecycleMarker(approved.workspace_id, sessionId, "my_mate.approval.resolved", { "my_mate.action_id": actionId, "my_mate.outcome": "approved_headless" });
      audit(req, "conversation_action.headless_approve", sessionId, "allowed", 200, { action_id: actionId, tool_name: action.tool_name, risk_level: String(action.approval_request?.risk_level || action.risk_level) });
      return res.json({ action_id: actionId, status: "approved" });
    }
    const completed = completeConversationAction({ action, errorCode: "headless_approval_rejected",
      result: { ok: false, code: "headless_approval_rejected", message: "The approval was rejected by a headless client." } });
    audit(req, "conversation_action.headless_reject", sessionId, "allowed", 200, { action_id: actionId, tool_name: action.tool_name });
    return res.json({ action_id: actionId, status: completed.status });
  });

  app.post("/api/sessions/:sessionId/headless-workspace", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId) || "";
    const roots = headlessWorkspaceRoots();
    if (!roots.length) {
      audit(req, "workspace.headless_bind", sessionId, "denied", 403, { reason: "headless_workspace_disabled" });
      return res.status(403).json({ code: "headless_workspace_disabled", message: "Headless workspace binding is not enabled (MY_MATE_HEADLESS_WORKSPACE_ROOTS)." });
    }
    const session = getSession(sessionId);
    if (!session) return res.status(404).json({ code: "not_found", message: "Session not found." });
    const body = isPlainObject(req.body) ? req.body : {};
    const requested = typeof body.path === "string" ? body.path.trim() : "";
    if (!requested || !path.isAbsolute(requested)) return res.status(400).json({ code: "invalid_request", message: "An absolute folder path is required." });
    let resolved: string;
    try {
      resolved = fs.realpathSync(path.resolve(requested));
      if (!fs.statSync(resolved).isDirectory()) throw new Error("not a directory");
    } catch {
      return res.status(400).json({ code: "workspace_path_invalid", message: "The folder does not exist or is not a directory." });
    }
    // realpath resolves symlinks before the containment check, so a link inside an allowed root cannot escape it.
    if (!roots.some((root) => isInside(root, resolved))) {
      audit(req, "workspace.headless_bind", sessionId, "denied", 403, { reason: "path_outside_allowlist" });
      return res.status(403).json({ code: "workspace_path_forbidden", message: "The folder is outside the allowed headless workspace roots." });
    }
    const access = body.access === "snapshot-read" ? "snapshot-read" : "sandbox-write";
    const workspaceId = session.workspace_id || "default";
    const project = registerLocalProject({ workspaceId, desktopInstanceId: HEADLESS_INSTANCE_ID, capabilityId: HEADLESS_CAPABILITY_ID,
      rootPath: resolved, name: path.basename(resolved), defaultOutputRelativePath: "outputs" });
    if (!project || !validateProjectCapability(project, HEADLESS_CAPABILITY_ID) || !getLocalProject(project.project_id)) {
      return res.status(409).json({ code: "local_project_capability_mismatch", message: "The folder could not be registered as a project." });
    }
    const binding = registerWorkspaceBinding({ workspaceId, sessionId, desktopInstanceId: HEADLESS_INSTANCE_ID, capabilityId: HEADLESS_CAPABILITY_ID,
      rootPath: resolved, displayName: path.basename(resolved), access, scope: "session", metadata: { project_id: project.project_id, headless: true } });
    const taskWorkspace = bindTaskWorkspace({ workspaceId, sessionId, projectId: project.project_id, bindingId: binding.binding_id,
      outputRelativePath: project.default_output_relative_path });
    session.metadata = { ...session.metadata, local_project_id: project.project_id, task_workspace_id: taskWorkspace.task_workspace_id,
      task_output_relative_path: taskWorkspace.output_relative_path };
    saveSession(session);
    audit(req, "workspace.headless_bind", sessionId, "allowed", 200, { access, root: path.basename(resolved) });
    return res.json({ binding: publicWorkspaceBinding(binding), project_id: project.project_id });
  });

  app.get("/api/sessions/:sessionId/exec-summary", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId) || "";
    if (!getSession(sessionId)) return res.status(404).json({ code: "not_found", message: "Session not found." });
    const totals = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, assistant_messages: 0 };
    for (const message of listSessionMessages(sessionId)) {
      if (message.role !== "orchestrator" || !isPlainObject(message.content)) continue;
      const evidence = isPlainObject(message.content.provider_evidence) ? message.content.provider_evidence : message.content;
      const usage = isPlainObject(evidence.usage) ? evidence.usage : isPlainObject(message.content.usage) ? message.content.usage : null;
      if (!usage) continue;
      totals.assistant_messages += 1;
      for (const key of ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens"] as const) {
        const value = usage[key];
        if (typeof value === "number" && Number.isFinite(value)) totals[key] += value;
      }
    }
    const artifacts = listSessionAttachments(sessionId).filter((item) => item.kind === "generated_output" || isConversationGeneratedArtifact(item))
      .map((item) => ({ artifact_id: item.attachment_id, name: item.name, mime_type: item.mime_type, size_bytes: item.size_bytes, created_at: item.created_at }));
    return res.json({ session_id: sessionId, usage: totals, artifacts });
  });
}
