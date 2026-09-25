import type { Express, Request, Response } from "express";

import { isPlainObject } from "../utils.js";

interface StateEditLike {
  edit_id: string;
  dag_id: string;
  before_digest: string;
  after_digest: string;
  changed_paths: string[];
  affected_nodes: string[];
  resume_strategy: "resume" | "fork" | "none";
  reason: string;
}

interface DomainErrorFallback {
  code: string;
  message: string;
  httpStatus: number;
  retryable: boolean;
  severity: "error" | "warning";
  remediation: string;
  domain: "orchestration";
}

interface AuditEntry {
  workspaceId: string;
  principalId: string;
  action: string;
  method: string;
  path: string;
  resourceType: string;
  resourceId: string;
  outcome: "allowed";
  statusCode: number;
  metadata: Record<string, string | null>;
}

export interface AgentDagStateEditRouteDependencies<TStateEdit extends StateEditLike> {
  getActiveWorkspaceId(): string | null;
  getSingleParam(value: unknown): string | null;
  requestActor(req: Request): string;
  createAgentDagStateEdit(input: {
    workspaceId: string;
    dagId: string;
    nodeId: string | null;
    checkpointId: string | null;
    changes: Record<string, unknown>;
    reason: string;
    requestedBy: string;
    expectedStateRevision?: number;
    resumeStrategy: "resume" | "fork" | "none";
  }): TStateEdit;
  getAgentDagStateEdit(workspaceId: string, editId: string): TStateEdit | null;
  applyAgentDagStateEdit(input: {
    workspaceId: string;
    editId: string;
    appliedBy: string;
  }): TStateEdit;
  rejectAgentDagStateEdit(input: {
    workspaceId: string;
    editId: string;
    reviewedBy: string;
    reason?: string;
  }): TStateEdit;
  appendAuditEvent(input: AuditEntry): unknown;
  runAgentDag(input: { workspaceId: string; dagId: string }): Promise<unknown>;
  sendDomainError(res: Response, error: unknown, fallback: DomainErrorFallback): Response;
}

/** Registers Human Gate-controlled AgentDag state edit mutations. */
export function registerAgentDagStateEditRoutes<TStateEdit extends StateEditLike>(
  app: Express,
  dependencies: AgentDagStateEditRouteDependencies<TStateEdit>,
): void {
  app.post("/api/agent-dags/:dagId/state-edits", (req: Request, res: Response) => {
    try {
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const dagId = dependencies.getSingleParam(req.params.dagId);
      if (!dagId) throw Object.assign(new Error("Agent DAG id is required."), { code: "agent_dag_not_found" });
      const actor = dependencies.requestActor(req);
      const edit = dependencies.createAgentDagStateEdit({
        workspaceId,
        dagId,
        nodeId: typeof req.body?.node_id === "string" ? req.body.node_id : null,
        checkpointId: typeof req.body?.checkpoint_id === "string" ? req.body.checkpoint_id : null,
        changes: isPlainObject(req.body?.changes) ? req.body.changes : {},
        reason: typeof req.body?.reason === "string" ? req.body.reason : "State edit requested by user.",
        requestedBy: actor,
        expectedStateRevision: Number.isInteger(req.body?.expected_state_revision)
          ? req.body.expected_state_revision
          : undefined,
        resumeStrategy: req.body?.resume_strategy === "fork" || req.body?.resume_strategy === "none"
          ? req.body.resume_strategy
          : "resume",
      });
      dependencies.appendAuditEvent({
        workspaceId,
        principalId: actor,
        action: "agent_dag.state_edit.proposed",
        method: req.method,
        path: req.path,
        resourceType: "agent_dag_state_edit",
        resourceId: edit.edit_id,
        outcome: "allowed",
        statusCode: 201,
        metadata: {
          dag_id: edit.dag_id,
          before_digest: edit.before_digest,
          after_digest: edit.after_digest,
          changed_paths: JSON.stringify(edit.changed_paths),
          affected_nodes: JSON.stringify(edit.affected_nodes),
          resume_strategy: edit.resume_strategy,
        },
      });
      return res.status(201).json({ edit });
    } catch (error) {
      return dependencies.sendDomainError(res, error, {
        code: "agent_dag_state_edit_failed",
        message: "Agent DAG state edit could not be created.",
        httpStatus: 409,
        retryable: false,
        severity: "error",
        remediation: "Refresh the checkpoint and edit only paths explicitly allowed by the Human Gate.",
        domain: "orchestration",
      });
    }
  });

  app.post("/api/agent-dags/:dagId/state-edits/:editId/apply", (req: Request, res: Response) => {
    try {
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const dagId = dependencies.getSingleParam(req.params.dagId);
      const editId = dependencies.getSingleParam(req.params.editId);
      const edit = editId ? dependencies.getAgentDagStateEdit(workspaceId, editId) : null;
      if (!dagId || !edit || edit.dag_id !== dagId) {
        return res.status(404).json({ code: "agent_dag_state_edit_not_found", message: "State edit not found." });
      }
      const actor = dependencies.requestActor(req);
      const applied = dependencies.applyAgentDagStateEdit({ workspaceId, editId: edit.edit_id, appliedBy: actor });
      dependencies.appendAuditEvent({
        workspaceId,
        principalId: actor,
        action: "agent_dag.state_edit.applied",
        method: req.method,
        path: req.path,
        resourceType: "agent_dag_state_edit",
        resourceId: applied.edit_id,
        outcome: "allowed",
        statusCode: 200,
        metadata: {
          dag_id: applied.dag_id,
          before_digest: applied.before_digest,
          after_digest: applied.after_digest,
          changed_paths: JSON.stringify(applied.changed_paths),
          affected_nodes: JSON.stringify(applied.affected_nodes),
          resume_strategy: applied.resume_strategy,
        },
      });
      if (applied.resume_strategy === "resume") {
        void dependencies.runAgentDag({ workspaceId, dagId }).catch(() => {});
      }
      return res.json({ edit: applied, resume_started: applied.resume_strategy === "resume" });
    } catch (error) {
      return dependencies.sendDomainError(res, error, {
        code: "agent_dag_state_edit_apply_failed",
        message: "Agent DAG state edit could not be applied.",
        httpStatus: 409,
        retryable: false,
        severity: "error",
        remediation: "Refresh the checkpoint and verify that no newer state edit has been applied.",
        domain: "orchestration",
      });
    }
  });

  app.post("/api/agent-dags/:dagId/state-edits/:editId/reject", (req: Request, res: Response) => {
    try {
      const workspaceId = dependencies.getActiveWorkspaceId() || "default";
      const dagId = dependencies.getSingleParam(req.params.dagId);
      const editId = dependencies.getSingleParam(req.params.editId);
      const edit = editId ? dependencies.getAgentDagStateEdit(workspaceId, editId) : null;
      if (!dagId || !edit || edit.dag_id !== dagId) {
        return res.status(404).json({ code: "agent_dag_state_edit_not_found", message: "State edit not found." });
      }
      const actor = dependencies.requestActor(req);
      const rejected = dependencies.rejectAgentDagStateEdit({
        workspaceId,
        editId: edit.edit_id,
        reviewedBy: actor,
        reason: typeof req.body?.reason === "string" ? req.body.reason : undefined,
      });
      dependencies.appendAuditEvent({
        workspaceId,
        principalId: actor,
        action: "agent_dag.state_edit.rejected",
        method: req.method,
        path: req.path,
        resourceType: "agent_dag_state_edit",
        resourceId: rejected.edit_id,
        outcome: "allowed",
        statusCode: 200,
        metadata: {
          dag_id: rejected.dag_id,
          reason: rejected.reason,
          changed_paths: JSON.stringify(rejected.changed_paths),
        },
      });
      return res.json({ edit: rejected });
    } catch (error) {
      return dependencies.sendDomainError(res, error, {
        code: "agent_dag_state_edit_reject_failed",
        message: "Agent DAG state edit could not be rejected.",
        httpStatus: 409,
        retryable: false,
        severity: "error",
        remediation: "Refresh the pending state edit before rejecting it.",
        domain: "orchestration",
      });
    }
  });
}
