import { appendAuditEvent } from "../audit-store.js";
import { loadHooks, hookMatches } from "./config.js";
import { defaultHookRunner } from "./runner.js";
import {
  HOOK_MAX_COMPACT_INSTRUCTIONS_CHARS, HOOK_MAX_CONTEXT_CHARS, HOOK_MAX_STOP_CONTINUATIONS,
  type HookDefinition, type HookEventName, type HookInvocation, type HookPayload, type HookResponse, type HookRunner,
} from "./types.js";

export interface HookContext {
  sessionId: string;
  conversationId?: string;
  workspaceId?: string | null;
  /** Only set when the workspace is user-bound; project hooks are never loaded otherwise. */
  workspaceRoot?: string | null;
  agentId?: string;
  dagId?: string;
  nodeId?: string;
  /** Test/host seams. */
  hooks?: HookDefinition[];
  runner?: HookRunner;
  audit?: (invocation: HookInvocation, ctx: HookContext) => void;
  validateInput?: (toolName: string, input: Record<string, unknown>) => void;
  /** Routes an "ask" decision into the host approval flow. Absent means deny. */
  requestApproval?: (request: { hook_id: string; tool_name: string; tool_input: Record<string, unknown>; reason: string }) => Promise<boolean>;
  signal?: AbortSignal;
}

function payloadFor(event: HookEventName, ctx: HookContext, extra: Partial<HookPayload> = {}): HookPayload {
  return {
    hook_event_name: event, session_id: ctx.sessionId, conversation_id: ctx.conversationId || ctx.sessionId,
    workspace_id: ctx.workspaceId ?? null, workspace_root: ctx.workspaceRoot ?? null,
    ...(ctx.agentId ? { agent_id: ctx.agentId } : {}), ...(ctx.dagId ? { dag_id: ctx.dagId } : {}),
    ...(ctx.nodeId ? { node_id: ctx.nodeId } : {}), ...extra,
  };
}

const auditQueue = new Map<string, { ctx: HookContext; items: HookInvocation[] }>();
let auditScheduled = false;

/** Batches invocations into one chained audit append per session per tick (appendAuditEvent rereads the chain). */
function defaultAudit(invocation: HookInvocation, ctx: HookContext): void {
  const key = `${ctx.workspaceId || ""}|${ctx.sessionId}`;
  const entry = auditQueue.get(key) || { ctx, items: [] };
  entry.items.push(invocation);
  auditQueue.set(key, entry);
  if (auditScheduled) return;
  auditScheduled = true;
  setImmediate(flushHookAudit);
}

export function flushHookAudit(): void {
  auditScheduled = false;
  const batches = [...auditQueue.values()];
  auditQueue.clear();
  for (const { ctx, items } of batches) {
    try {
      const failed = items.some((i) => i.outcome !== "ok");
      appendAuditEvent({
        workspaceId: ctx.workspaceId || undefined, principalId: ctx.sessionId, principalType: "service",
        action: "hook.invoke", method: "HOOK", path: `hooks/${items[0].event}`, resourceType: "hook", resourceId: items[0].hook_id,
        outcome: failed ? "error" : items.some((i) => i.decision === "deny") ? "denied" : "allowed",
        statusCode: failed ? 500 : 200,
        metadata: { invocations: JSON.stringify(items.slice(0, 50).map((i) => ({ event: i.event, hook_id: i.hook_id, source: i.source,
          duration_ms: i.duration_ms, outcome: i.outcome, decision: i.decision, ...(i.error ? { error: i.error.slice(0, 300) } : {}) }))) },
      });
    } catch { /* audit must never break the turn */ }
  }
}

function selected(event: HookEventName, ctx: HookContext, toolName?: string): HookDefinition[] {
  const all = ctx.hooks ?? loadHooks({ workspaceId: ctx.workspaceId, workspaceRoot: ctx.workspaceRoot });
  return all.filter((h) => h.event === event && (toolName === undefined || hookMatches(h.matcher, toolName)));
}

/** Runs one hook with the failure policy applied. */
async function invoke(hook: HookDefinition, payload: HookPayload, ctx: HookContext): Promise<HookResponse> {
  const started = Date.now();
  const emit = (outcome: HookInvocation["outcome"], decision: string, error?: string) =>
    (ctx.audit || defaultAudit)({ hook_id: hook.id, event: hook.event, source: hook.source, duration_ms: Date.now() - started,
      outcome, decision, ...(error ? { error } : {}) }, ctx);
  try {
    const response = await (ctx.runner || defaultHookRunner)(hook, payload, ctx.signal);
    emit("ok", response.decision || (response.continue ? "continue" : "none"));
    return response;
  } catch (error) {
    const timeout = (error as { kind?: string }).kind === "timeout";
    emit(timeout ? "timeout" : "error", hook.on_error, (error as Error).message);
    // Pre denies only when on_error=deny (the default for required Pre hooks); Post/Stop default to allow.
    return hook.on_error === "deny"
      ? { decision: "deny", reason: `Hook ${hook.id} failed (${timeout ? "timeout" : "error"}).` }
      : {};
  }
}

export type PreToolUseOutcome =
  | { action: "allow"; input: Record<string, unknown> }
  | { action: "deny"; reason: string };

export async function runPreToolUseHooks(ctx: HookContext, toolName: string, toolInput: Record<string, unknown>): Promise<PreToolUseOutcome> {
  let input = toolInput;
  for (const hook of selected("PreToolUse", ctx, toolName)) {
    const response = await invoke(hook, payloadFor("PreToolUse", ctx, { tool_name: toolName, tool_input: input }), ctx);
    let decision = response.decision;
    const reason = response.reason || `Blocked by hook ${hook.id}.`;
    if (decision === "ask") {
      const approved = ctx.requestApproval
        ? await ctx.requestApproval({ hook_id: hook.id, tool_name: toolName, tool_input: input, reason }).catch(() => false)
        : false;
      if (!approved) return { action: "deny", reason: `${reason} (approval ${ctx.requestApproval ? "declined" : "unavailable"})` };
      decision = "allow";
    }
    if (decision === "deny") return { action: "deny", reason };
    if (response.updated_input) {
      try { ctx.validateInput?.(toolName, response.updated_input); }
      catch (error) { return { action: "deny", reason: `Hook ${hook.id} returned invalid updated_input: ${(error as Error).message}` }; }
      input = response.updated_input;
    }
  }
  return { action: "allow", input };
}

export async function runPostToolUseHooks(
  ctx: HookContext, toolName: string, toolInput: Record<string, unknown>, result: { content: Record<string, unknown>; is_error: boolean },
): Promise<{ additional_context?: string; flagged?: string }> {
  const notes: string[] = [];
  let flagged: string | undefined;
  for (const hook of selected("PostToolUse", ctx, toolName)) {
    const response = await invoke(hook, payloadFor("PostToolUse", ctx,
      { tool_name: toolName, tool_input: toolInput, tool_result: result.content, tool_is_error: result.is_error }), ctx);
    if (response.additional_context) notes.push(response.additional_context);
    if (response.decision === "deny") flagged = response.reason || `Flagged by hook ${hook.id}.`;
  }
  const joined = notes.join("\n").slice(0, HOOK_MAX_CONTEXT_CHARS);
  return { ...(joined ? { additional_context: joined } : {}), ...(flagged ? { flagged } : {}) };
}

/** `forced` = continuations already forced this turn; capped at HOOK_MAX_STOP_CONTINUATIONS. */
export async function runStopHooks(ctx: HookContext, forced: number): Promise<{ continue: boolean; reason?: string }> {
  if (forced >= HOOK_MAX_STOP_CONTINUATIONS) return { continue: false };
  for (const hook of selected("Stop", ctx)) {
    const response = await invoke(hook, payloadFor("Stop", ctx, { stop_hook_active: forced > 0 }), ctx);
    if (response.continue === true) {
      return { continue: true, reason: (response.reason || "A Stop hook requested more work.").slice(0, HOOK_MAX_CONTEXT_CHARS) };
    }
  }
  return { continue: false };
}

/** SubagentStop: same continuation semantics and cap as Stop; payload names the finished sub-agent. */
export async function runSubagentStopHooks(
  ctx: HookContext, info: { status: string; subagent_session_id?: string }, forced: number,
): Promise<{ continue: boolean; reason?: string }> {
  if (forced >= HOOK_MAX_STOP_CONTINUATIONS) return { continue: false };
  for (const hook of selected("SubagentStop", ctx)) {
    const response = await invoke(hook, payloadFor("SubagentStop", ctx, { stop_hook_active: forced > 0,
      subagent_status: info.status, ...(info.subagent_session_id ? { subagent_session_id: info.subagent_session_id } : {}) }), ctx);
    if (response.continue === true) {
      return { continue: true, reason: (response.reason || "A SubagentStop hook requested more work.").slice(0, HOOK_MAX_CONTEXT_CHARS) };
    }
  }
  return { continue: false };
}

/** PreCompact: may veto (with reason) or add bounded summary instructions. */
export async function runPreCompactHooks(
  ctx: HookContext, info: { trigger: "auto" | "in_loop"; estimated_tokens?: number },
): Promise<{ vetoed?: string; additional_instructions?: string }> {
  const notes: string[] = [];
  for (const hook of selected("PreCompact", ctx)) {
    const response = await invoke(hook, payloadFor("PreCompact", ctx, { compaction_trigger: info.trigger,
      ...(info.estimated_tokens === undefined ? {} : { estimated_tokens: info.estimated_tokens }) }), ctx);
    if (response.decision === "deny") return { vetoed: (response.reason || `Compaction vetoed by hook ${hook.id}.`).slice(0, HOOK_MAX_CONTEXT_CHARS) };
    if (response.additional_instructions) notes.push(response.additional_instructions);
  }
  const joined = notes.join("\n").slice(0, HOOK_MAX_COMPACT_INSTRUCTIONS_CHARS);
  return joined ? { additional_instructions: joined } : {};
}

/** Notification: fire-and-forget, no decision; never throws and never delays the turn. */
export function runNotificationHooks(ctx: HookContext, type: "approval_needed" | "human_input" | "blocked", message: string): void {
  const hooks = selected("Notification", ctx);
  for (const hook of hooks) {
    void invoke(hook, payloadFor("Notification", ctx, { notification_type: type, message: message.slice(0, 1_000) }), ctx).catch(() => undefined);
  }
}

/** UserPromptSubmit / SessionStart: returns additional context, or a block reason (prompt only). */
export async function runPromptHooks(ctx: HookContext, event: "UserPromptSubmit" | "SessionStart", prompt?: string):
  Promise<{ additional_context?: string; blocked?: string }> {
  const notes: string[] = [];
  for (const hook of selected(event, ctx)) {
    const response = await invoke(hook, payloadFor(event, ctx, prompt === undefined ? {} : { prompt }), ctx);
    if (event === "UserPromptSubmit" && response.decision === "deny") return { blocked: response.reason || `Blocked by hook ${hook.id}.` };
    if (response.additional_context) notes.push(response.additional_context);
  }
  const joined = notes.join("\n").slice(0, HOOK_MAX_CONTEXT_CHARS);
  return joined ? { additional_context: joined } : {};
}
