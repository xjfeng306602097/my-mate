import type { Express, Request, Response } from "express";
import { getActiveWorkspaceId } from "../request-security.js";
import { isPlainObject } from "../utils.js";
import { promoteDagToTemplateDraft, TemplatePromotionError } from "../template-promotion.js";
import { governanceApprovalRequired } from "../governance-store.js";
import { getTemplate, publishTemplate } from "../template-store.js";
import { getTemplateReuseStats } from "../template-reuse-stats.js";

export function registerTemplatePromotionRoutes(app: Express): void {
  app.post("/api/templates/promote", (req: Request, res: Response) => {
    const body = isPlainObject(req.body) ? req.body : {};
    const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
    const dagId = text(body.dag_id);
    if (!dagId) {
      return res.status(400).json({ code: "invalid_request", message: "dag_id is required." });
    }
    try {
      const template = promoteDagToTemplateDraft({
        workspaceId: getActiveWorkspaceId() || "default",
        dagId,
        name: text(body.name),
        description: text(body.description),
        templateId: text(body.template_id),
      });
      // A saved flow is usable at once. Publishing is skipped, never bypassed,
      // when the Workspace requires an approved proposal for it.
      if (body.publish === false) return res.status(201).json({ ...template, publish_status: "draft_requested" });
      if (governanceApprovalRequired("template.publish")) {
        return res.status(201).json({ ...template, publish_status: "governance_required" });
      }
      return res.status(201).json({ ...publishTemplate(template.template_id), publish_status: "published" });
    } catch (error) {
      if (error instanceof TemplatePromotionError) {
        const status = error.code === "dag_not_found" ? 404 : 409;
        return res.status(status).json({ code: error.code, message: error.message });
      }
      if (error instanceof Error && error.message === "TEMPLATE_EXISTS") {
        return res.status(409).json({ code: "template_exists", message: "Template already exists." });
      }
      return res.status(422).json({
        code: "invalid_template_promotion",
        message: error instanceof Error ? error.message : "Template promotion failed.",
      });
    }
  });

  app.get("/api/templates/:templateId/reuse-stats", (req: Request, res: Response) => {
    const templateId = typeof req.params.templateId === "string" ? req.params.templateId : "";
    if (!templateId) {
      return res.status(400).json({ code: "invalid_request", message: "templateId is required." });
    }
    if (!getTemplate(templateId)) {
      return res.status(404).json({ code: "not_found", message: "Template not found." });
    }
    return res.json(getTemplateReuseStats(getActiveWorkspaceId() || "default", templateId));
  });
}
