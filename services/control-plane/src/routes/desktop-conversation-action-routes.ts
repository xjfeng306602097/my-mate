import type { Express, Request, Response } from "express";
import { isPlainObject } from "../utils.js";
import { getCapabilityRegistry } from "../capability-registry.js";
import { getConversationAction, completeConversationAction, markConversationActionApproved } from "../conversation-action-store.js";
import { storeToolImageEvidence } from "../conversation-image-evidence.js";

export function registerDesktopConversationActionRoutes(app: Express, dependencies: {
  getSingleParam(value: unknown): string | null;
  isDesktopAuthorized(req: Request): boolean;
}): void {
  const { getSingleParam, isDesktopAuthorized } = dependencies;
  app.get("/api/internal/desktop/sessions/:sessionId/conversation-actions/:actionId", (req: Request, res: Response) => {
    if (!isDesktopAuthorized(req)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const action = getConversationAction(getSingleParam(req.params.sessionId) || "", getSingleParam(req.params.actionId) || "");
    const capability = action ? getCapabilityRegistry().getCapability(action.tool_name) : null;
    if (!action || !capability || !capability.enabled || capability.executor !== "desktop" || action.executor !== "desktop") {
      return res.status(404).json({ code: "not_found", message: "Desktop capability Action not found." });
    }
    if (!["running", "pending_approval"].includes(action.status)) {
      return res.status(409).json({ code: "conversation_action_not_pending", message: "Desktop Action is no longer active." });
    }
    return res.json({ action_id: action.action_id, tool_name: action.tool_name, status: action.status, risk_level: capability.risk_level, arguments: action.arguments });
  });

  app.post(
    "/api/internal/desktop/sessions/:sessionId/conversation-actions/:actionId/result",
    (req: Request, res: Response) => {
      if (!isDesktopAuthorized(req)) {
        return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
      }
      const sessionId = getSingleParam(req.params.sessionId) || "";
      const actionId = getSingleParam(req.params.actionId) || "";
      const action = getConversationAction(sessionId, actionId);
      if (!action) {
        return res.status(404).json({ code: "not_found", message: "Conversation Action not found." });
      }
      if (!["running", "pending_approval"].includes(action.status)) {
        return res.status(409).json({
          code: "conversation_action_not_pending",
          message: "Conversation Action is not waiting for a Desktop result.",
        });
      }
      const body = isPlainObject(req.body) ? req.body : {};
      if (body.status === "approved") {
        if (
          action.status !== "pending_approval" ||
          !["mcp", "runtime-worker"].includes(action.executor) ||
          body.capability_id !== action.tool_name
        ) {
          return res.status(400).json({
            code: "desktop_capability_approval_invalid",
            message: "Desktop approval does not match the pending capability Action.",
          });
        }
        const approved = markConversationActionApproved(action);
        return res.json({ action_id: approved.action_id, status: "approved" });
      }
      const status = body.status === "succeeded" ? "succeeded" : body.status === "failed" ? "failed" : null;
      if (!status) {
        return res.status(400).json({ code: "invalid_request", message: "A terminal Desktop result is required." });
      }
      if (action.tool_name !== "desktop_application_open") {
        const capability = getCapabilityRegistry().getCapability(action.tool_name);
        const capabilityExecutor = action.executor === "runtime-worker" ? "worker" : action.executor;
        if (
          (!(["desktop", "browser"] as string[]).includes(action.executor) &&
            !(status === "failed" && ["mcp", "runtime-worker"].includes(action.executor))) ||
          (capability !== null && (
            capability.kind !== "tool" ||
            capability.executor !== capabilityExecutor
          )) ||
          body.capability_id !== action.tool_name ||
          !isPlainObject(body.result)
        ) {
          return res.status(400).json({
            code: "desktop_capability_result_invalid",
            message: "Desktop capability result does not match the registered Conversation Action.",
          });
        }
        const errorCode = status === "failed" && typeof body.code === "string" && body.code.trim()
          ? body.code.trim().slice(0, 80)
          : status === "failed"
            ? "desktop_capability_failed"
            : null;
        let imageEvidence: Record<string, unknown>[] | undefined;
        if (body.screenshot_image !== undefined) {
          if (action.tool_name !== "browser_screenshot" || action.executor !== "browser" || status !== "succeeded" ||
            !isPlainObject(body.screenshot_image) || body.result.mime_type !== "image/png" ||
            typeof body.result.sha256 !== "string") {
            return res.status(400).json({ code: "desktop_screenshot_invalid", message: "Screenshot payload does not match the browser Action." });
          }
          try {
            imageEvidence = [storeToolImageEvidence({ sessionId, data: body.screenshot_image.data, mimeType: body.result.mime_type,
              expectedSha256: body.result.sha256, source: "desktop-browser", label: `Browser screenshot: ${action.action_id}`,
              metadata: { action_id: action.action_id } })];
          } catch {
            return res.status(400).json({ code: "desktop_screenshot_invalid", message: "Screenshot bytes or digest are invalid." });
          }
        }
        const result = {
          ...body.result,
          ...(imageEvidence ? { image_evidence: imageEvidence } : {}),
          ok: status === "succeeded",
          ...(errorCode ? { code: errorCode } : {}),
          desktop_attested: true,
          capability_id: action.tool_name,
        };
        const completed = completeConversationAction({ action, result, errorCode });
        return res.json({ action_id: completed.action_id, status: completed.status });
      }
      const applicationName = typeof body.application_name === "string" && body.application_name.trim()
        ? body.application_name.trim().slice(0, 120)
        : "Desktop application";
      const errorCode = status === "failed" && typeof body.code === "string" && body.code.trim()
        ? body.code.trim().slice(0, 80)
        : status === "failed"
          ? "desktop_application_open_failed"
          : null;
      const message = typeof body.message === "string" && body.message.trim()
        ? body.message.trim().slice(0, 500)
        : status === "succeeded"
          ? `${applicationName} was opened after Desktop confirmation.`
          : `${applicationName} was not opened.`;
      const result = status === "succeeded"
        ? { ok: true, application_name: applicationName, message, desktop_attested: true }
        : { ok: false, code: errorCode, application_name: applicationName, message, desktop_attested: true };
      const completed = completeConversationAction({ action, result, errorCode });
      return res.json({
        action_id: completed.action_id,
        status: completed.status,
      });
    },
  );

}
