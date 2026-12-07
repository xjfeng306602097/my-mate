import type { Express, Request, Response } from "express";
import { getConversationCapabilityToolNames } from "../conversation-tools.js";
import {
  getDagProposal,
  listSessionDagProposals,
  refreshDagProposalCapabilityPlan,
  updateDagProposal,
} from "../dag-proposal-store.js";
import { normalizeDagDefinition, upgradeLegacyDagProposal } from "../orchestration-protocol.js";
import { modelRequirementForAssignmentEdit } from "../proposal-model-choice.js";
import { getSession, saveSession } from "../session-store.js";
import { assertTaskExecutionRouteAllowsOrchestration } from "../task-execution-route.js";
import type {
  CreateDagProposalRequest,
  DagProposalAssignment,
  DagProposalRecord,
  SessionRecord,
  UpdateDagProposalAssignmentsRequest,
} from "../types.js";
import { isPlainObject } from "../utils.js";

type CreateProposalResult =
  | { ok: true; status: 201; proposal: DagProposalRecord }
  | { ok: false; status: number; body: Record<string, unknown> };

export interface ProposalReviewRouteDependencies {
  getSingleParam(value: unknown): string | null;
  isCreateDagProposalBody(value: unknown): value is CreateDagProposalRequest;
  isUpdateDagProposalAssignmentsBody(value: unknown): value is UpdateDagProposalAssignmentsRequest;
  normalizeDagProposalAssignment(value: DagProposalAssignment): DagProposalAssignment;
  getLatestSessionGoal(sessionId: string): string | null;
  createDagProposalForSession(input: {
    sessionId: string;
    session: SessionRecord;
    latestGoal: string;
    body: CreateDagProposalRequest;
  }): Promise<CreateProposalResult>;
  appendOrchestratorMessage(input: { sessionId: string; content: Record<string, unknown> }): void;
  buildSessionSummary(sessionId: string): unknown;
}

/**
 * The proposal review surface is intentionally separate from confirmation.
 * Confirmation compiles and optionally starts an Agent DAG, while these routes
 * only create, inspect, and edit a reviewable proposal.  That split makes the
 * side-effect boundary explicit and keeps this incremental extraction small.
 */
export function registerProposalReviewRoutes(
  app: Express,
  dependencies: ProposalReviewRouteDependencies,
): void {
  app.post("/api/sessions/:sessionId/dag-proposals", async (req: Request, res: Response) => {
    const sessionId = dependencies.getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }
    if (!dependencies.isCreateDagProposalBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message:
          "source fields must be valid, template_id must be a string, and inputs must be an object when provided.",
      });
    }

    const session = getSession(sessionId);
    if (!session) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }
    try {
      const routeCheck = assertTaskExecutionRouteAllowsOrchestration(session, "creating a DAG proposal");
      if (routeCheck.upgraded_from_direct) saveSession(session);
    } catch (error) {
      return res.status(403).json({
        code: "single_agent_route_enforced",
        message: error instanceof Error ? error.message : "Main Agent only blocks DAG proposal creation.",
      });
    }
    const latestGoal = dependencies.getLatestSessionGoal(sessionId) || session.current_goal;
    if (!latestGoal) {
      return res.status(409).json({
        code: "session_goal_missing",
        message: "Add a user task message before creating a DAG proposal.",
      });
    }

    try {
      const result = await dependencies.createDagProposalForSession({
        sessionId,
        session,
        latestGoal,
        body: req.body,
      });
      if (!result.ok) {
        return res.status(result.status).json(result.body);
      }
      dependencies.appendOrchestratorMessage({
        sessionId,
        content: {
          text: `Created DAG proposal ${result.proposal.proposal_id} for review.`,
          proposal_id: result.proposal.proposal_id,
          status: result.proposal.status,
        },
      });
      return res.status(201).json({
        session: dependencies.buildSessionSummary(sessionId),
        proposal: result.proposal,
      });
    } catch (error) {
      return res.status(400).json({
        code: "proposal_generation_failed",
        message: error instanceof Error ? error.message : "DAG proposal generation failed.",
      });
    }
  });

  app.get("/api/sessions/:sessionId/dag-proposals", (req: Request, res: Response) => {
    const sessionId = dependencies.getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }
    const session = getSession(sessionId);
    if (!session) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }

    const items = listSessionDagProposals(sessionId).map((proposal) => ({
      proposal_id: proposal.proposal_id,
      session_id: proposal.session_id,
      mission_id: proposal.mission_id,
      status: proposal.status,
      title: proposal.title,
      summary: proposal.summary,
      source_revision: proposal.source_revision,
      source_option: proposal.source_option,
      created_at: proposal.created_at,
      updated_at: proposal.updated_at,
    }));

    return res.json({
      items,
      confirmed_proposal_id: session.confirmed_proposal_id,
    });
  });

  app.get("/api/sessions/:sessionId/dag-proposals/:proposalId", (req: Request, res: Response) => {
    const sessionId = dependencies.getSingleParam(req.params.sessionId);
    const proposalId = dependencies.getSingleParam(req.params.proposalId);
    if (!sessionId || !proposalId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId and proposalId are required.",
      });
    }
    const session = getSession(sessionId);
    if (!session) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }
    const storedProposal = getDagProposal(sessionId, proposalId);
    if (!storedProposal) {
      return res.status(404).json({
        code: "proposal_not_found",
        message: "DAG proposal not found.",
      });
    }
    let proposal: DagProposalRecord;
    try {
      proposal = upgradeLegacyDagProposal(storedProposal);
      if (!storedProposal.dag_definition || !storedProposal.orchestration_decision) {
        updateDagProposal(sessionId, proposalId, () => proposal);
      }
    } catch (error) {
      return res.status(409).json({
        code: (error as { code?: string })?.code || "dag_proposal_upgrade_failed",
        message: error instanceof Error ? error.message : "DAG proposal upgrade failed.",
      });
    }
    const refreshed = refreshDagProposalCapabilityPlan({
      proposal,
      workspaceId: session.workspace_id || "default",
      availableToolNames: getConversationCapabilityToolNames(session.workspace_id || "default"),
    });
    return res.json({ proposal: refreshed.proposal, capability_plan: refreshed.plan });
  });

  app.patch("/api/sessions/:sessionId/dag-proposals/:proposalId/assignments", (req: Request, res: Response) => {
    const sessionId = dependencies.getSingleParam(req.params.sessionId);
    const proposalId = dependencies.getSingleParam(req.params.proposalId);
    if (!sessionId || !proposalId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId and proposalId are required.",
      });
    }
    if (!dependencies.isUpdateDagProposalAssignmentsBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "assignments must be an array of valid proposal assignments.",
      });
    }
    const session = getSession(sessionId);
    if (!session) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }
    try {
      const routeCheck = assertTaskExecutionRouteAllowsOrchestration(session, "editing DAG proposal assignments");
      if (routeCheck.upgraded_from_direct) saveSession(session);
    } catch (error) {
      return res.status(403).json({
        code: "single_agent_route_enforced",
        message: error instanceof Error ? error.message : "Main Agent only blocks DAG proposal assignment edits.",
      });
    }
    const currentProposal = getDagProposal(sessionId, proposalId);
    if (!currentProposal) {
      return res.status(404).json({ code: "proposal_not_found", message: "DAG proposal not found." });
    }
    if (currentProposal.status !== "draft" && currentProposal.status !== "review_ready") {
      return res.status(409).json({
        code: "proposal_locked",
        message: "Confirmed, rejected, and superseded proposals are immutable. Create a revised proposal instead.",
      });
    }
    const normalizedAssignments = req.body.assignments.map(dependencies.normalizeDagProposalAssignment);
    const rebaselineNodeIds = new Set<string>();
    const proposal = updateDagProposal(sessionId, proposalId, (current) => {
      const previousByNode = new Map(current.assignments.map((item) => [item.node_id, item]));
      const sanitizedAssignments = normalizedAssignments.map((assignment) => {
        const previous = previousByNode.get(assignment.node_id);
        const targetChanged = !previous
          || previous.agent_id !== assignment.agent_id
          || previous.provider !== assignment.provider
          || previous.model !== assignment.model
          || JSON.stringify(previous.model_requirement || null) !== JSON.stringify(assignment.model_requirement || null)
          || previous.metadata?.agent_version !== assignment.metadata?.agent_version;
        if (!targetChanged) return assignment;
        rebaselineNodeIds.add(assignment.node_id);
        return { ...assignment, resolved_route: null };
      });
      const byNode = new Map(sanitizedAssignments.map((assignment) => [assignment.node_id, assignment]));
      const dagDefinition = current.dag_definition ? normalizeDagDefinition({
        ...current.dag_definition,
        revision: current.dag_definition.revision + 1,
        nodes: current.dag_definition.nodes.map((node) => {
          const assignment = byNode.get(node.node_id);
          if (!assignment) return node;
          const contract = (value: string | null): Record<string, unknown> => {
            if (!value) return {};
            try {
              const parsed = JSON.parse(value) as unknown;
              return isPlainObject(parsed) ? parsed : { description: value };
            } catch {
              return { description: value };
            }
          };
          const modelRequirement = modelRequirementForAssignmentEdit({
            node,
            incoming: assignment,
            previous: previousByNode.get(node.node_id),
          });
          const nextNode = {
            ...node,
            agent_selector: node.agent_selector ? {
              ...node.agent_selector,
              agent_id: assignment.agent_id,
              role: typeof assignment.metadata.role === "string" ? assignment.metadata.role as typeof node.agent_selector.role : node.agent_selector.role,
            } : null,
            allowed_tools: assignment.allowed_tools,
            allowed_skills: assignment.allowed_skills,
            input_contract: contract(assignment.input_context),
            output_contract: contract(assignment.output_contract),
            metadata: {
              ...node.metadata,
              allowed_tools_explicit: assignment.metadata.allowed_tools_explicit === true,
            },
          };
          if (modelRequirement) nextNode.model_requirement = modelRequirement;
          else delete nextNode.model_requirement;
          return nextNode;
        }),
      }, { allowUnassignedAgentSelectors: true }) : null;
      const { last_confirmation_error: _lastConfirmationError, ...metadata } = current.metadata;
      return { ...current, assignments: sanitizedAssignments, dag_definition: dagDefinition, metadata };
    });
    if (!proposal) {
      return res.status(404).json({
        code: "proposal_not_found",
        message: "DAG proposal not found.",
      });
    }
    const refreshed = refreshDagProposalCapabilityPlan({
      proposal,
      workspaceId: session.workspace_id || "default",
      availableToolNames: getConversationCapabilityToolNames(session.workspace_id || "default"),
      rebaseline: rebaselineNodeIds,
    });
    return res.json({ proposal: refreshed.proposal, capability_plan: refreshed.plan });
  });
}
