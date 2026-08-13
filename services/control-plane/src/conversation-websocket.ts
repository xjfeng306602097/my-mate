import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import {
  appendConversationEvent,
  latestConversationEventSequence,
  listConversationEventPage,
  subscribeConversationEvents,
  type ConversationEventRecord,
} from "./conversation-event-store.js";
import {
  getConversationTurnLease,
  isConversationTurnLeaseActive,
  requestConversationTurnCancellation,
} from "./conversation-turn-lease-store.js";
import type {
  ConversationStreamTurnInput,
  ConversationStreamTurnResult,
} from "./app.js";
import {
  resolveTrustedRequestContext,
  runWithRequestContext,
  type SecurityOptions,
} from "./request-security.js";
import { getSession } from "./session-store.js";
import { getConversationAction } from "./conversation-action-store.js";
import type { ConversationDesktopCapabilityRequest } from "./conversation-tools.js";
import { resolveProviderFirstResponseTimeoutMs } from "./conversation-provider.js";

interface ConversationCommand {
  type: "conversation.send";
  request_id: string;
  content?: string;
  resume_latest_user?: boolean;
  provider_connection_id?: string;
  model?: string;
  target_artifact_id?: string;
}

interface ConversationInterruptCommand {
  type: "conversation.interrupt";
  request_id: string;
}

interface ConversationAttachCommand {
  type: "conversation.attach";
  after_sequence?: number;
}

interface ConversationSocketOptions {
  security: SecurityOptions;
  turnHandler: (input: ConversationStreamTurnInput) => Promise<ConversationStreamTurnResult>;
  /** Optional test/runtime overrides; production uses the bounded defaults. */
  providerFirstResponseTimeoutMs?: number;
  providerWaitHeartbeatMs?: number;
}

interface DesktopCapabilityResultCommand {
  type: "conversation.desktop_result";
  capability_request_id: string;
  action_id: string;
}

interface DesktopCapabilityWaiter {
  sessionId: string;
  actionId: string;
  payload: Record<string, unknown>;
  resolve: () => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
  attestationPoll: NodeJS.Timeout;
}

interface ActiveConversationTurn {
  requestId: string;
  controller: AbortController;
  providerConnectionId: string;
  model: string;
  checkpointId: string;
  partialText: string;
  deltaBuffer: string;
  deltaTimer: NodeJS.Timeout | null;
  toolProgress: Map<string, Record<string, unknown>>;
  phase: { phase: string; summary: string };
  phaseSequence: number;
  startedAt: string;
  providerWaitStartedAt: number | null;
  lastHeartbeatAt: number;
  heartbeatTimer: NodeJS.Timeout | null;
}

interface ConversationSessionRuntime {
  workspaceId: string;
  sockets: Set<WebSocket>;
  commandChain: Promise<void>;
  activeTurn: ActiveConversationTurn | null;
  queuedTurnRequestIds: Set<string>;
  terminalEvent: Record<string, unknown> | null;
  cleanupTimer: NodeJS.Timeout | null;
  eventUnsubscribe: (() => void) | null;
}

const MAX_ACTIVE_TEXT_CHARACTERS = 200_000;
const DELTA_FLUSH_INTERVAL_MS = 50;
const DELTA_FLUSH_CHARACTERS = 384;
const PROVIDER_WAIT_HEARTBEAT_MS = 5_000;
const PROVIDER_FIRST_RESPONSE_TIMEOUT_MS = resolveProviderFirstResponseTimeoutMs();

function formatWaitDuration(durationMs: number): string {
  const seconds = Math.max(0, Math.floor(durationMs / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

function isDesktopCapabilityResultCommand(value: unknown): value is DesktopCapabilityResultCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const command = value as Record<string, unknown>;
  return command.type === "conversation.desktop_result" &&
    typeof command.capability_request_id === "string" && !!command.capability_request_id.trim() &&
    typeof command.action_id === "string" && !!command.action_id.trim();
}

function isConversationAttachCommand(value: unknown): value is ConversationAttachCommand {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    (value as Record<string, unknown>).type === "conversation.attach";
}

function parseJson(data: RawData): unknown {
  const text = Array.isArray(data)
    ? Buffer.concat(data).toString("utf-8")
    : data instanceof ArrayBuffer
      ? Buffer.from(data).toString("utf-8")
      : Buffer.from(data).toString("utf-8");
  return JSON.parse(text) as unknown;
}

function isConversationCommand(value: unknown): value is ConversationCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const command = value as Record<string, unknown>;
  return (
    command.type === "conversation.send" &&
    typeof command.request_id === "string" &&
    !!command.request_id.trim() &&
    (typeof command.content === "string" || command.resume_latest_user === true) &&
    (command.provider_connection_id === undefined || typeof command.provider_connection_id === "string") &&
    (command.model === undefined || typeof command.model === "string") &&
    (command.target_artifact_id === undefined || typeof command.target_artifact_id === "string")
  );
}

function isConversationInterruptCommand(value: unknown): value is ConversationInterruptCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const command = value as Record<string, unknown>;
  return command.type === "conversation.interrupt" &&
    typeof command.request_id === "string" &&
    !!command.request_id.trim();
}

function conversationSessionId(req: IncomingMessage): string | null {
  const url = new URL(req.url || "/", "http://conversation.local");
  const match = /^\/api\/sessions\/([^/]+)\/conversation$/u.exec(url.pathname);
  return match ? decodeURIComponent(match[1] || "") : null;
}

function rejectUpgrade(socket: Duplex, statusCode: number, message: string): void {
  socket.write(
    `HTTP/1.1 ${statusCode} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${message}\n`,
  );
  socket.destroy();
}

function requestHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function send(socket: WebSocket, payload: Record<string, unknown>): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

function conversationTerminalStatus(result: ConversationStreamTurnResult): "completed" | "interrupted" | "blocked" {
  const status = result.providerEvidence?.completion_contract?.status ||
    (result.assistantMessage.content?.completion_contract as { status?: unknown } | undefined)?.status;
  if (status === "incomplete") return "interrupted";
  if (status === "blocked") return "blocked";
  return "completed";
}

function conversationTerminalMessage(result: ConversationStreamTurnResult, status: "interrupted" | "blocked"): string {
  const contract = result.providerEvidence?.completion_contract ||
    result.assistantMessage.content?.completion_contract as { reason?: unknown } | undefined;
  const reason = typeof contract?.reason === "string" ? contract.reason.trim() : "";
  if (reason) return reason;
  return status === "blocked"
    ? "The response is blocked and needs user action before it can continue."
    : "The model response was interrupted. Completed progress was saved.";
}

export class ConversationWebSocketHub {
  private readonly server = new WebSocketServer({ noServer: true });
  private readonly sessions = new Map<string, ConversationSessionRuntime>();
  private readonly desktopCapabilityWaiters = new Map<string, DesktopCapabilityWaiter>();
  private attached = false;
  private readonly providerFirstResponseTimeoutMs: number;
  private readonly providerWaitHeartbeatMs: number;

  constructor(private readonly options: ConversationSocketOptions) {
    this.providerFirstResponseTimeoutMs = options.providerFirstResponseTimeoutMs === undefined
      ? PROVIDER_FIRST_RESPONSE_TIMEOUT_MS
      : Math.max(5_000, Math.min(10 * 60_000, Math.trunc(options.providerFirstResponseTimeoutMs)));
    this.providerWaitHeartbeatMs = options.providerWaitHeartbeatMs === undefined
      ? PROVIDER_WAIT_HEARTBEAT_MS
      : Math.max(250, Math.min(60_000, Math.trunc(options.providerWaitHeartbeatMs)));
  }

  attach(httpServer: HttpServer): void {
    if (this.attached) return;
    this.attached = true;
    httpServer.on("upgrade", (req, socket, head) => {
      const sessionId = conversationSessionId(req);
      if (!sessionId) return;
      const resolution = resolveTrustedRequestContext(
        { header: (name) => requestHeader(req, name) },
        this.options.security,
      );
      if (!resolution.ok) {
        rejectUpgrade(socket, resolution.status, resolution.message);
        return;
      }
      if (!resolution.context.permissions.includes("mission.edit")) {
        rejectUpgrade(socket, 403, "Mission edit permission is required.");
        return;
      }
      this.server.handleUpgrade(req, socket, head, (webSocket) => {
        this.handleConnection(sessionId, webSocket, resolution.context);
      });
    });
  }

  close(): void {
    for (const [sessionId, runtime] of this.sessions.entries()) {
      if (runtime.cleanupTimer) clearTimeout(runtime.cleanupTimer);
      if (runtime.activeTurn) {
        this.flushDelta(sessionId, runtime.activeTurn);
        this.stopProviderWaitHeartbeat(runtime.activeTurn);
      }
      runtime.eventUnsubscribe?.();
      runtime.eventUnsubscribe = null;
      runtime.activeTurn?.controller.abort(new Error("Conversation WebSocket Hub is shutting down."));
      for (const socket of runtime.sockets) {
        if (socket.readyState < WebSocket.CLOSING) socket.close(1012, "Conversation service restarting");
      }
    }
    for (const [capabilityRequestId, waiter] of this.desktopCapabilityWaiters) {
      clearTimeout(waiter.timeout);
      clearInterval(waiter.attestationPoll);
      waiter.reject(new Error("Conversation WebSocket Hub is shutting down."));
      this.desktopCapabilityWaiters.delete(capabilityRequestId);
    }
    this.sessions.clear();
    this.server.close();
  }

  private sessionRuntime(sessionId: string, workspaceId = "default"): ConversationSessionRuntime {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const created: ConversationSessionRuntime = {
      workspaceId,
      sockets: new Set(),
      commandChain: Promise.resolve(),
      activeTurn: null,
      queuedTurnRequestIds: new Set(),
      terminalEvent: null,
      cleanupTimer: null,
      eventUnsubscribe: null,
    };
    this.sessions.set(sessionId, created);
    return created;
  }

  private sendPersisted(socket: WebSocket, event: ConversationEventRecord): void {
    send(socket, { ...event.payload, sequence: event.sequence });
  }

  private publish(sessionId: string, payload: Record<string, unknown>, idempotencyKey?: string | null): void {
    const orchestrationEventId = getSession(sessionId)?.metadata?.orchestration_event_id;
    appendConversationEvent({
      workspaceId: this.sessionRuntime(sessionId).workspaceId,
      sessionId,
      type: String(payload.type || "conversation.event"),
      payload,
      idempotencyKey,
      orchestrationEventId: typeof orchestrationEventId === "string" ? orchestrationEventId : null,
    });
  }

  private flushDelta(sessionId: string, activeTurn: ActiveConversationTurn): void {
    if (activeTurn.deltaTimer) {
      clearTimeout(activeTurn.deltaTimer);
      activeTurn.deltaTimer = null;
    }
    if (!activeTurn.deltaBuffer) return;
    const delta = activeTurn.deltaBuffer;
    activeTurn.deltaBuffer = "";
    this.publish(sessionId, {
      type: "conversation.delta",
      request_id: activeTurn.requestId,
      session_id: sessionId,
      delta,
    });
  }

  private queueDelta(sessionId: string, activeTurn: ActiveConversationTurn, text: string): void {
    this.stopProviderWaitHeartbeat(activeTurn);
    activeTurn.partialText = `${activeTurn.partialText}${text}`.slice(-MAX_ACTIVE_TEXT_CHARACTERS);
    activeTurn.deltaBuffer += text;
    if (activeTurn.deltaBuffer.length >= DELTA_FLUSH_CHARACTERS) {
      this.flushDelta(sessionId, activeTurn);
      return;
    }
    if (!activeTurn.deltaTimer) {
      activeTurn.deltaTimer = setTimeout(() => this.flushDelta(sessionId, activeTurn), DELTA_FLUSH_INTERVAL_MS);
      activeTurn.deltaTimer.unref?.();
    }
  }

  private stopProviderWaitHeartbeat(activeTurn: ActiveConversationTurn): void {
    if (activeTurn.heartbeatTimer) clearInterval(activeTurn.heartbeatTimer);
    activeTurn.heartbeatTimer = null;
    activeTurn.providerWaitStartedAt = null;
  }

  private startProviderWaitHeartbeat(sessionId: string, activeTurn: ActiveConversationTurn): void {
    if (activeTurn.heartbeatTimer) return;
    activeTurn.heartbeatTimer = setInterval(() => {
      if (this.sessions.get(sessionId)?.activeTurn !== activeTurn || activeTurn.providerWaitStartedAt === null) return;
      const now = Date.now();
      if (now - activeTurn.lastHeartbeatAt < PROVIDER_WAIT_HEARTBEAT_MS - 250) return;
      activeTurn.lastHeartbeatAt = now;
      const elapsedMs = now - activeTurn.providerWaitStartedAt;
      const timeoutSeconds = Math.ceil(this.providerFirstResponseTimeoutMs / 1_000);
      activeTurn.phase = {
        phase: "waiting_provider",
        summary: `Waiting for ${activeTurn.model || "the model"} (${formatWaitDuration(elapsedMs)} elapsed; timeout at ${timeoutSeconds}s)`,
      };
      activeTurn.phaseSequence += 1;
      this.publish(sessionId, {
        type: "conversation.phase",
        request_id: activeTurn.requestId,
        session_id: sessionId,
        phase: activeTurn.phase.phase,
        summary: activeTurn.phase.summary,
        elapsed_ms: elapsedMs,
        timeout_ms: this.providerFirstResponseTimeoutMs,
      }, `conversation.phase:${activeTurn.requestId}:${activeTurn.phaseSequence}:waiting_provider`);
    }, this.providerWaitHeartbeatMs);
    activeTurn.heartbeatTimer.unref?.();
  }

  private subscribeRuntime(sessionId: string, runtime: ConversationSessionRuntime): void {
    if (runtime.eventUnsubscribe) return;
    runtime.eventUnsubscribe = subscribeConversationEvents(sessionId, (event) => {
      for (const socket of runtime.sockets) this.sendPersisted(socket, event);
    });
  }

  private replay(sessionId: string, socket: WebSocket, afterSequence: number): void {
    const page = listConversationEventPage({
      workspaceId: this.sessionRuntime(sessionId).workspaceId,
      sessionId,
      afterSequence,
      limit: 1_000,
    });
    for (const event of page.events) this.sendPersisted(socket, event);
    send(socket, {
      type: "conversation.replay",
      session_id: sessionId,
      after_sequence: page.after_sequence,
      next_after_sequence: page.next_after_sequence,
      latest_sequence: page.latest_sequence,
      has_more: page.has_more,
      sequence_gap: page.sequence_gap,
      retention_gap: page.retention_gap,
    });
  }

  private sendActiveSnapshot(sessionId: string, socket: WebSocket): void {
    const active = this.sessions.get(sessionId)?.activeTurn;
    if (!active) {
      const terminalEvent = this.sessions.get(sessionId)?.terminalEvent;
      if (terminalEvent) {
        send(socket, terminalEvent);
      } else {
        send(socket, { type: "conversation.idle", session_id: sessionId });
      }
    } else {
      send(socket, {
        type: "conversation.active",
        session_id: sessionId,
        request_id: active.requestId,
        provider_connection_id: active.providerConnectionId,
        model: active.model,
        checkpoint_id: active.checkpointId,
        partial_text: active.partialText,
        tool_progress: [...active.toolProgress.values()],
        phase: active.phase,
        started_at: active.startedAt,
        latest_sequence: latestConversationEventSequence(sessionId, this.sessions.get(sessionId)?.workspaceId || "default"),
      });
    }
    for (const waiter of this.desktopCapabilityWaiters.values()) {
      if (waiter.sessionId === sessionId) send(socket, waiter.payload);
    }
  }

  private resolveDesktopCapability(sessionId: string, command: DesktopCapabilityResultCommand): void {
    const waiter = this.desktopCapabilityWaiters.get(command.capability_request_id);
    if (!waiter || waiter.sessionId !== sessionId || waiter.actionId !== command.action_id) return;
    clearTimeout(waiter.timeout);
    clearInterval(waiter.attestationPoll);
    this.desktopCapabilityWaiters.delete(command.capability_request_id);
    waiter.resolve();
  }

  private interruptActiveTurn(
    sessionId: string,
    socket: WebSocket,
    command: ConversationInterruptCommand,
  ): void {
    const runtime = this.sessions.get(sessionId);
    const activeTurn = runtime?.activeTurn || null;
    const requested = requestConversationTurnCancellation({
      workspaceId: runtime?.workspaceId || "default",
      sessionId,
      requestId: command.request_id,
      reason: "Task stopped by the user.",
    });
    if (!activeTurn || activeTurn.requestId !== command.request_id) {
      if (requested) {
        send(socket, {
          type: "conversation.interrupt_requested",
          request_id: command.request_id,
          session_id: sessionId,
          cancel_requested_at: requested.cancel_requested_at,
        });
        return;
      }
      send(socket, {
        type: "conversation.error",
        request_id: command.request_id,
        session_id: sessionId,
        code: "conversation_interrupt_not_active",
        message: "This Task no longer has the requested active response.",
      });
      return;
    }
    if (activeTurn.controller.signal.aborted) return;

    this.flushDelta(sessionId, activeTurn);
    this.stopProviderWaitHeartbeat(activeTurn);
    activeTurn.phase = {
      phase: "interrupting",
      summary: "Stopping safely and saving progress…",
    };
    activeTurn.phaseSequence += 1;
    this.publish(sessionId, {
      type: "conversation.phase",
      request_id: activeTurn.requestId,
      session_id: sessionId,
      phase: activeTurn.phase.phase,
      summary: activeTurn.phase.summary,
    }, `conversation.phase:${activeTurn.requestId}:${activeTurn.phaseSequence}:interrupting`);
    activeTurn.controller.abort(Object.assign(
      new Error("Task stopped by the user."),
      { code: "conversation_manual_interrupt" },
    ));
  }

  requestDesktopCapability(
    request: ConversationDesktopCapabilityRequest,
    requestId = "conversation-recovery",
  ): Promise<void> {
    const sessionId = request.session_id;
    return new Promise<void>((resolve, reject) => {
      const capabilityRequestId = `desktop_${randomUUID()}`;
      const payload = {
        type: "conversation.desktop_action",
        request_id: requestId,
        session_id: sessionId,
        capability_request_id: capabilityRequestId,
        action_id: request.action_id,
        action_type: request.type,
        application_name: request.application_name,
        capability_id: request.capability_id,
        executor: request.executor,
        risk_level: request.risk_level,
        arguments: request.arguments,
        workspace_access: request.workspace_access,
        workspace_scope: request.workspace_scope,
      };
      const timeout = setTimeout(() => {
        const waiter = this.desktopCapabilityWaiters.get(capabilityRequestId);
        if (waiter) clearInterval(waiter.attestationPoll);
        this.desktopCapabilityWaiters.delete(capabilityRequestId);
        reject(Object.assign(new Error("Desktop approval was not received within 10 minutes. Open this Task in My Mate Desktop, approve the pending item, then retry from the saved checkpoint."), {
          code: "desktop_capability_timeout",
        }));
      }, 600_000);
      const attestationPoll = setInterval(() => {
        const action = getConversationAction(sessionId, request.action_id);
        const approved = action?.status === "running" && action.result?.approved === true && action.result?.desktop_attested === true;
        const terminal = action?.status === "succeeded" || action?.status === "failed";
        if (!approved && !terminal) return;
        const waiter = this.desktopCapabilityWaiters.get(capabilityRequestId);
        if (!waiter) return;
        clearTimeout(waiter.timeout);
        clearInterval(waiter.attestationPoll);
        this.desktopCapabilityWaiters.delete(capabilityRequestId);
        waiter.resolve();
      }, 250);
      this.desktopCapabilityWaiters.set(capabilityRequestId, {
        sessionId,
        actionId: request.action_id,
        payload,
        resolve,
        reject,
        timeout,
        attestationPoll,
      });
      this.publish(sessionId, payload, `conversation.desktop_action:${capabilityRequestId}`);
    });
  }

  private handleConnection(
    sessionId: string,
    socket: WebSocket,
    context: Parameters<typeof runWithRequestContext>[0],
  ): void {
    const runtime = this.sessionRuntime(sessionId, context.selected_workspace.workspace_id);
    runtime.sockets.add(socket);
    this.subscribeRuntime(sessionId, runtime);
    send(socket, {
      type: "conversation.connected",
      session_id: sessionId,
      active: Boolean(runtime.activeTurn),
      latest_sequence: latestConversationEventSequence(sessionId, runtime.workspaceId),
    });

    socket.on("message", (data) => {
      let command: unknown;
      try {
        command = parseJson(data);
      } catch {
        send(socket, {
          type: "conversation.error",
          code: "invalid_json",
          message: "Conversation command must be valid JSON.",
        });
        return;
      }
      if (isDesktopCapabilityResultCommand(command)) {
        this.resolveDesktopCapability(sessionId, command);
        return;
      }
      if (isConversationAttachCommand(command)) {
        if (Number.isInteger(command.after_sequence)) {
          this.replay(sessionId, socket, Math.max(0, command.after_sequence || 0));
        }
        this.sendActiveSnapshot(sessionId, socket);
        return;
      }
      if (isConversationInterruptCommand(command)) {
        this.interruptActiveTurn(sessionId, socket, command);
        return;
      }
      if (!isConversationCommand(command)) {
        send(socket, {
          type: "conversation.error",
          code: "invalid_command",
          message: "Unsupported conversation command.",
        });
        return;
      }

      const persistentLease = getConversationTurnLease(runtime.workspaceId, sessionId);
      if (runtime.activeTurn || runtime.queuedTurnRequestIds.size || isConversationTurnLeaseActive(persistentLease)) {
        send(socket, {
          type: "conversation.error",
          request_id: command.request_id,
          session_id: sessionId,
          code: "conversation_turn_in_progress",
          message: "Another Conversation turn is already running for this Task.",
          active_request_id: persistentLease?.request_id || runtime.activeTurn?.requestId || null,
          lease_id: persistentLease?.lease_id || null,
        });
        return;
      }

      const run = async () => {
        runtime.queuedTurnRequestIds.delete(command.request_id);
        if (runtime.cleanupTimer) {
          clearTimeout(runtime.cleanupTimer);
          runtime.cleanupTimer = null;
        }
        runtime.terminalEvent = null;
        const activeTurn: ActiveConversationTurn = {
          requestId: command.request_id,
          controller: new AbortController(),
          providerConnectionId: command.provider_connection_id || "",
          model: command.model || "",
          checkpointId: "",
          partialText: "",
          deltaBuffer: "",
          deltaTimer: null,
          toolProgress: new Map(),
          phase: { phase: "accepted", summary: "Request received" },
          phaseSequence: 0,
          startedAt: new Date().toISOString(),
          providerWaitStartedAt: null,
          lastHeartbeatAt: 0,
          heartbeatTimer: null,
        };
        runtime.activeTurn = activeTurn;
        this.publish(sessionId, {
          type: "conversation.phase",
          request_id: command.request_id,
          session_id: sessionId,
          phase: activeTurn.phase.phase,
          summary: activeTurn.phase.summary,
        }, `conversation.phase:${command.request_id}:accepted`);
        try {
          const result = await runWithRequestContext(context, () =>
            this.options.turnHandler({
              sessionId,
              content: command.content,
              resumeLatestUser: command.resume_latest_user === true,
              providerConnectionId: command.provider_connection_id,
              model: command.model,
              targetArtifactId: command.target_artifact_id,
              turnOwnerId: `conversation-websocket:${process.pid}:${command.request_id}`,
              turnRequestId: command.request_id,
              signal: activeTurn.controller.signal,
              onStarted: ({ userMessage, providerConnectionId, model, checkpointId }) => {
                activeTurn.providerConnectionId = providerConnectionId || "";
                activeTurn.model = model || "";
                activeTurn.checkpointId = checkpointId;
                this.publish(sessionId, {
                  type: "conversation.started",
                  request_id: command.request_id,
                  session_id: sessionId,
                  user_message: userMessage,
                  provider_connection_id: providerConnectionId,
                  model,
                  checkpoint_id: checkpointId,
                }, `conversation.started:${command.request_id}`);
              },
              onPhase: ({ phase, summary }) => {
                this.flushDelta(sessionId, activeTurn);
                if (phase === "retrying") activeTurn.partialText = "";
                this.stopProviderWaitHeartbeat(activeTurn);
                activeTurn.providerWaitStartedAt = phase === "responding" || phase === "retrying" ? Date.now() : null;
                activeTurn.lastHeartbeatAt = 0;
                if (activeTurn.providerWaitStartedAt !== null) {
                  this.startProviderWaitHeartbeat(sessionId, activeTurn);
                }
                activeTurn.phase = { phase, summary };
                activeTurn.phaseSequence += 1;
                this.publish(sessionId, {
                  type: "conversation.phase",
                  request_id: command.request_id,
                  session_id: sessionId,
                  phase,
                  summary,
                }, `conversation.phase:${command.request_id}:${activeTurn.phaseSequence}:${phase}`);
              },
              onDelta: (text) => {
                this.queueDelta(sessionId, activeTurn, text);
              },
              onToolProgress: (progress) => {
                this.flushDelta(sessionId, activeTurn);
                this.stopProviderWaitHeartbeat(activeTurn);
                const payload = {
                  type: "conversation.tool",
                  request_id: command.request_id,
                  session_id: sessionId,
                  action_id: progress.action_id,
                  tool_name: progress.tool_name,
                  risk_level: progress.risk_level,
                  status: progress.status,
                  summary: progress.summary,
                };
                activeTurn.toolProgress.set(progress.action_id, payload);
                this.publish(sessionId, payload, `conversation.tool:${progress.action_id}:${progress.status}`);
                const toolFinished = progress.status === "succeeded" || progress.status === "failed";
                activeTurn.phase = {
                  phase: toolFinished ? "responding" : "starting",
                  summary: toolFinished
                    ? progress.status === "failed"
                      ? `${progress.summary}; the model is reviewing the failure and saved evidence`
                      : `${progress.summary}; returning the result to the model`
                    : progress.summary,
                };
                activeTurn.phaseSequence += 1;
                if (toolFinished) {
                  activeTurn.providerWaitStartedAt = Date.now();
                  activeTurn.lastHeartbeatAt = 0;
                  this.startProviderWaitHeartbeat(sessionId, activeTurn);
                } else {
                  activeTurn.providerWaitStartedAt = null;
                }
                this.publish(sessionId, {
                  type: "conversation.phase",
                  request_id: command.request_id,
                  session_id: sessionId,
                  phase: activeTurn.phase.phase,
                  summary: activeTurn.phase.summary,
                }, `conversation.phase:${command.request_id}:${activeTurn.phaseSequence}:${activeTurn.phase.phase}`);
              },
              onDesktopCapability: (request) => this.requestDesktopCapability(request, command.request_id),
            }),
          );
          this.flushDelta(sessionId, activeTurn);
          const terminalStatus = conversationTerminalStatus(result);
          const terminalType = `conversation.${terminalStatus}`;
          runtime.terminalEvent = {
            type: terminalType,
            request_id: command.request_id,
            session_id: sessionId,
            assistant_message: result.assistantMessage,
            session: result.session,
            completion_contract: result.providerEvidence?.completion_contract ||
              result.assistantMessage.content?.completion_contract || null,
            checkpoint_id: activeTurn.checkpointId || null,
            ...(terminalStatus === "completed" ? {} : {
              code: terminalStatus === "blocked" ? "conversation_blocked" : "conversation_incomplete",
              message: conversationTerminalMessage(result, terminalStatus),
            }),
          };
          this.publish(sessionId, runtime.terminalEvent, `${terminalType}:${command.request_id}`);
        } catch (error) {
          this.flushDelta(sessionId, activeTurn);
          const errorCode = error && typeof error === "object" && "code" in error
            ? String((error as { code?: unknown }).code || "conversation_failed")
            : "conversation_failed";
          const interruptedByUser = errorCode === "conversation_interrupted" ||
            errorCode === "conversation_manual_interrupt";
          runtime.terminalEvent = {
            type: interruptedByUser ? "conversation.interrupted" : "conversation.error",
            request_id: command.request_id,
            session_id: sessionId,
            code: interruptedByUser ? "conversation_interrupted" : errorCode,
            checkpoint_id: activeTurn.checkpointId || null,
            message: interruptedByUser
              ? "Task stopped. Conversation history, completed work, and generated files are saved; continue when you are ready."
              : error instanceof Error ? error.message : "Conversation failed.",
          };
          this.publish(
            sessionId,
            runtime.terminalEvent,
            `${interruptedByUser ? "conversation.interrupted" : "conversation.error"}:${command.request_id}`,
          );
        } finally {
          this.flushDelta(sessionId, activeTurn);
          this.stopProviderWaitHeartbeat(activeTurn);
          if (runtime.activeTurn === activeTurn) runtime.activeTurn = null;
          if (!runtime.sockets.size) {
            runtime.cleanupTimer = setTimeout(() => {
              if (!runtime.sockets.size && !runtime.activeTurn) {
                runtime.eventUnsubscribe?.();
                runtime.eventUnsubscribe = null;
                this.sessions.delete(sessionId);
              }
            }, 300_000);
            runtime.cleanupTimer.unref?.();
          }
        }
      };
      runtime.queuedTurnRequestIds.add(command.request_id);
      runtime.commandChain = runtime.commandChain.then(run, run);
    });

    socket.on("close", () => {
      runtime.sockets.delete(socket);
      if (!runtime.sockets.size && !runtime.activeTurn && !runtime.terminalEvent) {
        runtime.eventUnsubscribe?.();
        runtime.eventUnsubscribe = null;
        this.sessions.delete(sessionId);
      }
    });
  }
}
