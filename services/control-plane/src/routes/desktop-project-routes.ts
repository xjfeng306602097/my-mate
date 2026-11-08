import type { Express, Request, Response } from "express";
import { archiveLocalProject, publicLocalProject } from "../local-project-store.js";

export function registerDesktopProjectRoutes(app: Express, dependencies: {
  getSingleParam(value: unknown): string | null;
  isDesktopAuthorized(req: Request): boolean;
}): void {
  const { getSingleParam, isDesktopAuthorized } = dependencies;
  app.post("/api/internal/desktop/projects/:projectId/archive", (req: Request, res: Response) => {
    if (!isDesktopAuthorized(req)) {
      return res.status(401).json({ code: "unauthorized", message: "Invalid Desktop bridge token." });
    }
    try {
      const project = archiveLocalProject(getSingleParam(req.params.projectId) || "");
      return res.json({ project: publicLocalProject(project), removed_local_directory: false });
    } catch (error) {
      return res.status(404).json({ code: "not_found", message: error instanceof Error ? error.message : "Local Project not found." });
    }
  });
}
