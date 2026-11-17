import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Express, Request, Response } from "express";
import type { BrowserPreviewSessionRecord } from "../types.js";
import { isPlainObject } from "../utils.js";
import { getSession } from "../session-store.js";
import { getActiveSessionWorkspaceBinding, workspaceCapabilityDigest } from "../workspace-binding-store.js";
import { resolvePreviewOwnerSession } from "../preview-owner.js";
import { updateBrowserRuntimeState } from "../browser-runtime-state.js";
import {
  closeBrowserPreview, getBrowserPreview, listBrowserPreviews, listPendingServicePreviews,
  publicBrowserPreview, reconcileBrowserPreviews, registerBrowserPreview, updateBrowserPreviewState,
} from "../browser-preview-store.js";

export function registerDesktopBrowserRoutes(app: Express, dependencies: {
  getSingleParam(value: unknown): string | null;
  isDesktopAuthorized(req: Request): boolean;
}): void {
  const { getSingleParam, isDesktopAuthorized } = dependencies;
  app.post("/api/internal/desktop/sessions/:sessionId/browser-previews", (req: Request, res: Response) => {
    if (!isDesktopAuthorized(req)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const sessionId = getSingleParam(req.params.sessionId) || "";
    const requestingSession = getSession(sessionId);
    if (!requestingSession) return res.status(404).json({ code: "not_found", message: "Task Session not found." });
    const body = isPlainObject(req.body) ? req.body : {};
    if (
      typeof body.preview_session_id !== "string" ||
      typeof body.allowed_origin !== "string" ||
      typeof body.entry_relative_path !== "string" ||
      typeof body.desktop_instance_id !== "string" ||
      typeof body.desktop_runtime_id !== "string" ||
      typeof body.workspace_capability_id !== "string"
    ) {
      return res.status(400).json({ code: "invalid_request", message: "Preview identity, origin, entry path, and Workspace capability are required." });
    }
    try {
      const ownerSession = resolvePreviewOwnerSession(sessionId);
      const binding = getActiveSessionWorkspaceBinding(ownerSession.session_id);
      if (
        !binding ||
        binding.status !== "active" ||
        binding.workspace_id !== (ownerSession.workspace_id || "default") ||
        workspaceCapabilityDigest(body.workspace_capability_id.trim()) !== binding.capability_digest
      ) {
        return res.status(409).json({
          code: "workspace_binding_invalid",
          message: "The Task Workspace Binding no longer authorizes this Preview source.",
        });
      }
      const sourceRoot = fs.realpathSync(path.resolve(binding.root_path));
      const entryRelativePath = body.entry_relative_path.trim();
      if (
        !entryRelativePath ||
        entryRelativePath.includes("\0") ||
        entryRelativePath.includes("%") ||
        entryRelativePath.includes("\\") ||
        path.isAbsolute(entryRelativePath) ||
        path.win32.isAbsolute(entryRelativePath) ||
        /^[A-Za-z]:/u.test(entryRelativePath) ||
        entryRelativePath.startsWith("//") ||
        entryRelativePath.split("/").some((segment) => !segment || segment === "." || segment === ".." || segment.startsWith(".") || segment.includes(":")) ||
        ![".html", ".htm"].includes(path.posix.extname(entryRelativePath).toLowerCase())
      ) throw new Error("BROWSER_PREVIEW_ENTRY_INVALID");
      const entryPath = fs.realpathSync(path.resolve(sourceRoot, ...entryRelativePath.split("/")));
      const sourceRelative = path.relative(sourceRoot, entryPath);
      if (!sourceRelative || path.isAbsolute(sourceRelative) || sourceRelative === ".." || sourceRelative.startsWith(`..${path.sep}`) || !fs.statSync(entryPath).isFile()) {
        throw new Error("BROWSER_PREVIEW_ENTRY_ESCAPE");
      }
      const rootRelativePath = path.posix.dirname(entryRelativePath) || ".";
      const previewRootFingerprint = createHash("sha256")
        .update(binding.binding_id)
        .update("\0")
        .update(binding.root_fingerprint)
        .update("\0")
        .update(rootRelativePath)
        .digest("hex");
      const replacedPreviewSessionIds = listBrowserPreviews(ownerSession.session_id)
        .filter((preview) => preview.preview_session_id !== body.preview_session_id && preview.status !== "closed")
        .map((preview) => preview.preview_session_id);
      const preview = registerBrowserPreview({
        workspaceId: ownerSession.workspace_id || "default",
        sessionId: ownerSession.session_id,
        previewSessionId: body.preview_session_id,
        allowedOrigin: body.allowed_origin,
        entryRelativePath,
        rootRelativePath,
        workspaceBindingId: binding.binding_id,
        previewRootFingerprint,
        desktopInstanceId: typeof body.desktop_instance_id === "string" ? body.desktop_instance_id : undefined,
        desktopRuntimeId: typeof body.desktop_runtime_id === "string" ? body.desktop_runtime_id : undefined,
        workspaceCapabilityId: body.workspace_capability_id,
        status: typeof body.status === "string" ? body.status : undefined,
      });
      return res.status(201).json({
        preview: publicBrowserPreview(preview),
        replaced_preview_session_ids: replacedPreviewSessionIds,
        desktop_preview: {
          workspace_binding_id: preview.workspace_binding_id,
          desktop_runtime_id: preview.desktop_runtime_id,
          state_revision: preview.state_revision,
        },
      });
    } catch (error) {
      return res.status(400).json({ code: "browser_preview_registration_failed", message: error instanceof Error ? error.message : "Preview registration failed." });
    }
  });

  app.post("/api/internal/desktop/browser-previews/reconcile", (req: Request, res: Response) => {
    if (!isDesktopAuthorized(req)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const body = isPlainObject(req.body) ? req.body : {};
    const desktopInstanceId = typeof body.desktop_instance_id === "string" ? body.desktop_instance_id.trim() : "";
    const desktopRuntimeId = typeof body.desktop_runtime_id === "string" ? body.desktop_runtime_id.trim() : "";
    if (!desktopInstanceId || !desktopRuntimeId) {
      return res.status(400).json({ code: "invalid_request", message: "Desktop instance and runtime are required." });
    }
    const livePreviewSessionIds = Array.isArray(body.live_preview_session_ids)
      ? body.live_preview_session_ids.filter((value): value is string => typeof value === "string").slice(0, 200)
      : [];
    const reconciled = reconcileBrowserPreviews({
      desktopInstanceId,
      activeRuntimeId: desktopRuntimeId,
      livePreviewSessionIds,
    });
    updateBrowserRuntimeState(desktopInstanceId, desktopRuntimeId, body.browser_sessions);
    const pendingPreviews = listPendingServicePreviews(desktopInstanceId).map((preview) => ({
      preview_session_id: preview.preview_session_id,
      session_id: preview.session_id,
      workspace_id: preview.workspace_id,
      allowed_origin: preview.allowed_origin,
      workspace_capability_digest: preview.workspace_capability_digest,
      workspace_binding_id: preview.workspace_binding_id,
      state_revision: preview.state_revision,
    }));
    return res.json({
      stale_count: reconciled.stale.length,
      heartbeat_count: reconciled.heartbeated.length,
      close_preview_session_ids: reconciled.closePreviewSessionIds,
      pending_previews: pendingPreviews,
    });
  });

  app.get("/api/internal/desktop/sessions/:sessionId/browser-preview-owner", (req: Request, res: Response) => {
    if (!isDesktopAuthorized(req)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const sessionId = getSingleParam(req.params.sessionId) || "";
    try {
      const owner = resolvePreviewOwnerSession(sessionId);
      return res.json({ owner_session_id: owner.session_id });
    } catch (error) {
      return res.status(409).json({
        code: "preview_owner_invalid",
        message: error instanceof Error ? error.message : "Preview owner could not be resolved.",
      });
    }
  });

  app.post("/api/internal/desktop/sessions/:sessionId/browser-previews/:previewSessionId/close", (req: Request, res: Response) => {
    if (!isDesktopAuthorized(req)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const sessionId = getSingleParam(req.params.sessionId) || "";
    const previewSessionId = getSingleParam(req.params.previewSessionId) || "";
    const body = isPlainObject(req.body) ? req.body : {};
    const preview = closeBrowserPreview(
      sessionId,
      previewSessionId,
      typeof body.close_reason === "string" ? body.close_reason : "desktop_preview_closed",
    );
    if (!preview) return res.status(404).json({ code: "not_found", message: "Preview Session not found." });
    return res.json({ preview: publicBrowserPreview(preview) });
  });

  app.patch("/api/internal/desktop/sessions/:sessionId/browser-previews/:previewSessionId", (req: Request, res: Response) => {
    if (!isDesktopAuthorized(req)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const sessionId = getSingleParam(req.params.sessionId) || "";
    const previewSessionId = getSingleParam(req.params.previewSessionId) || "";
    const body = isPlainObject(req.body) ? req.body : {};
    try {
      if (
        typeof body.expected_revision !== "number" ||
        typeof body.desktop_runtime_id !== "string" ||
        typeof body.workspace_binding_id !== "string" ||
        typeof body.workspace_capability_id !== "string"
      ) {
        return res.status(400).json({ code: "invalid_request", message: "Preview state updates require revision, Desktop runtime, Workspace Binding, and capability." });
      }
      const existing = getBrowserPreview(sessionId, previewSessionId);
      if (!existing) return res.status(404).json({ code: "not_found", message: "Preview Session not found." });
      if (
        (existing.desktop_runtime_id && existing.desktop_runtime_id !== body.desktop_runtime_id.trim()) ||
        existing.workspace_binding_id !== body.workspace_binding_id.trim() ||
        workspaceCapabilityDigest(body.workspace_capability_id.trim()) !== existing.workspace_capability_digest
      ) {
        return res.status(409).json({ code: "browser_preview_attestation_invalid", message: "Preview state attestation no longer matches the active Desktop binding." });
      }
      const preview = updateBrowserPreviewState({
        runtimeState: isPlainObject(body.runtime_state) ? body.runtime_state : undefined,
        sessionId,
        previewSessionId,
        status: typeof body.status === "string" ? body.status as BrowserPreviewSessionRecord["status"] : undefined,
        mounted: typeof body.mounted === "boolean" ? body.mounted : undefined,
        expectedRevision: typeof body.expected_revision === "number" ? body.expected_revision : undefined,
        desktopRuntimeId: typeof body.desktop_runtime_id === "string" ? body.desktop_runtime_id.trim() : undefined,
        consoleErrorCount: typeof body.console_error_count === "number" ? body.console_error_count : undefined,
        consoleWarningCount: typeof body.console_warning_count === "number" ? body.console_warning_count : undefined,
        networkFailureCount: typeof body.network_failure_count === "number" ? body.network_failure_count : undefined,
        viewport: body.viewport === "mobile" ? "mobile" : body.viewport === "desktop" ? "desktop" : undefined,
      });
      if (!preview) return res.status(404).json({ code: "not_found", message: "Preview Session not found." });
      return res.json({ preview: publicBrowserPreview(preview) });
    } catch (error) {
      return res.status(409).json({
        code: "browser_preview_state_conflict",
        message: error instanceof Error ? error.message : "Preview state could not be updated.",
      });
    }
  });

}
