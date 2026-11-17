import { createNextTemplateVersion } from "../template-store.js";
import { getSingleParam } from "../app-helpers/request-helpers.js";
import { isTemplateDeriveBody } from "../app-helpers/conversation-helpers.js";
import { registerGovernanceRoutes } from "./governance-routes.js";
import { isPlainObject } from "../utils.js";
import { listTemplates, assertTemplateDraftBody, createTemplate, importTemplate, getTemplate, exportTemplate, getTemplateLineage, updateTemplateDraft, publishTemplate, archiveTemplate, deriveTemplateDraft, deriveTemplateFromShared } from "../template-store.js";
import type { CreateTemplateRequest, UpdateTemplateRequest, DeriveFromSharedTemplateRequest } from "../types.js";
import { registerTemplatePromotionRoutes } from "./template-promotion-routes.js";
import { validateRunRequestForTemplate } from "../planner.js";
import { dagDefinitionFromWorkflowTemplate } from "../orchestration-protocol.js";
import { rejectGovernanceProtectedMutation } from "../app-helpers/request-helpers.js";
import type { Express, Request, Response } from "express";

export interface TemplateRoutesDependencies {

}

export function registerTemplateRoutes(app: Express, dependencies: TemplateRoutesDependencies): void {
  const {

  } = dependencies;

  registerGovernanceRoutes(app, {
    getSingleParam,
    isPlainObject,
  });

  app.get("/api/templates", (_req: Request, res: Response) => {
    const items = listTemplates().map((template) => ({
      template_id: template.template_id,
      version: template.version,
      name: template.name,
      status: template.status,
      description: template.description,
      workspace_scope: template.workspace_scope,
      input_schema: template.input_schema,
      policy: template.policy,
      metadata: template.metadata,
      node_count: template.nodes.length,
      edge_count: template.edges.length,
    }));
    res.json({ items });
  });

  app.post("/api/templates", (req: Request, res: Response) => {
    const body = req.body;
    if (
      !assertTemplateDraftBody(body) ||
      typeof body.name !== "string" ||
      !body.name.trim() ||
      typeof body.description !== "string" ||
      !body.description.trim() ||
      !isPlainObject(body.input_schema) ||
      !isPlainObject(body.policy) ||
      !Array.isArray(body.nodes) ||
      !Array.isArray(body.edges)
    ) {
      return res.status(400).json({
        code: "invalid_request",
        message: "name, description, input_schema, policy, nodes, and edges are required.",
      });
    }

    try {
      const template = createTemplate(body as CreateTemplateRequest);
      return res.status(201).json({
        template_id: template.template_id,
        version: template.version,
        name: template.name,
        status: template.status,
      });
    } catch (error) {
      if (error instanceof Error && error.message === "TEMPLATE_EXISTS") {
        return res.status(409).json({
          code: "template_exists",
          message: "Template already exists.",
        });
      }

      return res.status(400).json({
        code: "invalid_template",
        message: error instanceof Error ? error.message : "Template creation failed.",
      });
    }
  });

  app.post("/api/templates/import", (req: Request, res: Response) => {
    try {
      const template = importTemplate(isPlainObject(req.body) ? req.body : {});
      return res.status(201).json(template);
    } catch (error) {
      if (error instanceof Error && error.message === "TEMPLATE_EXISTS") {
        return res.status(409).json({ code: "template_exists", message: "Template already exists." });
      }
      return res.status(422).json({
        code: "invalid_template_import",
        message: error instanceof Error ? error.message : "Template import failed.",
      });
    }
  });

  registerTemplatePromotionRoutes(app);

  app.get("/api/templates/:templateId", (req: Request, res: Response) => {
    const templateId = getSingleParam(req.params.templateId);
    if (!templateId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "templateId is required.",
      });
    }

    const template = getTemplate(templateId);
    if (!template) {
      return res.status(404).json({
        code: "not_found",
        message: "Template not found.",
      });
    }

    return res.json(template);
  });

  app.get("/api/templates/:templateId/export", (req: Request, res: Response) => {
    const templateId = getSingleParam(req.params.templateId);
    if (!templateId) {
      return res.status(400).json({ code: "invalid_request", message: "templateId is required." });
    }
    try {
      const exported = exportTemplate(templateId);
      res.setHeader("content-disposition", `attachment; filename=${encodeURIComponent(templateId)}.workflow-template.json`);
      return res.json(exported);
    } catch (error) {
      if (error instanceof Error && error.message === "TEMPLATE_NOT_FOUND") {
        return res.status(404).json({ code: "not_found", message: "Template not found." });
      }
      return res.status(400).json({ code: "template_export_failed", message: error instanceof Error ? error.message : "Template export failed." });
    }
  });

  app.get("/api/templates/:templateId/lineage", (req: Request, res: Response) => {
    const templateId = getSingleParam(req.params.templateId);
    if (!templateId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "templateId is required.",
      });
    }

    const lineage = getTemplateLineage(templateId);
    if (!lineage) {
      return res.status(404).json({
        code: "not_found",
        message: "Template not found.",
      });
    }

    return res.json(lineage);
  });

  app.post("/api/templates/:templateId/test", (req: Request, res: Response) => {
    const templateId = getSingleParam(req.params.templateId);
    if (!templateId) return res.status(400).json({ code: "invalid_request", message: "templateId is required." });
    const template = getTemplate(templateId);
    if (!template) return res.status(404).json({ code: "not_found", message: "Template not found." });
    const mockInput = isPlainObject(req.body?.mock_input) ? req.body.mock_input : {};
    const intent = typeof req.body?.intent === "string" && req.body.intent.trim()
      ? req.body.intent.trim()
      : template.description;
    try {
      const validation = validateRunRequestForTemplate({ intent, template_id: template.template_id, inputs: mockInput }, template);
      const definition = dagDefinitionFromWorkflowTemplate({ template, objective: intent });
      const roots = definition.nodes.filter((node) => !node.depends_on.length).map((node) => node.node_id);
      return res.json({
        mode: "dry_run",
        passed: validation.passed,
        mock_input: mockInput,
        validation,
        compilation: {
          definition_id: definition.definition_id,
          node_count: definition.nodes.length,
          edge_count: definition.edges.length,
          root_nodes: roots,
          execution_started: false,
        },
      });
    } catch (error) {
      return res.json({
        mode: "dry_run",
        passed: false,
        mock_input: mockInput,
        validation: { passed: false, warnings: [error instanceof Error ? error.message : "Workflow compilation failed."], details: [] },
        compilation: { execution_started: false },
      });
    }
  });

  app.put("/api/templates/:templateId", (req: Request, res: Response) => {
    const templateId = getSingleParam(req.params.templateId);
    if (!templateId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "templateId is required.",
      });
    }

    const body = req.body;
    if (!assertTemplateDraftBody(body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "Template draft body is invalid.",
      });
    }

    try {
      const template = updateTemplateDraft(templateId, body as UpdateTemplateRequest);
      return res.json(template);
    } catch (error) {
      if (error instanceof Error && error.message === "TEMPLATE_NOT_FOUND") {
        return res.status(404).json({
          code: "not_found",
          message: "Template not found.",
        });
      }
      if (error instanceof Error && error.message === "TEMPLATE_NOT_DRAFT") {
        return res.status(409).json({
          code: "template_not_draft",
          message: "Only draft templates can be updated.",
        });
      }

      return res.status(400).json({
        code: "invalid_template",
        message: error instanceof Error ? error.message : "Template update failed.",
      });
    }
  });

  app.post("/api/templates/:templateId/publish", (req: Request, res: Response) => {
    const templateId = getSingleParam(req.params.templateId);
    if (!templateId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "templateId is required.",
      });
    }

    try {
      if (rejectGovernanceProtectedMutation(res, "template.publish")) return;
      const template = publishTemplate(templateId);
      return res.json({
        template_id: template.template_id,
        version: template.version,
        status: template.status,
      });
    } catch (error) {
      if (error instanceof Error && error.message === "TEMPLATE_NOT_FOUND") {
        return res.status(404).json({
          code: "not_found",
          message: "Template not found.",
        });
      }
      if (error instanceof Error && error.message === "TEMPLATE_ARCHIVED") {
        return res.status(409).json({
          code: "template_archived",
          message: "Archived templates cannot be published.",
        });
      }

      return res.status(400).json({
        code: "invalid_template",
        message: error instanceof Error ? error.message : "Template publish failed.",
      });
    }
  });

  app.post("/api/templates/:templateId/archive", (req: Request, res: Response) => {
    const templateId = getSingleParam(req.params.templateId);
    if (!templateId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "templateId is required.",
      });
    }

    try {
      if (rejectGovernanceProtectedMutation(res, "template.archive")) return;
      const template = archiveTemplate(templateId);
      return res.json({
        template_id: template.template_id,
        version: template.version,
        status: template.status,
      });
    } catch (error) {
      if (error instanceof Error && error.message === "TEMPLATE_NOT_FOUND") {
        return res.status(404).json({
          code: "not_found",
          message: "Template not found.",
        });
      }
      return res.status(400).json({
        code: "invalid_template",
        message: error instanceof Error ? error.message : "Template archive failed.",
      });
    }
  });

  app.post("/api/templates/:templateId/derive", (req: Request, res: Response) => {
    const templateId = getSingleParam(req.params.templateId);
    if (!templateId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "templateId is required.",
      });
    }
    if (!isTemplateDeriveBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "template_id, name, description, and metadata are optional.",
      });
    }

    try {
      const template = deriveTemplateDraft(templateId, req.body);
      return res.status(201).json(template);
    } catch (error) {
      if (error instanceof Error && error.message === "TEMPLATE_NOT_FOUND") {
        return res.status(404).json({
          code: "not_found",
          message: "Template not found.",
        });
      }
      if (error instanceof Error && error.message === "TEMPLATE_ARCHIVED") {
        return res.status(409).json({
          code: "template_archived",
          message: "Archived templates cannot be derived.",
        });
      }
      if (error instanceof Error && error.message === "TEMPLATE_EXISTS") {
        return res.status(409).json({
          code: "template_exists",
          message: "Template already exists.",
        });
      }
      return res.status(400).json({
        code: "invalid_template",
        message: error instanceof Error ? error.message : "Template derive failed.",
      });
    }
  });

  app.post("/api/templates/derive-from-shared", (req: Request, res: Response) => {
    if (!isPlainObject(req.body) || typeof req.body.share_id !== "string" || !req.body.share_id.trim() || !isTemplateDeriveBody(req.body)) {
      return res.status(400).json({ code: "invalid_request", message: "share_id is required; template_id, name, description, and metadata are optional." });
    }
    try {
      return res.status(201).json(deriveTemplateFromShared(req.body as unknown as DeriveFromSharedTemplateRequest));
    } catch (error) {
      if (error instanceof Error && error.message === "TEMPLATE_SHARE_NOT_FOUND") {
        return res.status(404).json({ code: "template_share_not_found", message: "Shared template was not found or is no longer active." });
      }
      if (error instanceof Error && error.message === "TEMPLATE_SHARE_FORBIDDEN") {
        return res.status(403).json({ code: "template_share_forbidden", message: "The selected Workspace is not an authorized recipient of this shared template." });
      }
      if (error instanceof Error && error.message === "TEMPLATE_SHARE_INVALID") {
        return res.status(422).json({ code: "invalid_shared_template", message: "The shared payload is not a valid Workflow Template export." });
      }
      if (error instanceof Error && error.message === "TEMPLATE_EXISTS") {
        return res.status(409).json({ code: "template_exists", message: "Template already exists." });
      }
      return res.status(422).json({ code: "invalid_template_import", message: error instanceof Error ? error.message : "Shared template derivation failed." });
    }
  });

  app.post("/api/templates/:templateId/new-version", (req: Request, res: Response) => {
    const templateId = getSingleParam(req.params.templateId);
    if (!templateId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "templateId is required.",
      });
    }
    if (!isTemplateDeriveBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "template_id, name, description, and metadata are optional.",
      });
    }

    try {
      const template = createNextTemplateVersion(templateId, req.body);
      return res.status(201).json(template);
    } catch (error) {
      if (error instanceof Error && error.message === "TEMPLATE_NOT_FOUND") {
        return res.status(404).json({
          code: "not_found",
          message: "Template not found.",
        });
      }
      if (error instanceof Error && error.message === "TEMPLATE_NOT_PUBLISHED") {
        return res.status(409).json({
          code: "template_not_published",
          message: "Only published templates can create a next version.",
        });
      }
      if (error instanceof Error && error.message === "TEMPLATE_EXISTS") {
        return res.status(409).json({
          code: "template_exists",
          message: "Template already exists.",
        });
      }
      return res.status(400).json({
        code: "invalid_template",
        message: error instanceof Error ? error.message : "Template new version failed.",
      });
    }
  });
}
