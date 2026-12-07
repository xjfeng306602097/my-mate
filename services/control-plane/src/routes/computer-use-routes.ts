import type { Express, Request, Response } from "express";
import { AgentDesktopBridge } from "../computer-use-agent-desktop.js";
import { DATA_DIR } from "../config.js";
import { isPlainObject } from "../utils.js";

export interface RegisterComputerUseRoutesDeps {
  bridge?: AgentDesktopBridge;
}

let sharedAgentDesktopBridge: AgentDesktopBridge | null = null;
let sharedAgentDesktopBridgeDataDir: string | null = null;

export function getSharedAgentDesktopBridge(): AgentDesktopBridge {
  const currentDataDir = DATA_DIR;
  if (!sharedAgentDesktopBridge || sharedAgentDesktopBridgeDataDir !== currentDataDir) {
    sharedAgentDesktopBridge = new AgentDesktopBridge({ dataDir: currentDataDir });
    sharedAgentDesktopBridgeDataDir = currentDataDir;
  }
  return sharedAgentDesktopBridge;
}

export function registerComputerUseRoutes(
  app: Express,
  deps: RegisterComputerUseRoutesDeps = {},
): void {
  const resolveBridge = (): AgentDesktopBridge => deps.bridge ?? getSharedAgentDesktopBridge();

  app.get("/api/computer-use/status", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    return res.json(resolveBridge().probeReadiness());
  });

  app.put("/api/computer-use/consent", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    if (!isPlainObject(req.body) || typeof req.body.granted !== "boolean") {
      return res.status(400).json({
        code: "invalid_request",
        message: "Request body must include a boolean 'granted' field.",
      });
    }
    const bridge = resolveBridge();
    bridge.setGlobalConsent(req.body.granted);
    return res.json(bridge.probeReadiness());
  });

  app.post("/api/computer-use/release-lock", (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    if (
      !isPlainObject(req.body) ||
      typeof req.body.session_id !== "string" ||
      req.body.session_id.trim().length === 0
    ) {
      return res.status(400).json({
        code: "invalid_request",
        message: "Request body must include a non-empty string 'session_id' field.",
      });
    }

    const sessionId = req.body.session_id.trim();
    const bridge = resolveBridge();
    const activeLockSessionId = bridge.getActiveLockSessionId();

    if (activeLockSessionId !== null && activeLockSessionId !== sessionId) {
      return res.status(409).json({
        ok: false,
        code: "computer_use_locked_by_other_session",
        message: `Desktop control lock is currently held by session "${activeLockSessionId}".`,
        active_lock_session_id: activeLockSessionId,
        status: bridge.probeReadiness(),
      });
    }

    const released = bridge.releaseLock(sessionId);
    return res.json({
      ok: true,
      released,
      status: bridge.probeReadiness(),
    });
  });
}
