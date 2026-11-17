import { getCapabilityRegistry } from "../capability-registry.js";
import { conversationWorkspaceSessionId } from "../conversation-coding-workspace.js";
import type { ConversationToolCall, ConversationToolResult } from "../conversation-tools.js";
import type { SessionRecord } from "../types.js";
import { getActiveSessionWorkspaceBinding } from "../workspace-binding-store.js";
import { runPostToolUseHooks, runPreToolUseHooks, type HookContext } from "./engine.js";
import { loadHooks } from "./config.js";
import { runPromptHooks } from "./engine.js";
import { createConversationAction, getConversationAction, markConversationActionPendingApproval } from "../conversation-action-store.js";
import type { ConversationDesktopCapabilityRequest } from "../conversation-tools.js";

/** Turn start: SessionStart (first turn) and UserPromptSubmit hooks. */
export async function runTurnStartHooks(
  session: SessionRecord, messages: ReadonlyArray<{ role?: string; content?: unknown }>, firstTurn: boolean, signal?: AbortSignal,
): Promise<{ additional_context?: string; blocked?: string }> {
  const ctx = hookContextForSession(session, {}, signal);
  if (!ctx.hooks?.length) return {};
  const notes: string[] = [];
  if (firstTurn) {
    const start = await runPromptHooks(ctx, "SessionStart");
    if (start.additional_context) notes.push(start.additional_context);
  }
  const last = [...messages].reverse().find((m) => m.role === "user");
  const content = last?.content as { text?: unknown } | undefined;
  const prompt = typeof content?.text === "string" ? content.text : "";
  const submit = await runPromptHooks(ctx, "UserPromptSubmit", prompt.slice(0, 20_000));
  if (submit.blocked) return { blocked: submit.blocked };
  if (submit.additional_context) notes.push(submit.additional_context);
  return notes.length ? { additional_context: notes.join(String.fromCharCode(10)) } : {};
}

/** Hook "ask" decisions reuse the Conversation Action approval flow (one-time Desktop attestation). */
export function hookApprovalViaDesktop(
  session: SessionRecord, call: ConversationToolCall,
  onDesktopCapability: ((request: ConversationDesktopCapabilityRequest) => void | Promise<void>) | undefined, turnRequestId?: string | null,
): HookContext["requestApproval"] {
  if (!onDesktopCapability) return undefined;
  return async (request) => {
    const action = createConversationAction({
      workspaceId: session.workspace_id || "default", sessionId: session.session_id, toolCallId: `hook_ask_${call.id}`,
      toolName: call.name, turnRequestId, arguments: request.tool_input, idempotencyKey: null, riskLevel: "T2",
      executionPolicy: null, checkpointReadOnly: false, idempotencySourceActionId: null, executor: "desktop",
    } as Parameters<typeof createConversationAction>[0]);
    const pending = markConversationActionPendingApproval(action, { type: "capability.approve", capability_id: call.name,
      executor: "worker", risk_level: "T2", arguments: structuredClone(request.tool_input) });
    await onDesktopCapability({ action_id: pending.action_id, session_id: session.session_id, type: "capability.approve",
      capability_id: call.name, executor: "worker", risk_level: "T2", arguments: structuredClone(request.tool_input) });
    const attested = getConversationAction(session.session_id, pending.action_id);
    return attested?.status === "running" && attested.result?.approved === true;
  };
}

export interface HookScope { agentId?: string; dagId?: string; nodeId?: string; requestApproval?: HookContext["requestApproval"] }

export function hookContextForSession(session: SessionRecord, scope: HookScope = {}, signal?: AbortSignal): HookContext {
  let workspaceRoot: string | null = null;
  try {
    const binding = getActiveSessionWorkspaceBinding(conversationWorkspaceSessionId(session));
    if (binding && binding.status === "active") workspaceRoot = binding.root_path;
  } catch { /* no bound workspace: project hooks stay disabled */ }
  const workspaceId = session.workspace_id ?? null;
  const meta = session.metadata || {};
  const dagId = typeof meta.agent_dag_id === "string" ? meta.agent_dag_id : undefined;
  const nodeId = typeof meta.agent_task_id === "string" ? meta.agent_task_id : undefined;
  const ctx: HookContext = { sessionId: session.session_id, workspaceId, workspaceRoot, signal,
    ...(dagId ? { dagId } : {}), ...(nodeId ? { nodeId, agentId: nodeId } : {}), ...scope,
    validateInput: (name, input) => { if (getCapabilityRegistry().hasTool(name, workspaceId || undefined)) getCapabilityRegistry().validateToolArguments(name, input, workspaceId || undefined); } };
  // Resolve once per context so every event in a turn sees a consistent set.
  ctx.hooks = loadHooks({ workspaceId, workspaceRoot });
  return ctx;
}

/** Wraps one tool execution with PreToolUse / PostToolUse hooks. Pass-through when no hooks apply. */
export async function executeToolWithHooks(
  session: SessionRecord, call: ConversationToolCall, scope: HookScope, signal: AbortSignal | undefined,
  execute: (call: ConversationToolCall) => Promise<ConversationToolResult>,
): Promise<ConversationToolResult> {
  const ctx = hookContextForSession(session, scope, signal);
  if (!ctx.hooks?.length) return execute(call);
  const pre = await runPreToolUseHooks(ctx, call.name, call.arguments);
  if (pre.action === "deny") {
    return { tool_call_id: call.id, tool_name: call.name, action_id: "", is_error: true,
      content: { ok: false, code: "hook_denied", message: pre.reason } };
  }
  const result = await execute(pre.input === call.arguments ? call : { ...call, arguments: pre.input });
  const post = await runPostToolUseHooks(ctx, call.name, pre.input, { content: result.content, is_error: result.is_error });
  if (!post.additional_context && !post.flagged) return result;
  return { ...result, content: { ...result.content,
    ...(post.additional_context ? { hook_additional_context: post.additional_context } : {}),
    ...(post.flagged ? { hook_flag: post.flagged } : {}) } };
}
