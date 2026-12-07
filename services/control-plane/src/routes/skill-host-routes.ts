import { getRequestAuthContext } from "../request-security.js";
import { createHash } from "node:crypto";
import { isPlainObject } from "../utils.js";
import { recordSkillEvaluation } from "../skill-platform-store.js";
import { getSkillHost, skillPermissionApprovalOptions } from "../skill-host.js";
import { syncSkillLockfile, getSkillWorkspaceProfile, updateSkillWorkspaceProfile, getSkillLockfile, listSkillCatalogSources, upsertSkillCatalogSource, listSkillEvaluations } from "../skill-platform-store.js";
import { scanSkillPackage } from "../skill-marketplace.js";
import { isRemoteSkillCatalog, readRemoteSkillCatalog, validateRemoteSkillCatalog, withRemoteSkillPackage } from "../skill-remote-catalog.js";
import type { safeWebRequest } from "../web-network.js";
import { slugify } from "../utils.js";
import { upsertSkill } from "../registry-store.js";
import fs from "node:fs";
import path from "node:path";
import { inspectHermesSkill } from "../skill-hermes-compat.js";
import { getSingleParam, rejectGovernanceProtectedMutation } from "../app-helpers/request-helpers.js";
import type { Express, Request, Response } from "express";

const catalogScopePrefix = (workspaceId: string) => `remote:${createHash("sha256").update(workspaceId).digest("hex")}:`;

function accessibleCatalogs(workspaceId: string) {
  const prefix = catalogScopePrefix(workspaceId);
  return listSkillCatalogSources().filter(source => isRemoteSkillCatalog(source)
    ? source.source_id.startsWith(prefix)
    : !source.source_id.startsWith("remote:"));
}

export interface SkillHostRoutesDependencies {
  remoteRequest?: typeof safeWebRequest;
}

export function registerSkillHostRoutes(app: Express, dependencies: SkillHostRoutesDependencies): void {

  app.get("/api/skill-host/packages", (req: Request, res: Response) => {
    const context = getRequestAuthContext();
    const workspaceId = typeof req.query.workspace_id === "string" ? req.query.workspace_id : context?.selected_workspace.workspace_id;
    if (!workspaceId || (context && context.selected_workspace.workspace_id !== workspaceId)) {
      return res.status(404).json({ code: "workspace_not_found", message: "Workspace not found." });
    }
    const items = getSkillHost().listPackages(workspaceId);
    syncSkillLockfile(workspaceId, items);
    return res.json({ items });
  });

  app.get("/api/skill-host/packages/:skillId", (req: Request, res: Response) => {
    const context = getRequestAuthContext();
    const workspaceId = typeof req.query.workspace_id === "string" ? req.query.workspace_id : context?.selected_workspace.workspace_id;
    const skillId = getSingleParam(req.params.skillId);
    const item = workspaceId && skillId ? getSkillHost().getPackage(workspaceId, skillId) : null;
    if (!item || (context && context.selected_workspace.workspace_id !== workspaceId)) return res.status(404).json({ code: "skill_not_found", message: "Skill package not found." });
    return res.json(item);
  });

  app.post("/api/skill-host/reload", (_req: Request, res: Response) => {
    const context = getRequestAuthContext();
    getSkillHost().discover();
    return res.json({ items: getSkillHost().listPackages(context?.selected_workspace.workspace_id || "default") });
  });

  app.post("/api/skill-host/install", (req: Request, res: Response) => {
    const context = getRequestAuthContext();
    const workspaceId = typeof req.body?.workspace_id === "string" ? req.body.workspace_id.trim() : context?.selected_workspace.workspace_id;
    const sourcePath = typeof req.body?.source_path === "string" ? req.body.source_path.trim() : "";
    if (!workspaceId || !sourcePath || (context && context.selected_workspace.workspace_id !== workspaceId)) return res.status(400).json({ code: "invalid_request", message: "workspace_id and source_path are required." });
    try {
      const scan = scanSkillPackage(sourcePath);
      if (!scan.installable) return res.status(422).json({ code: "skill_scan_blocked", message: "Skill package did not pass quarantine scanning.", scan });
      const permissionDelta = getSkillHost().installPermissionDelta(workspaceId, sourcePath);
      if (permissionDelta.requires_review && req.body?.approve_permission_delta !== true) {
        return res.status(409).json({ code: "skill_permission_delta_review_required", message: "Skill upgrade adds permissions or executable surface.", scan, permission_delta: permissionDelta });
      }
      return res.status(201).json({ item: getSkillHost().install(workspaceId, sourcePath, { ...skillPermissionApprovalOptions(req.body, context?.principal.principal_id), expectedPackageDigest: req.body?.expected_package_digest as string | undefined }), scan, permission_delta: permissionDelta });
    }
    catch (error) { return res.status(400).json({ code: "skill_install_failed", message: error instanceof Error ? error.message : "Skill installation failed." }); }
  });

  app.post("/api/skill-host/procedures", (req: Request, res: Response) => {
    if (rejectGovernanceProtectedMutation(res, "skill.upsert")) return;
    const workspaceId = getRequestAuthContext()?.selected_workspace.workspace_id || "default";
    const body = isPlainObject(req.body) ? req.body : {};
    const id = typeof body.id === "string" ? slugify(body.id) : "";
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const description = typeof body.description === "string" ? body.description.trim() : "";
    const instructions = typeof body.instructions === "string" ? body.instructions.trim() : "";
    if (!id || !name || !description || !instructions) {
      return res.status(400).json({ code: "invalid_request", message: "Procedure Skill id, name, description, and instructions are required." });
    }
    try {
      const item = getSkillHost().createProcedure(workspaceId, {
        id,
        name,
        description,
        instructions,
        activationKeywords: Array.isArray(body.activation_keywords)
          ? body.activation_keywords.filter((item): item is string => typeof item === "string")
          : [],
        activationPolicy: body.activation_policy === "advisory" ? "advisory" : "explicit_only",
        inputSchema: isPlainObject(body.input_schema) ? body.input_schema : {},
        outputContract: isPlainObject(body.output_contract) ? body.output_contract : {},
        sourceSessionId: typeof body.source_session_id === "string" ? body.source_session_id : null,
        version: typeof body.version === "string" ? body.version : null,
      });
      const registrySkill = upsertSkill({
        skill_id: item.skill_id,
        name: item.name,
        description: item.description,
        category: item.category,
        allowed_tools: item.allowed_tools,
        input_schema: item.input_schema,
        output_contract: item.output_contract,
        tags: ["procedure", item.activation_policy],
        status: "active",
        metadata: {
          executable_package: true,
          package_version: item.version,
          procedure_skill: true,
          source_session_id: typeof body.source_session_id === "string" ? body.source_session_id : null,
        },
      });
      syncSkillLockfile(workspaceId, getSkillHost().listPackages(workspaceId));
      return res.status(201).json({ item, registry_skill: registrySkill });
    } catch (error) {
      const code = error instanceof Error ? error.message : "procedure_skill_creation_failed";
      const conflict = code === "SKILL_ID_CONFLICT" || code === "PROCEDURE_SKILL_VERSION_INVALID";
      return res.status(conflict ? 409 : 400).json({
        code: code.toLocaleLowerCase(),
        message: code === "SKILL_ID_CONFLICT"
          ? "That Skill id belongs to a non-Procedure package. Choose another id."
          : code === "PROCEDURE_SKILL_VERSION_INVALID"
            ? "The Procedure Skill version must advance."
            : "Procedure Skill creation failed validation.",
      });
    }
  });

  for (const enabled of [true, false]) {
    app.post(`/api/skill-host/packages/:skillId/${enabled ? "enable" : "disable"}`, (req: Request, res: Response) => {
      const context = getRequestAuthContext();
      const workspaceId = typeof req.body?.workspace_id === "string" ? req.body.workspace_id.trim() : context?.selected_workspace.workspace_id;
      const skillId = getSingleParam(req.params.skillId);
      if (!workspaceId || !skillId || (context && context.selected_workspace.workspace_id !== workspaceId)) return res.status(400).json({ code: "invalid_request", message: "A valid workspace and skill are required." });
      try { return res.json({ item: getSkillHost().setEnabled(workspaceId, skillId, enabled, skillPermissionApprovalOptions(req.body, context?.principal.principal_id)) }); }
      catch (error) { return res.status(404).json({ code: "skill_update_failed", message: error instanceof Error ? error.message : "Skill update failed." }); }
    });
  }

  app.get("/api/skill-host/invocations", (req: Request, res: Response) => {
    const context = getRequestAuthContext();
    const workspaceId = typeof req.query.workspace_id === "string" ? req.query.workspace_id : context?.selected_workspace.workspace_id;
    const sessionId = typeof req.query.session_id === "string" ? req.query.session_id : undefined;
    if (!workspaceId || (context && context.selected_workspace.workspace_id !== workspaceId)) return res.status(404).json({ code: "workspace_not_found", message: "Workspace not found." });
    return res.json({ items: getSkillHost().listInvocations(workspaceId, sessionId) });
  });

  app.get("/api/skill-host/profile", (_req: Request, res: Response) => {
    const workspaceId = getRequestAuthContext()?.selected_workspace.workspace_id || "default";
    return res.json(getSkillWorkspaceProfile(workspaceId));
  });

  app.put("/api/skill-host/profile", (req: Request, res: Response) => {
    const workspaceId = getRequestAuthContext()?.selected_workspace.workspace_id || "default";
    return res.json(updateSkillWorkspaceProfile(workspaceId, isPlainObject(req.body) ? req.body : {}));
  });

  app.get("/api/skill-host/lockfile", (_req: Request, res: Response) => {
    const workspaceId = getRequestAuthContext()?.selected_workspace.workspace_id || "default";
    return res.json(getSkillLockfile(workspaceId));
  });

  app.post("/api/skill-host/lockfile/sync", (_req: Request, res: Response) => {
    const workspaceId = getRequestAuthContext()?.selected_workspace.workspace_id || "default";
    return res.json(syncSkillLockfile(workspaceId, getSkillHost().listPackages(workspaceId)));
  });

  app.get("/api/skill-host/packages/:skillId/versions", (req: Request, res: Response) => {
    const workspaceId = getRequestAuthContext()?.selected_workspace.workspace_id || "default";
    return res.json({ items: getSkillHost().listVersions(workspaceId, getSingleParam(req.params.skillId) || "") });
  });

  app.post("/api/skill-host/packages/:skillId/rollback", (req: Request, res: Response) => {
    const workspaceId = getRequestAuthContext()?.selected_workspace.workspace_id || "default";
    const version = typeof req.body?.version === "string" ? req.body.version.trim() : "";
    try { return res.json({ item: getSkillHost().rollback(workspaceId, getSingleParam(req.params.skillId) || "", version, skillPermissionApprovalOptions(req.body, getRequestAuthContext()?.principal.principal_id)) }); }
    catch (error) { return res.status(400).json({ code: "skill_rollback_failed", message: error instanceof Error ? error.message : "Skill rollback failed." }); }
  });

  app.get("/api/skill-host/sources", (_req: Request, res: Response) => res.json({
    items: accessibleCatalogs(getRequestAuthContext()?.selected_workspace.workspace_id || "default"),
  }));
  app.post("/api/skill-host/sources", (req: Request, res: Response) => {
    const body = isPlainObject(req.body) ? req.body : {};
    if (typeof body.source_id !== "string" || typeof body.name !== "string" || typeof body.location !== "string" || !["official", "directory", "http", "marketplace", "hermes"].includes(String(body.kind))) {
      return res.status(400).json({ code: "invalid_request", message: "A valid source id, name, kind, and location are required." });
    }
    const source = body as Parameters<typeof upsertSkillCatalogSource>[0];
    try {
      if (isRemoteSkillCatalog(source)) {
        const prefix = catalogScopePrefix(getRequestAuthContext()?.selected_workspace.workspace_id || "default");
        const id = source.source_id.startsWith(prefix) ? source.source_id.slice(prefix.length) : source.source_id;
        if (!/^[a-zA-Z0-9_-]{1,100}$/u.test(id) || !source.name.trim() || source.name.length > 160 ||
          source.location.length > 2048 || typeof source.public_key !== "string" || source.public_key.length > 8192) {
          throw new Error("A remote catalog requires a bounded name, source ID, HTTPS URL, and public key.");
        }
        validateRemoteSkillCatalog({ ...source, public_key: source.public_key });
        return res.status(201).json(upsertSkillCatalogSource({ ...source, source_id: prefix + id }));
      }
      if (source.source_id.startsWith("remote:")) throw new Error("The remote catalog namespace is reserved.");
      return res.status(201).json(upsertSkillCatalogSource(source));
    } catch (error) {
      return res.status(400).json({ code: "skill_source_invalid", message: error instanceof Error ? error.message : "Invalid Skill source." });
    }
  });

  app.get("/api/skill-host/sources/:sourceId/packages", async (req: Request, res: Response) => {
    const workspaceId = getRequestAuthContext()?.selected_workspace.workspace_id || "default";
    const source = accessibleCatalogs(workspaceId).find(item => item.enabled && item.source_id === getSingleParam(req.params.sourceId));
    if (!source || !isRemoteSkillCatalog(source)) return res.status(404).json({ code: "skill_source_unavailable", message: "Remote Skill source not found." });
    try {
      const items = (await readRemoteSkillCatalog(source, dependencies.remoteRequest)).map(({ id, version, name, digest }) => ({ id, version, name, digest }));
      return res.json({ items });
    } catch (error) {
      return res.status(400).json({ code: "skill_source_unavailable", message: error instanceof Error ? error.message : "Could not read the remote catalog." });
    }
  });

  app.post("/api/skill-host/marketplace/scan", async (req: Request, res: Response) => {
    const workspaceId = getRequestAuthContext()?.selected_workspace.workspace_id || "default";
    const sourcePath = typeof req.body?.source_path === "string" ? req.body.source_path.trim() : "";
    const sourceId = typeof req.body?.source_id === "string" ? req.body.source_id.trim() : "";
    const source = accessibleCatalogs(workspaceId).find((item) => item.enabled && item.source_id === sourceId);
    if (sourceId && !source) return res.status(400).json({ code: "skill_source_unavailable", message: "The selected Skill source is unavailable." });
    if (source && isRemoteSkillCatalog(source)) {
      try {
        return await withRemoteSkillPackage(source, sourcePath, (root, scan) => res.json({
          ...scan, permission_delta: scan.installable ? getSkillHost().installPermissionDelta(workspaceId, root) : null,
        }), dependencies.remoteRequest);
      } catch (error) {
        return res.status(400).json({ code: "skill_scan_failed", message: error instanceof Error ? error.message : "Skill scan failed." });
      }
    }
    if (source) {
      try {
        const sourceRoot = fs.realpathSync(path.resolve(source.location));
        const packageRoot = fs.realpathSync(path.resolve(sourcePath));
        const relative = path.relative(sourceRoot, packageRoot);
        if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error();
      } catch {
        return res.status(400).json({ code: "skill_source_path_mismatch", message: "The package path is outside the selected local Skill source." });
      }
    }
    try { return res.json({
      ...scanSkillPackage(sourcePath, source?.public_key),
      permission_delta: getSkillHost().installPermissionDelta(workspaceId, sourcePath),
    }); }
    catch (error) { return res.status(400).json({ code: "skill_scan_failed", message: error instanceof Error ? error.message : "Skill scan failed." }); }
  });

  app.post("/api/skill-host/marketplace/install", async (req: Request, res: Response) => {
    const workspaceId = getRequestAuthContext()?.selected_workspace.workspace_id || "default";
    const sourcePath = typeof req.body?.source_path === "string" ? req.body.source_path.trim() : "";
    const sourceId = typeof req.body?.source_id === "string" ? req.body.source_id.trim() : "";
    const source = accessibleCatalogs(workspaceId).find((item) => item.source_id === sourceId && item.enabled);
    if (!source) return res.status(400).json({ code: "skill_source_unavailable", message: "An enabled Skill source is required." });
    const remote = isRemoteSkillCatalog(source);
    const expectedDigest = typeof req.body?.expected_package_digest === "string" ? req.body.expected_package_digest : undefined;
    const install = (root: string, scan: ReturnType<typeof scanSkillPackage>) => {
      if (remote && !accessibleCatalogs(workspaceId).some(item => item.enabled && item.source_id === sourceId &&
        item.location === source.location && item.public_key === source.public_key)) {
        return res.status(409).json({ code: "skill_source_changed", message: "The remote catalog changed. Refresh and review it again." });
      }
      if (!scan.installable) return res.status(422).json({ code: "skill_scan_blocked", message: "Skill package did not pass quarantine scanning.", scan });
      if (remote && expectedDigest !== scan.package_digest) {
        return res.status(409).json({ code: "skill_package_changed", message: "Scan and review the current package before installing.", scan });
      }
      const permissionDelta = getSkillHost().installPermissionDelta(workspaceId, root);
      if (permissionDelta.requires_review && req.body?.approve_permission_delta !== true) {
        return res.status(409).json({ code: "skill_permission_delta_review_required", message: "Skill upgrade adds permissions or executable surface.", scan, permission_delta: permissionDelta });
      }
      return res.status(201).json({
        item: getSkillHost().install(workspaceId, root, { source: "marketplace", sourceId, ...skillPermissionApprovalOptions(req.body, getRequestAuthContext()?.principal.principal_id), expectedPackageDigest: expectedDigest }),
        scan,
        permission_delta: permissionDelta,
      });
    };
    try {
      if (remote) return await withRemoteSkillPackage(source, sourcePath, install, dependencies.remoteRequest);
      const sourceRoot = fs.realpathSync(path.resolve(source.location));
      const packageRoot = fs.realpathSync(path.resolve(sourcePath));
      const relative = path.relative(sourceRoot, packageRoot);
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        return res.status(400).json({ code: "skill_source_path_mismatch", message: "The package path is outside the selected local Skill source." });
      }
      return install(packageRoot, scanSkillPackage(packageRoot, source.public_key));
    } catch (error) { return res.status(400).json({ code: "skill_marketplace_install_failed", message: error instanceof Error ? error.message : "Skill installation failed." }); }
  });

  app.post("/api/skill-host/hermes/inspect", (req: Request, res: Response) => {
    try { return res.json(inspectHermesSkill(typeof req.body?.source_path === "string" ? req.body.source_path : "")); }
    catch (error) { return res.status(400).json({ code: "hermes_skill_inspection_failed", message: error instanceof Error ? error.message : "Hermes Skill inspection failed." }); }
  });

  app.get("/api/skill-host/evaluations", (req: Request, res: Response) => {
    const workspaceId = getRequestAuthContext()?.selected_workspace.workspace_id || "default";
    return res.json({ items: listSkillEvaluations(workspaceId, typeof req.query.skill_id === "string" ? req.query.skill_id : undefined) });
  });

  app.post("/api/skill-host/evaluations", (req: Request, res: Response) => {
    const workspaceId = getRequestAuthContext()?.selected_workspace.workspace_id || "default";
    const body = isPlainObject(req.body) ? req.body : {};
    if (typeof body.skill_id !== "string" || typeof body.skill_version !== "string" || !["passed", "failed", "partial"].includes(String(body.verdict))) return res.status(400).json({ code: "invalid_request", message: "skill_id, skill_version, and verdict are required." });
    return res.status(201).json(recordSkillEvaluation({
      workspace_id: workspaceId, skill_id: body.skill_id, skill_version: body.skill_version,
      invocation_id: typeof body.invocation_id === "string" ? body.invocation_id : null,
      verdict: body.verdict as "passed" | "failed" | "partial",
      output_contract_passed: body.output_contract_passed === true, tool_policy_passed: body.tool_policy_passed === true,
      latency_ms: typeof body.latency_ms === "number" ? body.latency_ms : null,
      tool_rounds: typeof body.tool_rounds === "number" ? body.tool_rounds : 0,
      error_code: typeof body.error_code === "string" ? body.error_code : null,
    }));
  });
}
