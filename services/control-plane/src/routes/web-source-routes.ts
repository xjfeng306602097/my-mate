import type { Express, Request, Response } from "express";
import { getSession } from "../session-store.js";
import { getWebSource, listWebSources, rootSessionFor } from "../web-source-store.js";

export function registerWebSourceRoutes(app: Express, dependencies: {
  getSingleParam(value: unknown): string | null;
}): void {
  const { getSingleParam } = dependencies;
  app.get("/api/sessions/:sessionId/web-sources", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const session = sessionId ? getSession(sessionId) : null;
    if (!session) return res.status(404).json({ code: "not_found", message: "Session not found." });
    const requested = getSingleParam(req.query.usability);
    const usability = ["usable", "login_or_challenge", "empty", "snippet_only"].includes(requested || "")
      ? requested as "usable" | "login_or_challenge" | "empty" | "snippet_only"
      : undefined;
    const sources = listWebSources(rootSessionFor(session), { usability });
    return res.json({ session_id: session.session_id, root_session_id: rootSessionFor(session), count: sources.length, sources });
  });

  app.get("/api/web-sources/:sourceId", (req: Request, res: Response) => {
    const sourceId = getSingleParam(req.params.sourceId) || "";
    const sessionId = getSingleParam(req.query.session_id);
    if (!sessionId) return res.status(400).json({ code: "session_context_required", message: "session_id is required to read a Web source." });
    const session = getSession(sessionId);
    const source = session ? getWebSource(rootSessionFor(session), sourceId) : null;
    if (!source) return res.status(404).json({ code: "not_found", message: "Web source not found." });
    return res.json({ source });
  });

}
