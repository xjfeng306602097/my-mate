/**
 * Scripted offline Provider used by `--fixture` runs and tests. It speaks the
 * OpenAI chat-completions wire format: "reference" applies the task's reference
 * operations through workspace_apply_operations, then answers; "noop" answers
 * without touching the workspace.
 */
import type { BenchTask } from "./types.js";

export type FixtureAgent = "reference" | "noop";

export const FIXTURE_CONNECTION_ID = "bench-fixture";
export const FIXTURE_MODEL = "bench-fixture-model";

export function createFixtureFetch(task: BenchTask, agent: FixtureAgent): typeof fetch {
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as { messages?: Array<{ role?: string }> };
    const afterTools = (body.messages || []).some(message => message.role === "tool");
    const usage = { prompt_tokens: 1200, completion_tokens: 40, prompt_tokens_details: { cached_tokens: afterTools ? 900 : 0 } };
    if (agent === "reference" && !afterTools && task.reference_operations?.length) {
      return Response.json({
        model: FIXTURE_MODEL,
        choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{
          id: "fixture-apply", type: "function",
          function: { name: "workspace_apply_operations", arguments: JSON.stringify({
            idempotency_key: `bench-${task.instance_id}`, operations: task.reference_operations }) },
        }] } }],
        usage,
      });
    }
    return Response.json({
      model: FIXTURE_MODEL,
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: agent === "reference" ? "Applied the fix." : "No change needed." } }],
      usage,
    });
  };
}
