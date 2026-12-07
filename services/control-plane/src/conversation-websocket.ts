import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import {
  appendConversationEvent,
  latestConversationEventSequence,
  listConversationEventPage,
  readConversationEventByIdempotencyKey,
  subscribeConversationEvents,
  type ConversationEventRecord,
} from "./conversation-event-store.js";
import {
  acquireConversationTurnLease,
  getConversationTurnLease,
  isConversationTurnLeaseActive,
  releaseConversationTurnLease,
  requestConversationTurnCancellation,
} from "./conversation-turn-lease-store.js";
import {
  claimConversationRequestReceipt,
  completeConversationRequestReceipt,
  readConversationRequestReceipt,
  updateConversationRequestReceiptCheckpoint,
  type ConversationRequestReceipt,
} from "./conversation-request-receipt-store.js";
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
import { listSessionMessages } from "./session-message-store.js";
import { getMcpHost } from "./mcp-host.js";
import { completeConversationAction, getConversationAction } from "./conversation-action-store.js";
import { ConversationToolError, type ConversationDesktopCapabilityRequest } from "./conversation-tools.js";
import { resolveProviderFirstResponseTimeoutMs } from "./conversation-provider.js";
import { summarizeReasoningProgress } from "./reasoning-progress.js";
import { publicConversationActionValue } from "./conversation-action-presentation.js";
import { headlessApprovalsEnabled } from "./routes/headless-session-routes.js";
import { remoteApprovalDelivered } from "./routes/desktop-remote-session-routes.js";
import { getLatestTaskCheckpoint } from "./task-checkpoint-store.js";
import {
  cancelConversationInbox, claimConversationInbox, conversationInboxHeads, conversationRequestDigest,
  enqueueConversationInbox, getConversationInbox, listConversationInbox, publicInboxItem, revalidateInboxContext, settleConversationInbox,
  type ConversationCommand, type ConversationInboxItem,
} from "./conversation-inbox-store.js";

const MAX_TURN_TOOL_ROUNDS = 128;
const MAX_TURN_TOOL_CALLS = 1000;

interface ConversationInterruptCommand {
  type: "conversation.interrupt";
  request_id: string;
}

interface ConversationAttachCommand {
  type: "conversation.attach";
  after_sequence?: number;
  desktop_available?: boolean;
  /** Headless approver (CLI): counts as an approval surface only when the server enables headless approvals. */
  headless_approver?: boolean;
}

interface ConversationStatusCommand {
  type: "conversation.status";
  request_id: string;
}

interface ConversationSocketOptions {
  security: SecurityOptions;
  turnHandler: (input: ConversationStreamTurnInput) => Promise<ConversationStreamTurnResult>;
  /** Optional test/runtime overrides; production uses the bounded defaults. */
  providerFirstResponseTimeoutMs?: number;
  providerWaitHeartbeatMs?: number;
  desktopCapabilityTimeoutMs?: number;
  desktopCapabilityDeliveryTimeoutMs?: number;
}

interface DesktopCapabilityResultCommand {
  type: "conversation.desktop_result";
  capability_request_id: string;
  action_id: string;
}

interface DesktopCapabilityWaiter {
  /** Session that receives and acknowledges the Desktop prompt. */
  sessionId: string;
  /** Session containing the action whose durable state resolves the waiter. */
  actionSessionId: string;
  actionId: string;
  payload: Record<string, unknown>;
  resolve: () => void;
  reject: (error: Error) => void;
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
  reasoningBuffer: string;
  reasoningTimer: NodeJS.Timeout | null;
  reasoningProgress: string;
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
const REASONING_FLUSH_INTERVAL_MS = 240;
const REASONING_FLUSH_CHARACTERS = 240;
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

function isConversationStatusCommand(value: unknown): value is ConversationStatusCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const command = value as Record<string, unknown>;
  return command.type === "conversation.status" &&
    typeof command.request_id === "string" && !!command.request_id.trim();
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
      (command.target_artifact_id === undefined || typeof command.target_artifact_id === "string") &&
      (command.queue_if_busy === undefined || typeof command.queue_if_busy === "boolean") &&
      (command.max_tool_rounds === undefined || Number.isInteger(command.max_tool_rounds)) &&
      (command.max_tool_calls === undefined || Number.isInteger(command.max_tool_calls))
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

function send(socket: WebSocket | null, payload: Record<string, unknown>): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

function conversationTerminalStatus(result: ConversationStreamTurnResult): "completed" | "interrupted" | "blocked" | "error" {
  const status = result.providerEvidence?.completion_contract?.status ||
    (result.assistantMessage.content?.completion_contract as { status?: unknown } | undefined)?.status;
  if (status === "incomplete") return "interrupted";
  if (status === "blocked") return "blocked";
  if (status === "satisfied") return "completed";
  // Without a satisfied completion_contract, classify from durable checkpoint
  // and failure state so unrecoverable errors never fail open to completed.
  if (result.checkpointStatus === "failed") return "error";
  if (result.checkpointStatus === "resumable") return "interrupted";
  if (result.turnFailed) {
    return result.checkpointStatus === "waiting_human" ? "blocked" : "error";
  }
  return "completed";
}

function conversationTerminalMessage(result: ConversationStreamTurnResult, status: "interrupted" | "blocked" | "error"): string {
  const contract = result.providerEvidence?.completion_contract ||
    result.assistantMessage.content?.completion_contract as { reason?: unknown } | undefined;
  const reason = typeof contract?.reason === "string" ? contract.reason.trim() : "";
  if (reason) return reason;
  const errorMessage = typeof result.terminalErrorMessage === "string" ? result.terminalErrorMessage.trim() : "";
  if (errorMessage) return errorMessage;
  if (status === "error") {
    return "The model response failed before completion. Review the error before continuing.";
  }
  return status === "blocked"
    ? "The response is blocked and needs user action before it can continue."
    : "The model response was interrupted. Completed progress was saved.";
}

export class ConversationWebSocketHub {
  private readonly server = new WebSocketServer({ noServer: true });
  private readonly sessions = new Map<string, ConversationSessionRuntime>();
  private readonly desktopCapabilityWaiters = new Map<string, DesktopCapabilityWaiter>();
  private readonly desktopAvailability = new WeakMap<WebSocket, boolean>();
  private attached = false;
  private inboxTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly inboxRunning = new Set<string>();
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
    const startInbox = () => {
      if (this.stopped) return;
      this.inboxTimer = setInterval(() => this.drainInbox(), 1_000);
      this.inboxTimer.unref();
      this.drainInbox();
    };
    if (httpServer.listening) startInbox();
    else httpServer.once("listening", startInbox);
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
    this.stopped = true;
    if (this.inboxTimer) clearInterval(this.inboxTimer);
    this.inboxTimer = null;
    for (const [sessionId, runtime] of this.sessions.entries()) {
      if (runtime.cleanupTimer) clearTimeout(runtime.cleanupTimer);
      if (runtime.activeTurn) {
        this.flushDelta(sessionId, runtime.activeTurn);
        this.flushReasoning(sessionId, runtime.activeTurn);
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

  private sendPersisted(socket: WebSocket, event: ConversationEventRecord, replayed = false): void {
    send(socket, { ...event.payload, sequence: event.sequence, ...(replayed ? { replayed: true } : {}) });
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

  private flushReasoning(sessionId: string, activeTurn: ActiveConversationTurn): void {
    if (activeTurn.reasoningTimer) {
      clearTimeout(activeTurn.reasoningTimer);
      activeTurn.reasoningTimer = null;
    }
    const progress = summarizeReasoningProgress(activeTurn.reasoningBuffer);
    activeTurn.reasoningBuffer = "";
    if (!progress || progress === activeTurn.reasoningProgress) return;
    activeTurn.reasoningProgress = progress;
    this.publish(sessionId, {
      type: "conversation.reasoning",
      request_id: activeTurn.requestId,
      session_id: sessionId,
      phase: "reasoning",
      status: "running",
      progress,
    });
  }

  private queueReasoning(sessionId: string, activeTurn: ActiveConversationTurn, text: string): void {
    if (!text) return;
    activeTurn.reasoningBuffer = `${activeTurn.reasoningBuffer}${text}`.slice(-REASONING_FLUSH_CHARACTERS);
    if (activeTurn.reasoningBuffer.length >= REASONING_FLUSH_CHARACTERS) {
      this.flushReasoning(sessionId, activeTurn);
      return;
    }
    if (!activeTurn.reasoningTimer) {
      activeTurn.reasoningTimer = setTimeout(() => this.flushReasoning(sessionId, activeTurn), REASONING_FLUSH_INTERVAL_MS);
      activeTurn.reasoningTimer.unref?.();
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
    for (const event of page.events) this.sendPersisted(socket, event, true);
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

  /** A request receipt is retained independently of the compacted event log. */
  private sendRequestReceipt(
    sessionId: string,
    workspaceId: string,
    socket: WebSocket | null,
    requestId: string,
    expectedDigest?: string,
  ): "not_found" | "active" | "terminal" | "recovery_required" | "conflict" {
    const runtime = this.sessions.get(sessionId);
    const active = runtime?.activeTurn?.requestId === requestId ? runtime.activeTurn : null;
    const lease = getConversationTurnLease(workspaceId, sessionId);
    let receipt: ConversationRequestReceipt | null;
    try {
      receipt = readConversationRequestReceipt({ workspaceId, sessionId, requestId });
    } catch {
      send(socket, {
        type: "conversation.receipt",
        status: "recovery_required",
        request_id: requestId,
        session_id: sessionId,
        checkpoint_id: null,
        code: "conversation_request_receipt_unavailable",
        message: "The saved request receipt cannot be read. Review the Task state before retrying; it will not be replayed automatically.",
        replayed: true,
      });
      return "recovery_required";
    }
    const actualDigest = receipt?.request_digest || lease?.request_digest || null;
    if (expectedDigest && actualDigest !== expectedDigest && (receipt || lease?.request_id === requestId)) {
      send(socket, {
        type: "conversation.error",
        request_id: requestId,
        session_id: sessionId,
        code: "conversation_request_conflict",
        message: "This request id is already bound to different task input. Create a new request id before sending changed content.",
      });
      return "conflict";
    }
    if (receipt?.status === "terminal") {
      send(socket, {
        type: "conversation.receipt",
        status: "terminal",
        request_id: requestId,
        session_id: sessionId,
        checkpoint_id: receipt.checkpoint_id,
        terminal_type: receipt.terminal_type,
        sequence: receipt.terminal_sequence,
        replayed: true,
      });
      if (receipt.terminal_payload) {
        send(socket, {
          ...receipt.terminal_payload,
          ...(receipt.terminal_sequence ? { sequence: receipt.terminal_sequence } : {}),
          replayed: true,
          compacted: receipt.terminal_sequence === null,
        });
      }
      return "terminal";
    }
    if (!receipt) {
      const legacyKeys = [
        `conversation.completed:${requestId}`,
        `conversation.interrupted:${requestId}`,
        `conversation.blocked:${requestId}`,
        `conversation.error:${requestId}`,
        `conversation.phase:${requestId}:accepted`,
      ];
      const legacy = legacyKeys.map((idempotencyKey) => readConversationEventByIdempotencyKey({ workspaceId, sessionId, idempotencyKey }))
        .find((event): event is ConversationEventRecord => event !== null) || null;
      if (legacy) {
        const checkpointId = typeof legacy.payload.checkpoint_id === "string" ? legacy.payload.checkpoint_id : null;
        send(socket, {
          type: "conversation.receipt",
          status: "recovery_required",
          request_id: requestId,
          session_id: sessionId,
          checkpoint_id: checkpointId,
          code: "conversation_request_legacy_recovery_required",
          message: "This request predates durable request receipts. Review its saved Task state before retrying; it will not be replayed automatically.",
          replayed: true,
        });
        return "recovery_required";
      }
    }
    if (active || (isConversationTurnLeaseActive(lease) && lease?.request_id === requestId) || runtime?.queuedTurnRequestIds.has(requestId)) {
      send(socket, {
        type: "conversation.receipt",
        status: "active",
        request_id: requestId,
        session_id: sessionId,
        checkpoint_id: active?.checkpointId || receipt?.checkpoint_id || null,
        lease_id: lease?.lease_id || null,
        replayed: true,
      });
      if (active && socket) this.sendActiveSnapshot(sessionId, socket);
      return "active";
    }
    if (receipt) {
      send(socket, {
        type: "conversation.receipt",
        status: "recovery_required",
        request_id: requestId,
        session_id: sessionId,
        checkpoint_id: receipt.checkpoint_id,
        code: "conversation_request_recovery_required",
        message: "This request was accepted previously, but its terminal state is not durable. Review the saved checkpoint before starting a new request.",
        replayed: true,
      });
      return "recovery_required";
    }
    return "not_found";
  }

  private sendActiveSnapshot(sessionId: string, socket: WebSocket): void {
    const active = this.sessions.get(sessionId)?.activeTurn;
    if (!active) {
      const terminalEvent = this.durableActiveSnapshot(sessionId) || this.sessions.get(sessionId)?.terminalEvent;
      if (terminalEvent) {
        send(socket, terminalEvent);
      } else {
        send(socket, { type: "conversation.idle", session_id: sessionId });
      }
    } else {
      this.flushDelta(sessionId, active);
      send(socket, {
        type: "conversation.active",
        session_id: sessionId,
        request_id: active.requestId,
        provider_connection_id: active.providerConnectionId,
        model: active.model,
        checkpoint_id: active.checkpointId,
        partial_text: active.partialText,
        tool_progress: [...active.toolProgress.values()],
        reasoning_progress: active.reasoningProgress || null,
        phase: active.phase,
        started_at: active.startedAt,
        latest_sequence: latestConversationEventSequence(sessionId, this.sessions.get(sessionId)?.workspaceId || "default"),
      });
    }
    for (const waiter of this.desktopCapabilityWaiters.values()) {
      if (waiter.sessionId === sessionId) send(socket, waiter.payload);
    }
  }

  private durableActiveSnapshot(sessionId: string): Record<string, unknown> | null {
    const workspaceId = this.sessions.get(sessionId)?.workspaceId || "default";
    const lease = getConversationTurnLease(workspaceId, sessionId);
    if (!isConversationTurnLeaseActive(lease) || !lease) return null;
    const started = readConversationEventByIdempotencyKey({ workspaceId, sessionId,
      idempotencyKey: `conversation.active:${lease.lease_id}` });
    if (!started || started.payload.request_id !== lease.request_id) return null;
    const snapshot: Record<string, unknown> = { ...started.payload, partial_text: String(started.payload.partial_text || ""),
      started_at: started.created_at, latest_sequence: started.sequence };
    const tools = new Map<string, Record<string, unknown>>();
    let afterSequence = started.sequence;
    while (true) {
      const page = listConversationEventPage({ workspaceId, sessionId, afterSequence, limit: 1_000 });
      for (const event of page.events) {
        if (event.payload.request_id !== lease.request_id) continue;
        if (["conversation.completed", "conversation.interrupted", "conversation.error", "conversation.blocked"].includes(event.type)) {
          return { ...event.payload, sequence: event.sequence };
        }
        if (event.type === "conversation.delta") snapshot.partial_text = `${snapshot.partial_text}${String(event.payload.delta || "")}`.slice(-MAX_ACTIVE_TEXT_CHARACTERS);
        if (event.type === "conversation.tool" && typeof event.payload.action_id === "string") {
          tools.set(event.payload.action_id, { ...tools.get(event.payload.action_id), ...event.payload });
        }
        if (event.type === "conversation.phase") snapshot.phase = { phase: event.payload.phase, summary: event.payload.summary };
      }
      snapshot.latest_sequence = page.latest_sequence;
      if (!page.has_more || page.next_after_sequence <= afterSequence) break;
      afterSequence = page.next_after_sequence;
    }
    return { ...snapshot, tool_progress: [...tools.values()] };
  }

  private resolveDesktopCapability(sessionId: string, command: DesktopCapabilityResultCommand): void {
    const waiter = this.desktopCapabilityWaiters.get(command.capability_request_id);
    if (!waiter || waiter.sessionId !== sessionId || waiter.actionId !== command.action_id) return;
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
    void getMcpHost().releaseSession(sessionId).catch(() => undefined);
  }

  requestDesktopCapability(
    request: ConversationDesktopCapabilityRequest,
    requestId = "conversation-recovery",
    signal?: AbortSignal,
  ): Promise<void> {
    const actionSessionId = request.session_id;
    const sessionId = request.notification_session_id || actionSessionId;
    return new Promise<void>((resolve, reject) => {
      const capabilityRequestId = `desktop_${randomUUID()}`;
      const dispose = () => {
        clearTimeout(timeout);
        clearTimeout(deliveryTimeout);
        clearInterval(attestationPoll);
        signal?.removeEventListener("abort", abort);
        this.desktopCapabilityWaiters.delete(capabilityRequestId);
      };
      const fail = (error: Error) => {
        const action = getConversationAction(actionSessionId, request.action_id);
        if (action?.status === "pending_approval") {
          const code = "code" in error && typeof error.code === "string" ? error.code
            : action.tool_name === "desktop_cleanup_execute" ? "desktop_cleanup_action_invalid" : "desktop_capability_cancelled";
          completeConversationAction({ action, errorCode: code, result: { ok: false, code, message: error.message } });
        }
        dispose();
        reject(error);
      };
      const abort = () => fail(signal?.reason instanceof Error ? signal.reason : new Error("Desktop action was cancelled."));
      const payload = {
        type: "conversation.desktop_action",
        request_id: requestId,
        session_id: sessionId,
        action_session_id: actionSessionId,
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
        workspace_session_id: request.workspace_session_id,
      };
      const timeout = setTimeout(() => {
        fail(new ConversationToolError("desktop_capability_timeout", request.capability_id === "desktop_cleanup_execute"
          ? "Cleanup confirmation expired. Rescan cleanup to review a new plan; deletion requires a new native confirmation."
          : "Desktop approval expired. Open this Task in My Mate Desktop and request a new approval before retrying."));
      }, this.options.desktopCapabilityTimeoutMs ?? 600_000);
      // Only the trusted phone approval route can attest that an eligible action
      // was delivered. The decision still goes through the separate approval check.
      const deliveryTimeout = setTimeout(() => {
        const recipients = this.sessions.get(sessionId)?.sockets;
        if (recipients && [...recipients].some(socket => socket.readyState === WebSocket.OPEN && this.desktopAvailability.get(socket) === true)) return;
        if (request.type === "capability.approve" && remoteApprovalDelivered(actionSessionId, request.action_id)) return;
        fail(new ConversationToolError("desktop_client_required",
          "This step requires My Mate Desktop. Open the same Task there and explicitly retry after reviewing its authorization; no action was executed."));
      }, this.options.desktopCapabilityDeliveryTimeoutMs ?? 5_000);
      const attestationPoll = setInterval(() => {
        const action = getConversationAction(actionSessionId, request.action_id);
        const approved = action?.status === "running" && action.result?.approved === true && (action.result?.desktop_attested === true || action.result?.headless_approved === true);
        const terminal = action?.status === "succeeded" || action?.status === "failed";
        if (!approved && !terminal) return;
        const waiter = this.desktopCapabilityWaiters.get(capabilityRequestId);
        if (!waiter) return;
        waiter.resolve();
      }, 250);
      this.desktopCapabilityWaiters.set(capabilityRequestId, {
        sessionId,
        actionSessionId,
        actionId: request.action_id,
        payload,
        resolve: () => { dispose(); resolve(); },
        reject: fail,
      });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      this.publish(sessionId, payload, `conversation.desktop_action:${capabilityRequestId}`);
    });
  }

  private handleConnection(
    sessionId: string,
    socket: WebSocket,
    context: Parameters<typeof runWithRequestContext>[0],
  ): void {
    const session = getSession(sessionId);
    if (!session || (session.workspace_id || "default") !== context.selected_workspace.workspace_id) {
      socket.close(1008, "Session is not available in this workspace.");
      return;
    }
    const runtime = this.sessionRuntime(sessionId, context.selected_workspace.workspace_id);
    runtime.sockets.add(socket);
    this.subscribeRuntime(sessionId, runtime);
    send(socket, {
      type: "conversation.connected",
      session_id: sessionId,
      active: Boolean(runtime.activeTurn) || isConversationTurnLeaseActive(getConversationTurnLease(runtime.workspaceId, sessionId)),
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
      if (command && typeof command === "object" && !Array.isArray(command) &&
          ["conversation.enqueue", "conversation.queue", "conversation.cancel_queued"].includes(String((command as Record<string, unknown>).type))) {
        const control = command as Record<string, unknown>;
        try {
          const freshContext = revalidateInboxContext(context, sessionId);
          if (control.type === "conversation.enqueue") {
            const pending = {
              type: "conversation.send", request_id: control.request_id, content: control.content,
              provider_connection_id: control.provider_connection_id, model: control.model,
              ...(control.mode === "steer" ? { mode: "steer" as const, target_request_id: String(control.target_request_id || "") } : {}),
              ...(control.target_artifact_id !== undefined ? { target_artifact_id: control.target_artifact_id } : {}),
            };
            if (!isConversationCommand(pending) || (control.mode !== undefined && !["follow_up", "steer"].includes(String(control.mode))) || control.resume_latest_user) {
              throw new Error("Queue mode must be follow_up or steer for a new message.");
            }
            const saved = enqueueConversationInbox(sessionId, pending, freshContext);
            send(socket, { type: "conversation.queued", session_id: sessionId, request_id: saved.request_id,
              item: publicInboxItem(saved) });
          } else if (control.type === "conversation.cancel_queued") {
            cancelConversationInbox(runtime.workspaceId, sessionId, String(control.request_id || ""), freshContext);
          }
          send(socket, { type: "conversation.queue", session_id: sessionId, control_id: control.control_id,
            items: listConversationInbox(runtime.workspaceId, sessionId).map(publicInboxItem) });
          this.drainInbox();
        } catch (error) {
          send(socket, { type: "conversation.queue_error", session_id: sessionId, request_id: control.request_id,
            control_id: control.control_id, code: (error as { code?: string })?.code, message: error instanceof Error ? error.message : "Queue operation failed." });
        }
        return;
      }
      if (isDesktopCapabilityResultCommand(command)) {
        this.resolveDesktopCapability(sessionId, command);
        return;
      }
      if (command && typeof command === "object" && (command as Record<string, unknown>).type === "conversation.desktop_unavailable") {
        const failure = command as Record<string, unknown>;
        const waiter = typeof failure.capability_request_id === "string" ? this.desktopCapabilityWaiters.get(failure.capability_request_id) : null;
        if (waiter?.sessionId === sessionId && waiter.actionId === failure.action_id) {
          waiter.reject(new ConversationToolError("desktop_approval_unavailable", "My Mate Desktop could not open this authorization. Select the Task's Project in the updated Desktop client and explicitly retry. No action was executed."));
        }
        return;
      }
      if (isConversationAttachCommand(command)) {
        if (typeof command.desktop_available === "boolean") this.desktopAvailability.set(socket, command.desktop_available);
        if (command.headless_approver === true && headlessApprovalsEnabled()) this.desktopAvailability.set(socket, true);
        if (Number.isInteger(command.after_sequence)) {
          this.replay(sessionId, socket, Math.max(0, command.after_sequence || 0));
        }
        this.sendActiveSnapshot(sessionId, socket);
        return;
      }
      if (isConversationStatusCommand(command)) {
        const receipt = this.sendRequestReceipt(sessionId, runtime.workspaceId, socket, command.request_id);
        if (receipt === "not_found") {
          send(socket, {
            type: "conversation.receipt",
            status: "not_found",
            request_id: command.request_id,
            session_id: sessionId,
            replayed: true,
          });
        }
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

      void this.dispatchConversation(sessionId, socket, context, command).catch((error) => {
        send(socket, { type: "conversation.error", session_id: sessionId, request_id: command.request_id,
          code: "conversation_dispatch_failed", message: error instanceof Error ? error.message : "Dispatch failed." });
      });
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
  /** Poll persisted heads, so queued work does not require a connected renderer. */
  drainInbox(): void {
    if (this.stopped) return;
    let heads: ConversationInboxItem[];
    try { heads = conversationInboxHeads(); }
    catch (error) { console.error("Conversation inbox scan failed:", error); return; }
    for (const entry of heads) {
      if (this.inboxRunning.size >= 8) break;
      if (this.inboxRunning.has(entry.session_id)) continue;
      try {
        if (entry.context.selected_workspace.workspace_id !== entry.workspace_id || entry.command.request_id !== entry.request_id ||
            conversationRequestDigest(entry.command) !== entry.request_digest) {
          throw new Error("Persisted queue identity or payload digest is inconsistent; automatic dispatch is disabled.");
        }
        const lease = getConversationTurnLease(entry.workspace_id, entry.session_id);
        if (isConversationTurnLeaseActive(lease) || this.sessions.get(entry.session_id)?.activeTurn) continue;
        if (entry.command.mode === "steer") {
          const applied = listSessionMessages(entry.session_id).some(message => message.content.steering_request_id === entry.request_id);
          settleConversationInbox(entry, applied ? "completed" : "recovery_required", applied ? null : "The target turn ended before applying this instruction. Review saved state before continuing.");
          this.sendInboxSnapshot(entry);
          continue;
        }
        const receipt = readConversationRequestReceipt({ workspaceId: entry.workspace_id, sessionId: entry.session_id, requestId: entry.request_id });
        if (receipt) {
          const completed = receipt.request_digest === entry.request_digest && receipt.status === "terminal" && receipt.terminal_type === "conversation.completed";
          settleConversationInbox(entry, completed ? "completed" : "recovery_required", completed ? null : "Review the saved request outcome before continuing the queue.");
          this.sendInboxSnapshot(entry);
          continue;
        }
        if (entry.status === "dispatching") {
          settleConversationInbox(entry, "recovery_required", "Dispatch was interrupted before a durable outcome; automatic replay is disabled.");
          this.sendInboxSnapshot(entry);
          continue;
        }
        if (entry.predecessor_request_id) {
          const previous = readConversationRequestReceipt({ workspaceId: entry.workspace_id, sessionId: entry.session_id, requestId: entry.predecessor_request_id });
          const previousQueue = getConversationInbox(entry.workspace_id, entry.session_id, entry.predecessor_request_id);
          // A predecessor the Inbox itself settled as completed (for example a
          // coordination request that had nothing left to decide) has no
          // failed turn to review, even without a completed receipt.
          if (previousQueue?.status !== "cancelled" && previousQueue?.status !== "completed" &&
              previous?.terminal_type !== "conversation.completed") {
            throw new Error("The preceding turn did not complete successfully. Review its saved state before running follow-up messages.");
          }
        }
        const checkpoint = getLatestTaskCheckpoint(entry.session_id, entry.workspace_id);
        if (checkpoint && ["resumable", "in_progress"].includes(checkpoint.status)) {
          throw new Error("The preceding checkpoint requires recovery; queued follow-ups cannot implicitly resume it.");
        }
        const context = revalidateInboxContext(entry.context, entry.session_id);
        this.inboxRunning.add(entry.session_id);
        void runWithRequestContext(context, () => this.dispatchConversation(entry.session_id, null, context, entry.command, entry))
          .catch((error) => console.error("Conversation inbox dispatch requires reconciliation:", error))
          .finally(() => this.inboxRunning.delete(entry.session_id));
      } catch (error) {
        settleConversationInbox(entry, "recovery_required", error instanceof Error ? error.message : "Queue authorization or recovery failed.");
        this.sendInboxSnapshot(entry);
      }
    }
  }

  private sendInboxSnapshot(entry: ConversationInboxItem): void {
    const items = listConversationInbox(entry.workspace_id, entry.session_id).map(publicInboxItem);
    for (const socket of this.sessions.get(entry.session_id)?.sockets || []) {
      send(socket, { type: "conversation.queue", session_id: entry.session_id, items });
    }
  }

  private async dispatchConversation(
    sessionId: string, socket: WebSocket | null, context: Parameters<typeof runWithRequestContext>[0],
    command: ConversationCommand, inboxEntry?: ConversationInboxItem,
  ): Promise<void> {
    const runtime = this.sessionRuntime(sessionId, context.selected_workspace.workspace_id);
      const digest = conversationRequestDigest(command);
      const receiptStatus = this.sendRequestReceipt(sessionId, runtime.workspaceId, socket, command.request_id, digest);
      if (receiptStatus !== "not_found") return;
      const queueIfBusy = () => {
        if (!socket || inboxEntry || command.queue_if_busy !== true || command.resume_latest_user || !command.content?.trim()
          || !command.provider_connection_id?.trim() || !command.model?.trim() || getSession(sessionId)?.metadata.subagent === true) return false;
        const saved = enqueueConversationInbox(sessionId, command, revalidateInboxContext(context, sessionId));
        send(socket, { type: "conversation.queued", session_id: sessionId, request_id: saved.request_id, item: publicInboxItem(saved) });
        this.sendInboxSnapshot(saved);
        this.drainInbox();
        return true;
      };
      if (!inboxEntry && (getConversationInbox(runtime.workspaceId, sessionId, command.request_id) || listConversationInbox(runtime.workspaceId, sessionId).length)) {
        if (queueIfBusy()) return;
        send(socket, { type: "conversation.error", session_id: sessionId, request_id: command.request_id,
          code: "conversation_request_queued", message: "Use the persisted queue; direct sending cannot overtake or replay queued messages." });
        return;
      }
      if (runtime.activeTurn || runtime.queuedTurnRequestIds.size) {
        if (queueIfBusy()) return;
        send(socket, {
          type: "conversation.error",
          request_id: command.request_id,
          session_id: sessionId,
          code: "conversation_turn_in_progress",
          message: "Another Conversation turn is already running for this Task.",
          active_request_id: runtime.activeTurn?.requestId || null,
          lease_id: null,
        });
        return;
      }

      // Claim the cross-process fence before emitting any accepted/terminal
      // event. A losing process only attaches to this receipt; it never calls
      // the Provider and therefore cannot publish a competing terminal error.
      const turnLease = acquireConversationTurnLease({
        workspaceId: runtime.workspaceId,
        sessionId,
        ownerId: `conversation-websocket:${process.pid}:${command.request_id}:${randomUUID()}`,
        requestId: command.request_id,
        requestDigest: digest,
      });
      if (!turnLease) {
        const activeLease = getConversationTurnLease(runtime.workspaceId, sessionId);
        if (isConversationTurnLeaseActive(activeLease) && activeLease?.request_id === command.request_id) {
          this.sendRequestReceipt(sessionId, runtime.workspaceId, socket, command.request_id, digest);
          return;
        }
        if (queueIfBusy()) return;
        send(socket, {
          type: "conversation.error",
          request_id: command.request_id,
          session_id: sessionId,
          code: "conversation_turn_in_progress",
          message: "Another Conversation turn is already running for this Task.",
          active_request_id: activeLease?.request_id || null,
          lease_id: activeLease?.lease_id || null,
        });
        return;
      }
      let claimed: ReturnType<typeof claimConversationRequestReceipt>;
      try {
        if (inboxEntry && !claimConversationInbox(inboxEntry, turnLease.lease_id)) {
          releaseConversationTurnLease(turnLease);
          return;
        }
        claimed = claimConversationRequestReceipt({
        workspaceId: runtime.workspaceId,
        sessionId,
        requestId: command.request_id,
        requestDigest: digest,
        leaseId: turnLease.lease_id,
        });
      } catch (error) {
        releaseConversationTurnLease(turnLease);
        throw error;
      }
      if (!claimed.claimed) {
        releaseConversationTurnLease(turnLease);
        this.sendRequestReceipt(sessionId, runtime.workspaceId, socket, command.request_id, digest);
        return;
      }
      const requestReceipt = claimed.receipt;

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
          reasoningBuffer: "",
          reasoningTimer: null,
          reasoningProgress: "",
          toolProgress: new Map(),
          phase: { phase: "accepted", summary: "Request received" },
          phaseSequence: 0,
          startedAt: new Date().toISOString(),
          providerWaitStartedAt: null,
          lastHeartbeatAt: 0,
          heartbeatTimer: null,
        };
        runtime.activeTurn = activeTurn;
        try {
        if (inboxEntry) {
          this.sendInboxSnapshot(inboxEntry);
          // Server-started turns have no renderer pending Promise. Publish the
          // existing active-snapshot shape so every hub/replay can adopt them.
          this.publish(sessionId, {
            type: "conversation.active", session_id: sessionId, request_id: command.request_id,
            provider_connection_id: activeTurn.providerConnectionId, model: activeTurn.model,
            partial_text: "", tool_progress: [], phase: activeTurn.phase, started_at: activeTurn.startedAt,
          }, `conversation.active:${command.request_id}`);
        }
        this.publish(sessionId, {
          type: "conversation.phase",
          request_id: command.request_id,
          session_id: sessionId,
          phase: activeTurn.phase.phase,
          summary: activeTurn.phase.summary,
        }, `conversation.phase:${command.request_id}:accepted`);
          const executionContext = inboxEntry ? revalidateInboxContext(context, sessionId) : context;
          const result = await runWithRequestContext(executionContext, () =>
            this.options.turnHandler({
              sessionId,
              content: command.content,
              resumeLatestUser: command.resume_latest_user === true,
              providerConnectionId: command.provider_connection_id,
              model: command.model,
              targetArtifactId: command.target_artifact_id,
              ...(command.max_tool_rounds !== undefined ? { maxToolRounds: Math.max(1, Math.min(MAX_TURN_TOOL_ROUNDS, command.max_tool_rounds)) } : {}),
              ...(command.max_tool_calls !== undefined ? { maxToolCalls: Math.max(1, Math.min(MAX_TURN_TOOL_CALLS, command.max_tool_calls)) } : {}),
              turnLease,
              turnOwnerId: `conversation-websocket:${process.pid}:${command.request_id}`,
              turnRequestId: command.request_id,
              signal: activeTurn.controller.signal,
              onStarted: ({ userMessage, providerConnectionId, model, checkpointId }) => {
                activeTurn.providerConnectionId = providerConnectionId || "";
                activeTurn.model = model || "";
                activeTurn.checkpointId = checkpointId;
                updateConversationRequestReceiptCheckpoint({
                  receipt: requestReceipt,
                  leaseId: turnLease.lease_id,
                  checkpointId: checkpointId || null,
                });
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
              onReasoningDelta: (text) => {
                this.queueReasoning(sessionId, activeTurn, text);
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
                  arguments: publicConversationActionValue(progress.arguments),
                  result: publicConversationActionValue(progress.result),
                  error_code: progress.error_code,
                  created_at: progress.created_at,
                  completed_at: progress.completed_at,
                };
                const previousProgress = activeTurn.toolProgress.get(progress.action_id);
                const mergedPayload = { ...previousProgress, ...Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined)) };
                activeTurn.toolProgress.set(progress.action_id, mergedPayload);
                this.publish(sessionId, mergedPayload, `conversation.tool:${progress.action_id}:${progress.status}`);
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
              onDesktopCapability: (request, signal) => this.requestDesktopCapability(request, command.request_id, signal || activeTurn.controller.signal),
            }),
          );
          this.flushDelta(sessionId, activeTurn);
          this.flushReasoning(sessionId, activeTurn);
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
              code: terminalStatus === "error"
                ? result.terminalErrorCode || "conversation_failed"
                : terminalStatus === "blocked"
                  ? "conversation_blocked"
                  : "conversation_incomplete",
              message: conversationTerminalMessage(result, terminalStatus),
            }),
          };
          completeConversationRequestReceipt({
            receipt: requestReceipt,
            leaseId: turnLease.lease_id,
            checkpointId: activeTurn.checkpointId || null,
            terminalType,
            terminalPayload: runtime.terminalEvent,
          });
          this.publish(sessionId, runtime.terminalEvent, `${terminalType}:${command.request_id}`);
        } catch (error) {
          this.flushDelta(sessionId, activeTurn);
          this.flushReasoning(sessionId, activeTurn);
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
          completeConversationRequestReceipt({
            receipt: requestReceipt,
            leaseId: turnLease.lease_id,
            checkpointId: activeTurn.checkpointId || null,
            terminalType: String(runtime.terminalEvent.type),
            terminalPayload: runtime.terminalEvent,
          });
          this.publish(
            sessionId,
            runtime.terminalEvent,
            `${interruptedByUser ? "conversation.interrupted" : "conversation.error"}:${command.request_id}`,
          );
        } finally {
          this.flushDelta(sessionId, activeTurn);
          this.flushReasoning(sessionId, activeTurn);
          this.stopProviderWaitHeartbeat(activeTurn);
          if (runtime.activeTurn === activeTurn) runtime.activeTurn = null;
          releaseConversationTurnLease(turnLease);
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
      await runtime.commandChain;
  }

}
