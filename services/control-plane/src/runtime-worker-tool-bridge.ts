import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { SessionRecord } from "./types.js";
import type { RuntimeWorkerJob, RuntimeWorkerToolBridgeManifest, RuntimeWorkerToolCall, RuntimeWorkerToolResult } from "./runtime-protocol.js";
import { webHostScopeKeyForSession } from "./agent-dag-web-host-circuit.js";
import { createConversationWebTurnState, executeConversationTool, getConversationToolDefinitions, restoreConversationWebTurnState } from "./conversation-tools.js";
import { conversationActionArgumentsDigest } from "./conversation-action-store.js";
import { getRuntimeJobRecord, saveRuntimeJobRecord } from "./runtime/runtime-job-store.js";
import { getSession } from "./session-store.js";
import { prepareToolImageInput } from "./conversation-image-evidence.js";
import { getProviderConnection } from "./provider-connection-store.js";
import { getAgentTask } from "./agent-orchestration-store.js";

export function createRuntimeWorkerToolBridge(input: {
  job: RuntimeWorkerJob;
  session: SessionRecord;
  allowedTools: string[];
  assertActive: () => void;
  signal?: AbortSignal;
  onProgress?: Parameters<typeof executeConversationTool>[0]["onProgress"];
  onDesktopCapability?: (request: import("./conversation-tools.js").ConversationDesktopCapabilityRequest, signal?: AbortSignal) => void | Promise<void>;
}) {
  const workspaceId = input.session.workspace_id || "default";
  // The socket handler runs outside the chat's auth context. Bind the trusted
  // actor here; Worker-supplied identity never becomes permission authority.
  const runInContext = AsyncLocalStorage.snapshot();
  const ceiling = new Set(input.allowedTools.filter(name => name !== "agent_task_context_read" && input.job.harness.allowed_tools.includes(name)));
  const manifest: RuntimeWorkerToolBridgeManifest = {
    bridge_id: input.job.tool_bridge?.bridge_id || randomUUID(),
    session_id: input.session.session_id,
    workspace_id: workspaceId,
    tools: getConversationToolDefinitions(workspaceId, ceiling, input.session),
  };
  const inFlight = new Map<string, { digest: string; result: Promise<RuntimeWorkerToolResult> }>();
  const payload = input.job.envelope.input_payload as Record<string, unknown>;
  const connection = input.job.harness.provider_connection?.connection_id ? getProviderConnection(input.job.harness.provider_connection.connection_id) : undefined;
  const task = typeof input.session.metadata?.agent_task_id === "string" ? getAgentTask(workspaceId, input.session.metadata.agent_task_id) : null;
  const webTurnState = createConversationWebTurnState(task?.budget.max_tool_rounds ?? (typeof payload.max_tool_rounds === "number" ? payload.max_tool_rounds : connection?.max_tool_rounds), webHostScopeKeyForSession(input.session));
  const restored = getRuntimeJobRecord(input.job.run_id, input.job.job_id)?.tool_bridge_requests;
  const actionIds = Object.values(restored || {}).flatMap(request => request.status === "completed" && request.result?.action_id ? [request.result.action_id] : []);
  if (Array.isArray(payload.completed_tool_results)) {
    for (const result of payload.completed_tool_results) if (result && typeof result.action_id === "string") actionIds.push(result.action_id);
  }
  restoreConversationWebTurnState(input.session, actionIds, webTurnState);
  const assertActive = () => {
    input.assertActive();
    input.signal?.throwIfAborted();
    const session = getSession(input.session.session_id);
    if (!session || (session.workspace_id || "default") !== workspaceId) throw new Error("Worker tool bridge session/workspace is no longer active.");
  };
  const executeInContext = async (call: RuntimeWorkerToolCall, assertTransportActive: () => void = () => {}): Promise<RuntimeWorkerToolResult> => {
    assertActive();
    assertTransportActive();
    if (!call || typeof call.call_id !== "string" || !call.call_id.trim() || call.call_id.length > 256 ||
      !manifest.tools.some(tool => tool.name === call.tool_name) || !ceiling.has(call.tool_name) ||
      !call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments) || Buffer.byteLength(JSON.stringify(call.arguments)) > 256 * 1024) {
      throw new Error("Worker tool request is malformed or not authorized by this job.");
    }
    const digest = conversationActionArgumentsDigest({ tool_name: call.tool_name, arguments: call.arguments });
    const running = inFlight.get(call.call_id);
    if (running) {
      if (running.digest !== digest) throw new Error("Worker tool request identity conflict.");
      const result = await running.result;
      assertActive();
      return result;
    }
    const record = getRuntimeJobRecord(input.job.run_id, input.job.job_id);
    if (!record || ["completed", "failed", "cancelled", "rejected"].includes(record.status)) throw new Error("Worker tool job is no longer active.");
    const prior = record.tool_bridge_requests && Object.hasOwn(record.tool_bridge_requests, call.call_id) ? record.tool_bridge_requests[call.call_id] : undefined;
    if (prior) {
      if (prior.digest !== digest) throw new Error("Worker tool request identity conflict.");
      if (prior.status === "completed" && prior.result) return prior.result;
      throw new Error("Worker tool request outcome is unknown after interruption; review its action before retrying.");
    }
    if (Object.keys(record.tool_bridge_requests || {}).length >= 1024) throw new Error("Worker tool bridge request limit reached.");
    // Persist before dispatch. Recovery must never replay an uncertain mutation.
    record.tool_bridge_requests = { ...record.tool_bridge_requests, [call.call_id]: { digest, status: "pending" } };
    saveRuntimeJobRecord(record);
    const result = (async (): Promise<RuntimeWorkerToolResult> => {
      assertActive();
      const controller = new AbortController();
      const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal;
      const guard = () => {
        try { assertActive(); assertTransportActive(); signal.throwIfAborted(); }
        catch (error) { controller.abort(error); throw error; }
      };
      const timer = setInterval(() => {
        try { guard(); } catch (error) { controller.abort(error); }
      }, 100);
      try {
        const executed = await executeConversationTool({
          session: getSession(input.session.session_id)!,
          call: { id: `${input.job.job_id}:${call.call_id}`, name: call.tool_name, arguments: call.arguments },
          turnRequestId: input.job.job_id,
          allowedToolNames: ceiling,
          toolSearchAllowedNames: ceiling,
          webTurnState,
          signal,
          onProgress: async progress => { guard(); await input.onProgress?.(progress); guard(); },
          onDesktopCapability: input.onDesktopCapability ? async request => { guard(); await input.onDesktopCapability!(request, signal); guard(); } : undefined,
        });
        const output = { content: executed.content, is_error: executed.is_error, action_id: executed.action_id };
        guard();
        const current = getRuntimeJobRecord(input.job.run_id, input.job.job_id)!;
        current.tool_bridge_requests = { ...current.tool_bridge_requests, [call.call_id]: { digest, status: "completed", result: output } };
        saveRuntimeJobRecord(current);
        return output;
      } finally { clearInterval(timer); }
    })();
    inFlight.set(call.call_id, { digest, result });
    try { return await result; }
    finally { inFlight.delete(call.call_id); }
  };
  return { manifest, execute: (call: RuntimeWorkerToolCall, assertTransportActive?: () => void) => runInContext(async () => {
    const output = await executeInContext(call, assertTransportActive);
    assertActive();
    assertTransportActive?.();
    const images = prepareToolImageInput({ sessionId: input.session.session_id, connection: connection || undefined,
      model: input.job.harness.runtime_agent_ref || "selected native model",
      history: [{ role: "tool_results", results: [{ tool_call_id: call.call_id, tool_name: call.tool_name, action_id: output.action_id || call.call_id, content: output.content, is_error: output.is_error }] }],
    }).map(({ data, mime_type, attachment_id }) => ({ data, mime_type, attachment_id }));
    return images.length ? { ...output, images } : output;
  }) };
}
