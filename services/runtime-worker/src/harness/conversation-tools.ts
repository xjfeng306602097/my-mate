import { randomUUID } from "node:crypto";
import type { HarnessClient, RuntimeWorkerJob, RuntimeWorkerToolResult } from "../types.js";

export function createConversationTools(job: RuntimeWorkerJob, emit: Parameters<HarnessClient["execute"]>[1], signal: AbortSignal, context?: Parameters<HarnessClient["execute"]>[3]) {
  const manifest = job.tool_bridge;
  if (!manifest) return null;
  if (!context?.executeTool) throw Object.assign(new Error("The authenticated conversation tool bridge is unavailable on this Worker transport."), { code: "runtime_worker_tool_bridge_unavailable" });
  if (manifest.workspace_id !== job.provision.workspace.workspace_id || manifest.tools.some(tool => !job.harness.allowed_tools.includes(tool.name))) {
    throw new Error("Worker tool manifest exceeds the job's fixed tool/workspace scope.");
  }
  return {
    definitions: manifest.tools,
    async execute(name: string, args: Record<string, unknown>, callId = `mcp:${randomUUID()}`): Promise<RuntimeWorkerToolResult> {
      signal.throwIfAborted();
      if (!manifest.tools.some(tool => tool.name === name)) return { content: { ok: false, code: "runtime_worker_tool_not_authorized" }, is_error: true };
      const source = { provider: job.harness.agent_runtime, model: job.harness.runtime_agent_ref, native_event_id: callId, synthetic: false };
      await emit({ kind: "tool_call", summary: name, source, trace: { tool_call_id: callId }, inline_payload: { id: callId, name, input: args } });
      let result: RuntimeWorkerToolResult;
      try { result = await context.executeTool({ call_id: callId, tool_name: name, arguments: args }, signal); }
      catch (error) {
        signal.throwIfAborted();
        throw Object.assign(new Error(`Worker tool bridge outcome requires review: ${error instanceof Error ? error.message : String(error)}`), { code: "runtime_worker_tool_bridge_outcome_unknown" });
      }
      signal.throwIfAborted();
      if (result.content.requires_review === true) throw Object.assign(new Error("Worker tool bridge action requires review before continuing."), { code: "runtime_worker_tool_bridge_outcome_unknown" });
      await emit({ kind: "tool_result", summary: `${name}: ${result.is_error ? "failed" : "completed"}`, source, trace: { tool_call_id: callId }, inline_payload: { id: callId, name, input: args, result: result.content, is_error: result.is_error, action_id: result.action_id } });
      return result;
    },
  };
}
