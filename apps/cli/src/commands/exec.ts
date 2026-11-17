import { randomUUID } from "node:crypto";
import { resolve as pathResolve } from "node:path";
import type { ApiClientLike } from "../client.js";
import { ApiError } from "../client.js";
import type { CliConfig } from "../config.js";
import type { CommandIo } from "../output.js";
import {
  EXIT_APPROVAL, EXIT_FAILED, EXIT_OK, EXIT_SIGINT, EXIT_TIMEOUT, EXIT_USAGE,
  extractArtifacts, extractUsage, isNeedsHuman, isPendingApproval, messageText,
  type ConversationEvent, type ExecOutputMode, type ExecSummary,
} from "./exec-events.js";

export interface MinimalWebSocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}
export type WebSocketFactory = (url: string) => MinimalWebSocket;

export interface ExecOptions {
  prompt: string;
  workspace?: string;
  model?: string;
  connection?: string;
  autonomy?: string;
  autoApproveSafe?: boolean;
  timeout?: number;
  output?: string;
  resume?: string;
  maxTurns?: number;
  maxToolCalls?: number;
  cwd?: string;
  quiet?: boolean;
}

export interface ExecDeps {
  config: CliConfig;
  webSocketFactory?: WebSocketFactory;
  /** Emits a signal-like hook; tests call the returned function to simulate SIGINT. */
  onSigint?: (handler: () => void) => () => void;
}

const AUTONOMY = ["review_first", "assisted", "autopilot"];
const OUTPUTS = ["text", "json", "stream-json"];

export function wsUrl(baseUrl: string, sessionId: string): string {
  const url = new URL(`/api/sessions/${encodeURIComponent(sessionId)}/conversation`, `${baseUrl}/`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export function validateExecOptions(options: ExecOptions): string | null {
  if (!options.prompt.trim() && !options.resume) return "A prompt is required (argument, '-' or piped stdin).";
  if (options.autonomy && !AUTONOMY.includes(options.autonomy)) {
    return `--autonomy must be one of ${AUTONOMY.join(", ")}.`;
  }
  if (options.output && !OUTPUTS.includes(options.output)) {
    return `--output must be one of ${OUTPUTS.join(", ")}.`;
  }
  if (options.timeout !== undefined && !(options.timeout > 0)) return "--timeout must be a positive number of seconds.";
  if (options.maxTurns !== undefined && !(options.maxTurns >= 1)) return "--max-turns must be >= 1.";
  if (options.maxToolCalls !== undefined && !(options.maxToolCalls >= 1)) return "--max-tool-calls must be >= 1.";
  return null;
}

export async function readPrompt(
  argument: string | undefined,
  stdin: NodeJS.ReadableStream & { isTTY?: boolean },
): Promise<string> {
  if (argument !== undefined && argument !== "-") return argument;
  if (argument === undefined && stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf-8").trim();
}

export async function executeExec(
  client: ApiClientLike,
  options: ExecOptions,
  io: CommandIo,
  deps: ExecDeps,
): Promise<number> {
  const invalid = validateExecOptions(options);
  if (invalid) {
    io.stderr(invalid);
    return EXIT_USAGE;
  }
  const mode = (options.output || "text") as ExecOutputMode;
  const autonomy = options.autonomy || "assisted";
  const requestId = `cli-exec-${randomUUID()}`;
  let sessionId = options.resume || null;
  try {
    if (!sessionId) {
      const created = await client.post<{ session?: { session_id?: string; id?: string } }>("/api/sessions", {
        title: options.prompt.trim().slice(0, 80),
        created_by: "cli-exec",
        autonomy_mode: autonomy,
        ...(options.connection ? { provider_connection_id: options.connection } : {}),
        ...(options.model ? { model: options.model } : {}),
      });
      sessionId = created.session?.session_id || created.session?.id || null;
    }
  } catch (error) {
    io.stderr(error instanceof ApiError ? `${error.code ? `${error.code}: ` : ""}${error.message}` : String(error));
    return EXIT_FAILED;
  }
  if (!sessionId) {
    io.stderr("Gateway did not return a session id.");
    return EXIT_FAILED;
  }
  if (options.cwd) {
    try {
      await client.post(`/api/sessions/${encodeURIComponent(sessionId)}/headless-workspace`, { path: pathResolve(options.cwd) });
    } catch (error) {
      io.stderr(`Could not bind --cwd: ${error instanceof ApiError ? `${error.code ? `${error.code}: ` : ""}${error.message}` : String(error)}`);
      return EXIT_FAILED;
    }
  }
  return runTurn({ client, options, io, deps, mode, autonomy, requestId, sessionId });
}

interface TurnInput {
  client: ApiClientLike;
  options: ExecOptions; io: CommandIo; deps: ExecDeps; mode: ExecOutputMode;
  autonomy: string; requestId: string; sessionId: string;
}

function runTurn(input: TurnInput): Promise<number> {
  const { client, options, io, deps, mode, autonomy, requestId, sessionId } = input;
  const timeoutMs = (options.timeout ?? 1800) * 1000;
  const factory: WebSocketFactory = deps.webSocketFactory ??
    ((url) => new WebSocket(url) as unknown as MinimalWebSocket);
  const progress = (line: string) => { if (!options.quiet && mode !== "stream-json") io.stderr(line); };

  return new Promise<number>((resolve) => {
    let ws: MinimalWebSocket;
    try {
      ws = factory(wsUrl(deps.config.baseUrl, sessionId));
    } catch (error) {
      io.stderr(error instanceof Error ? error.message : "Could not open conversation socket.");
      resolve(EXIT_FAILED);
      return;
    }
    let streamed = "";
    let done = false;
    const pending: ExecSummary["pending_approvals"] = [];
    const summary = (status: ExecSummary["status"], exit: number, extra: Partial<ExecSummary> = {}): ExecSummary => ({
      conversation_id: sessionId, request_id: requestId, status, exit_code: exit,
      final_message: streamed, error: null, usage: null, artifacts: [], pending_approvals: pending, ...extra,
    });
    const interrupt = () => {
      try { if (ws.readyState === 1) ws.send(JSON.stringify({ type: "conversation.interrupt", request_id: requestId })); } catch { /* closing */ }
    };
    let unhook = () => {};
    const timer = setTimeout(() => finish(summary("timeout", EXIT_TIMEOUT, {
      error: { code: "timeout", message: `No result within ${options.timeout ?? 1800}s.` },
    }), true), timeoutMs);
    const finish = (result: ExecSummary, cancel: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unhook();
      if (cancel) interrupt();
      if (mode === "json") io.stdout(JSON.stringify(result, null, 2));
      else if (mode === "stream-json") io.stdout(JSON.stringify({ type: "summary", ...result }));
      else {
        if (streamed && !streamed.endsWith("\n")) (io.write ?? io.stdout)("\n");
        if (result.error) io.stderr(`${result.error.code}: ${result.error.message}`);
        if (result.pending_approvals.length) {
          io.stderr(`Approval required for: ${result.pending_approvals.map((a) => `${a.tool_name} (${a.risk_level})`).join(", ")}. `
            + "Re-run with --autonomy autopilot or approve in Studio/Desktop; conversation id: " + sessionId);
        }
      }
      setTimeout(() => { try { ws.close(1000, "done"); } catch { /* ignore */ } resolve(result.exit_code); }, cancel ? 50 : 0);
    };
    unhook = deps.onSigint?.(() => finish(summary("interrupted", EXIT_SIGINT, {
      error: { code: "sigint", message: "Interrupted by user." },
    }), true)) ?? (() => {});

    ws.addEventListener("open", () => {
      if (options.autoApproveSafe) {
        ws.send(JSON.stringify({ type: "conversation.attach", headless_approver: true,
          auth: { token: deps.config.apiKey || "", workspace_id: deps.config.workspaceId || "" } }));
      }
      const content = options.prompt.trim();
      ws.send(JSON.stringify({
        type: "conversation.send", request_id: requestId,
        ...(content ? { content } : { content: "", resume_latest_user: true }),
        ...(options.connection ? { provider_connection_id: options.connection } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.maxTurns !== undefined ? { max_tool_rounds: Math.floor(options.maxTurns) } : {}),
        ...(options.maxToolCalls !== undefined ? { max_tool_calls: Math.floor(options.maxToolCalls) } : {}),
        auth: { token: deps.config.apiKey || "", workspace_id: deps.config.workspaceId || "" },
      }));
    });
    ws.addEventListener("error", () => finish(summary("failed", EXIT_FAILED, {
      error: { code: "gateway_unavailable", message: "Conversation socket error." },
    }), false));
    ws.addEventListener("close", () => finish(summary("failed", EXIT_FAILED, {
      error: { code: "connection_closed", message: "Conversation socket closed before a result." },
    }), false));
    ws.addEventListener("message", (message) => {
      let event: ConversationEvent;
      try { event = JSON.parse(String(message.data)) as ConversationEvent; } catch { return; }
      if (typeof event.request_id === "string" && event.request_id !== requestId) return;
      if (mode === "stream-json") io.stdout(JSON.stringify(event));
      handleEvent(event);
    });

    const approvalTolerated = (event: ConversationEvent) =>
      autonomy === "autopilot" ||
      (options.autoApproveSafe === true && (event.risk_level === undefined || ["low", "T0", "T1"].includes(String(event.risk_level))));
    const base = `/api/sessions/${encodeURIComponent(sessionId)}`;
    /** Server-side risk check: only_if_low_risk makes the Control Plane refuse anything it does not classify low-risk. */
    const autoApprove = async (event: ConversationEvent) => {
      const actionId = String(event.action_id);
      try {
        await client.post(`${base}/pending-approvals/${encodeURIComponent(actionId)}/approve`, { only_if_low_risk: true });
        progress(`[approval] auto-approved low-risk action ${actionId}`);
      } catch (error) {
        const code = error instanceof ApiError ? error.code || "approval_denied" : "approval_failed";
        pending.push({ action_id: actionId, tool_name: String(event.capability_id ?? event.tool_name ?? "unknown"),
          risk_level: String(event.risk_level ?? "unknown"), summary: String(event.summary ?? "") });
        finish(summary("approval_required", EXIT_APPROVAL, {
          error: { code, message: error instanceof Error ? error.message : "Approval could not be granted headlessly." },
        }), true);
      }
    };
    const enrichAndFinish = async (result: ExecSummary) => {
      if (!result.usage || !result.artifacts.length) {
        try {
          const extra = await client.get<{ usage?: Record<string, unknown>; artifacts?: unknown[] }>(`${base}/exec-summary`);
          if (!result.usage && extra.usage) result.usage = extra.usage;
          if (!result.artifacts.length && Array.isArray(extra.artifacts)) result.artifacts = extra.artifacts as ExecSummary["artifacts"];
        } catch { /* summary endpoint is best-effort */ }
      }
      finish(result, false);
    };
    const handleEvent = (event: ConversationEvent) => {
      switch (event.type) {
        case "conversation.delta": {
          const delta = String(event.delta ?? "");
          streamed += delta;
          if (mode === "text") (io.write ?? io.stdout)(delta);
          break;
        }
        case "conversation.tool":
          progress(`[tool] ${String(event.tool_name)} ${String(event.status)}: ${String(event.summary ?? "")}`);
          if (isPendingApproval(event) && !approvalTolerated(event)) {
            pending.push({
              action_id: String(event.action_id), tool_name: String(event.tool_name),
              risk_level: String(event.risk_level ?? "unknown"), summary: String(event.summary ?? ""),
            });
            finish(summary("approval_required", EXIT_APPROVAL, {
              error: { code: "approval_required", message: "A human approval is required." },
            }), true);
          }
          break;
        case "conversation.desktop_action":
          if (options.autoApproveSafe && event.action_type === "capability.approve" && typeof event.action_id === "string") {
            void autoApprove(event);
          } else if (isNeedsHuman(event)) {
            finish(summary("approval_required", EXIT_APPROVAL, {
              error: { code: "desktop_action_required", message: "This step needs a Desktop host/human; not available headlessly." },
            }), true);
          }
          break;
        case "conversation.phase": progress(`[${String(event.phase)}] ${String(event.summary ?? "")}`); break;
        case "conversation.completed": {
          const text = messageText(event.assistant_message);
          if (text && !streamed && mode === "text") (io.write ?? io.stdout)(text);
          if (text) streamed = text;
          void enrichAndFinish(summary("completed", EXIT_OK, { usage: extractUsage(event), artifacts: extractArtifacts(event) }));
          break;
        }
        case "conversation.blocked":
          finish(summary("blocked", EXIT_APPROVAL, {
            error: { code: String(event.code ?? "conversation_blocked"), message: String(event.message ?? "Blocked.") },
            usage: extractUsage(event), artifacts: extractArtifacts(event),
          }), false);
          break;
        case "conversation.interrupted":
          finish(summary("interrupted", EXIT_FAILED, {
            error: { code: String(event.code ?? "conversation_interrupted"), message: String(event.message ?? "Interrupted.") },
          }), false);
          break;
        case "conversation.error":
          finish(summary("failed", EXIT_FAILED, {
            error: { code: String(event.code ?? "conversation_failed"), message: String(event.message ?? "Failed.") },
          }), false);
          break;
        default: break;
      }
    };
  });
}
