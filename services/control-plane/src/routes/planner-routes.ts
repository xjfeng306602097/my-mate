import type { Express, Request, Response } from "express";
import {
  generateCandidatePlan,
  generateDagDraft,
  recommendTemplate,
  type PlannerInvocationOptions,
} from "../planner.js";
import type {
  PlannerCandidatePlanRequest,
  PlannerDagDraftRequest,
  PlannerTemplateSelectionRequest,
} from "../types.js";
import { isPlainObject } from "../utils.js";

type PlannerInvocationResolution =
  | { ok: true; value: PlannerInvocationOptions }
  | { ok: false; status: number; message: string };

export interface PlannerRouteDependencies {
  resolveInvocationOptions(body: unknown): PlannerInvocationResolution;
}

/**
 * Registers the public planner HTTP surface.
 *
 * Planner option resolution remains in the application composition root because
 * it selects the active provider connection and its policy context.  Keeping
 * that dependency explicit lets this route family evolve independently without
 * duplicating the composition logic.
 */
export function registerPlannerRoutes(app: Express, dependencies: PlannerRouteDependencies): void {
  app.post("/api/planner/template-selection", async (req: Request, res: Response) => {
    const body = req.body as Partial<PlannerTemplateSelectionRequest>;
    if (typeof body.intent !== "string" || !body.intent.trim()) {
      return res.status(400).json({
        code: "invalid_request",
        message: "intent is required.",
      });
    }

    const plannerOptions = dependencies.resolveInvocationOptions(req.body);
    if (!plannerOptions.ok) {
      return res.status(plannerOptions.status).json({
        code: plannerOptions.status === 404 ? "not_found" : "invalid_request",
        message: plannerOptions.message,
      });
    }

    const recommendation = await recommendTemplate(body.intent.trim(), plannerOptions.value);
    if (!recommendation) {
      return res.status(404).json({
        code: "no_published_templates",
        message: "No published templates are available for planning.",
      });
    }

    return res.json(recommendation);
  });

  app.post("/api/planner/dag-draft", async (req: Request, res: Response) => {
    const body = req.body as Partial<PlannerDagDraftRequest>;
    if (typeof body.intent !== "string" || !body.intent.trim()) {
      return res.status(400).json({
        code: "invalid_request",
        message: "intent is required.",
      });
    }
    if ("template_id" in body && body.template_id !== undefined && typeof body.template_id !== "string") {
      return res.status(400).json({
        code: "invalid_request",
        message: "template_id must be a string when provided.",
      });
    }
    if ("inputs" in body && body.inputs !== undefined && !isPlainObject(body.inputs)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "inputs must be an object when provided.",
      });
    }
    if (
      "max_agent_nodes" in body &&
      body.max_agent_nodes !== undefined &&
      typeof body.max_agent_nodes !== "number"
    ) {
      return res.status(400).json({
        code: "invalid_request",
        message: "max_agent_nodes must be a number when provided.",
      });
    }

    const plannerOptions = dependencies.resolveInvocationOptions(req.body);
    if (!plannerOptions.ok) {
      return res.status(plannerOptions.status).json({
        code: plannerOptions.status === 404 ? "not_found" : "invalid_request",
        message: plannerOptions.message,
      });
    }

    try {
      return res.json(
        await generateDagDraft(
          {
            intent: body.intent.trim(),
            template_id: body.template_id?.trim() || undefined,
            inputs: body.inputs || {},
            max_agent_nodes: body.max_agent_nodes,
          },
          plannerOptions.value,
        ),
      );
    } catch (error) {
      if (error instanceof Error && error.message === "TEMPLATE_NOT_FOUND") {
        return res.status(404).json({
          code: "template_not_found",
          message: "Template not found.",
        });
      }
      if (error instanceof Error && error.message === "TEMPLATE_NOT_PUBLISHED") {
        return res.status(409).json({
          code: "template_not_published",
          message: "Template must be published before it can seed a DAG draft.",
        });
      }

      return res.status(400).json({
        code: "dag_draft_failed",
        message: error instanceof Error ? error.message : "DAG draft generation failed.",
      });
    }
  });

  app.post("/api/planner/candidate-plan", async (req: Request, res: Response) => {
    const body = req.body as Partial<PlannerCandidatePlanRequest>;
    if (
      typeof body.intent !== "string" ||
      !body.intent.trim() ||
      typeof body.template_id !== "string" ||
      !body.template_id.trim() ||
      !isPlainObject(body.inputs) ||
      ("proposal_id" in body && body.proposal_id !== undefined && typeof body.proposal_id !== "string")
    ) {
      return res.status(400).json({
        code: "invalid_request",
        message: "intent, template_id, and inputs are required; proposal_id must be a string when provided.",
      });
    }

    const plannerOptions = dependencies.resolveInvocationOptions(req.body);
    if (!plannerOptions.ok) {
      return res.status(plannerOptions.status).json({
        code: plannerOptions.status === 404 ? "not_found" : "invalid_request",
        message: plannerOptions.message,
      });
    }

    try {
      return res.json(
        await generateCandidatePlan(
          {
            intent: body.intent.trim(),
            template_id: body.template_id.trim(),
            inputs: body.inputs,
          },
          plannerOptions.value,
        ),
      );
    } catch (error) {
      if (error instanceof Error && error.message === "TEMPLATE_NOT_FOUND") {
        return res.status(404).json({
          code: "template_not_found",
          message: "Template not found.",
        });
      }
      if (error instanceof Error && error.message === "TEMPLATE_NOT_PUBLISHED") {
        return res.status(409).json({
          code: "template_not_published",
          message: "Template must be published before it can be planned.",
        });
      }

      return res.status(400).json({
        code: "planning_failed",
        message: error instanceof Error ? error.message : "Candidate planning failed.",
      });
    }
  });
}
