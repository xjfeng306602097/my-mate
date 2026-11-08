import type { Express, Request, Response } from "express";
import { getMcpHost } from "../mcp-host.js";

export function registerDesktopControlRoutes(app: Express, dependencies: {
  isDesktopAuthorized(req: Request): boolean;
}): void {
  app.post("/api/internal/desktop/control", async (req: Request, res: Response) => {
    if (!dependencies.isDesktopAuthorized(req)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    const action = req.body?.action;
    if (action !== "status" && action !== "pause" && action !== "resume") {
      return res.status(400).json({ code: "invalid_request", message: "Desktop action must be status, pause, or resume." });
    }
    try {
      return res.json(await getMcpHost().controlDesktop(action));
    } catch (error) {
      return res.status(409).json({ code: "desktop_control_failed", message: error instanceof Error ? error.message : "Desktop control could not be confirmed." });
    }
  });
}
