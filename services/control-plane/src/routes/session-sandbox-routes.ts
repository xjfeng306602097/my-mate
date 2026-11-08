import type { Express, Request, Response } from "express";
import path from "node:path";
import { getSession } from "../session-store.js";
import { readConversationSandboxFile, getConversationCodingTransaction, conversationWorkspaceSessionId } from "../conversation-coding-workspace.js";
import { workspaceScopesForSession } from "../conversation-tools.js";

export function registerSessionSandboxRoutes(app: Express, dependencies: {
  getSingleParam(value: unknown): string | null;
}): void {
  const { getSingleParam } = dependencies;
  app.get("/api/sessions/:sessionId/workspace-sandbox-file", (req: Request, res: Response) => {
    const session = getSession(getSingleParam(req.params.sessionId) || "");
    if (!session) return res.status(404).json({ code: "not_found", message: "Session not found." });
    try {
      const relative = typeof req.query.path === "string" ? req.query.path : "";
      const transactionId = typeof req.query.transaction_id === "string" ? req.query.transaction_id : "";
      const { content, sha256 } = readConversationSandboxFile(session, relative, transactionId, workspaceScopesForSession(session));
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (req.query.download === "1") {
        res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(relative))}`);
        return res.type("application/octet-stream").send(content);
      }
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(content);
        if (text.includes("\0")) throw new Error("binary");
      } catch {
        return res.status(415).json({ code: "workspace_file_binary", message: "Download this file to inspect it with its application." });
      }
      return res.json({ workspace_snapshot: true, sandbox_preview: true, content: text, sha256,
        preview_kind: /\.(md|markdown)$/iu.test(relative) ? "markdown" : "text",
        download_uri: `/api/sessions/${encodeURIComponent(session.session_id)}/workspace-sandbox-file?path=${encodeURIComponent(relative)}&transaction_id=${encodeURIComponent(transactionId)}&download=1`,
        artifact: { name: relative, size_bytes: content.length, created_at: getConversationCodingTransaction(conversationWorkspaceSessionId(session))?.updated_at } });
    } catch (error) {
      return res.status(409).json({ code: (error as { code?: string }).code || "workspace_file_unavailable", message: error instanceof Error ? error.message : "Sandbox preview is unavailable." });
    }
  });
}
