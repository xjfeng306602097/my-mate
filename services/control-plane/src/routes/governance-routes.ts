import type { Express, Request, Response } from "express";
import {
  applyGovernanceChange,
  createGovernanceChange,
  decideGovernanceChange,
  getGovernanceChange,
  getGovernancePolicy,
  listGovernanceChanges,
  updateGovernancePolicy,
} from "../governance-store.js";
import type {
  CreateGovernanceChangeRequest,
  GovernanceDecisionRequest,
} from "../types.js";

export interface GovernanceRouteDependencies {
  getSingleParam(value: unknown): string | null;
  isPlainObject(value: unknown): boolean;
}

function sendGovernanceError(res: Response, error: unknown): Response {
  const message = error instanceof Error ? error.message : "Governance operation failed.";
  if (message === "GOVERNANCE_CHANGE_NOT_FOUND" || message === "GOVERNANCE_RESOURCE_NOT_FOUND") {
    return res.status(404).json({ code: "not_found", message });
  }
  if (
    message === "GOVERNANCE_CHANGE_NOT_PENDING" ||
    message === "GOVERNANCE_CHANGE_NOT_APPROVED" ||
    message === "GOVERNANCE_SELF_APPROVAL_FORBIDDEN" ||
    message === "GOVERNANCE_DUPLICATE_DECISION"
  ) {
    return res.status(409).json({ code: message.toLowerCase(), message });
  }
  return res.status(400).json({ code: "invalid_governance_request", message });
}

/** Registers governance policy and change approval routes. */
export function registerGovernanceRoutes(
  app: Express,
  dependencies: GovernanceRouteDependencies,
): void {
  app.get("/api/governance/policy", (_req: Request, res: Response) => {
    return res.json(getGovernancePolicy());
  });

  app.post("/api/governance/policy", (req: Request, res: Response) => {
    try {
      return res.json(updateGovernancePolicy(req.body || {}));
    } catch (error) {
      return sendGovernanceError(res, error);
    }
  });

  app.get("/api/governance/changes", (req: Request, res: Response) => {
    const status = dependencies.getSingleParam(req.query.status as string | string[] | undefined);
    const action = dependencies.getSingleParam(req.query.action as string | string[] | undefined);
    const limitRaw = dependencies.getSingleParam(req.query.limit as string | string[] | undefined);
    const limit = limitRaw ? Number(limitRaw) : undefined;
    return res.json({
      items: listGovernanceChanges({
        status: status || undefined,
        action: action || undefined,
        limit,
      }),
      policy: getGovernancePolicy(),
    });
  });

  app.post("/api/governance/changes", (req: Request, res: Response) => {
    const body = req.body as Partial<CreateGovernanceChangeRequest>;
    if (
      typeof body.action !== "string" ||
      typeof body.resource_id !== "string" ||
      typeof body.reason !== "string" ||
      (body.payload !== undefined && !dependencies.isPlainObject(body.payload))
    ) {
      return res.status(400).json({
        code: "invalid_request",
        message: "action, resource_id, and reason are required; payload must be an object.",
      });
    }
    try {
      return res.status(201).json(createGovernanceChange(body as CreateGovernanceChangeRequest));
    } catch (error) {
      return sendGovernanceError(res, error);
    }
  });

  app.get("/api/governance/changes/:changeId", (req: Request, res: Response) => {
    const changeId = dependencies.getSingleParam(req.params.changeId);
    if (!changeId) {
      return res.status(400).json({ code: "invalid_request", message: "changeId is required." });
    }
    const change = getGovernanceChange(changeId);
    return change
      ? res.json(change)
      : res.status(404).json({ code: "not_found", message: "Governance change not found." });
  });

  for (const [decision, status] of [["approve", "approved"], ["reject", "rejected"]] as const) {
    app.post(`/api/governance/changes/:changeId/${decision}`, (req: Request, res: Response) => {
      const changeId = dependencies.getSingleParam(req.params.changeId);
      if (!changeId) {
        return res.status(400).json({ code: "invalid_request", message: "changeId is required." });
      }
      try {
        return res.json(decideGovernanceChange(
          changeId,
          status,
          (dependencies.isPlainObject(req.body) ? req.body : {}) as GovernanceDecisionRequest,
        ));
      } catch (error) {
        return sendGovernanceError(res, error);
      }
    });
  }

  app.post("/api/governance/changes/:changeId/apply", (req: Request, res: Response) => {
    const changeId = dependencies.getSingleParam(req.params.changeId);
    if (!changeId) {
      return res.status(400).json({ code: "invalid_request", message: "changeId is required." });
    }
    try {
      const change = applyGovernanceChange(changeId);
      return change.status === "conflicted" ? res.status(409).json(change) : res.json(change);
    } catch (error) {
      return sendGovernanceError(res, error);
    }
  });
}
