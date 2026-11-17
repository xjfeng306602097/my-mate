export const HOOK_EVENTS = ["PreToolUse", "PostToolUse", "Stop", "UserPromptSubmit", "SessionStart", "PreCompact", "SubagentStop", "Notification"] as const;
export type HookEventName = (typeof HOOK_EVENTS)[number];
export type HookSource = "project" | "user" | "plugin";

export const HOOK_DEFAULT_TIMEOUT_MS = 30_000;
export const HOOK_MAX_TIMEOUT_MS = 120_000;
export const HOOK_MAX_OUTPUT_BYTES = 64 * 1024;
export const HOOK_MAX_CONTEXT_CHARS = 4_000;
export const HOOK_MAX_STOP_CONTINUATIONS = 3;
export const HOOK_MAX_COMPACT_INSTRUCTIONS_CHARS = 2_000;

export interface HookDefinition {
  id: string;
  event: HookEventName;
  source: HookSource;
  /** Tool-name regex (`/re/` or bare) or glob (`*`, `?`). Empty/`*` matches all. Ignored for non-tool events. */
  matcher: string;
  type: "command" | "http";
  /** argv array; no shell. */
  command?: string[];
  url?: string;
  timeout_ms: number;
  required: boolean;
  on_error: "allow" | "deny";
}

export interface HookPayload {
  hook_event_name: HookEventName;
  session_id: string;
  conversation_id: string;
  workspace_id: string | null;
  workspace_root: string | null;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_result?: Record<string, unknown>;
  tool_is_error?: boolean;
  prompt?: string;
  agent_id?: string;
  dag_id?: string;
  node_id?: string;
  stop_hook_active?: boolean;
  /** PreCompact. */
  compaction_trigger?: "auto" | "in_loop";
  estimated_tokens?: number;
  /** SubagentStop. */
  subagent_status?: string;
  subagent_session_id?: string;
  /** Notification. */
  notification_type?: "approval_needed" | "human_input" | "blocked";
  message?: string;
}

export interface HookResponse {
  decision?: "allow" | "deny" | "ask";
  reason?: string;
  updated_input?: Record<string, unknown>;
  additional_context?: string;
  /** Stop only. */
  continue?: boolean;
  /** PreCompact only: extra guidance appended to the summary prompt (bounded). */
  additional_instructions?: string;
}

export interface HookInvocation {
  hook_id: string;
  event: HookEventName;
  source: HookSource;
  duration_ms: number;
  outcome: "ok" | "error" | "timeout";
  decision: string;
  error?: string;
}

export type HookRunner = (hook: HookDefinition, payload: HookPayload, signal?: AbortSignal) => Promise<HookResponse>;
