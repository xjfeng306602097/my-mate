import fs from "node:fs";
import path from "node:path";
import { boundedExecutionOutput } from "./execution-output.js";
import { conversationWorkspaceSessionId, ensureConversationCodingTransactionAsync } from "./conversation-coding-workspace.js";
import { getWorkspaceShellSessions, type WorkspaceShellSessions } from "./workspace-shell-sessions.js";
import { normalizeWorkspacePathScope, type WorkspacePathScope } from "./workspace-scope-policy.js";
import type { SessionRecord } from "./types.js";

export const WORKSPACE_SHELL_TOOL_NAMES = ["workspace_shell_exec", "workspace_shell_close"] as const;

function bad(message: string): Error { return Object.assign(new Error(message), { code: "invalid_arguments" }); }

/** A shell sees the whole sandbox overlay, so it is only available to unrestricted write scopes. */
function unrestricted(scopes: WorkspacePathScope[]): boolean {
  return scopes.every((s) => s.read_globs?.includes("**/*") && s.write_globs?.includes("**/*"));
}

export async function runWorkspaceShellExec(input: {
  session: SessionRecord; command?: string; argv?: string[]; cwd?: string; env?: Record<string, string>;
  network?: "none" | "public"; timeoutSeconds?: number; signal?: AbortSignal;
  workspaceScopes?: WorkspacePathScope[]; manager?: WorkspaceShellSessions;
}): Promise<Record<string, unknown>> {
  const scopes = input.workspaceScopes || [normalizeWorkspacePathScope(null, { read: true, write: true })];
  if (!unrestricted(scopes)) {
    return { ok: false, error_code: "workspace_shell_scope_unsupported", error: "workspace_shell_exec needs an unrestricted Workspace scope; use workspace_run_command for scoped Agents." };
  }
  if (!input.command && !input.argv?.length) throw bad("Provide command or argv.");
  if ((input.command?.length || 0) > 32_000 || (input.argv?.length || 0) > 200) throw bad("Shell input exceeds the bounded schema.");
  for (const [name, value] of Object.entries(input.env || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(name) || value.length > 4_000) throw bad("Invalid environment entry.");
  }
  let cwd: string | undefined;
  if (input.cwd && input.cwd !== ".") {
    const rel = input.cwd.replace(/[\\]/gu, "/").replace(/^\/+/u, "");
    if (rel.split("/").some((p) => p === "..")) throw bad("cwd must stay inside the Workspace.");
    cwd = `/workspace/${rel}`;
  }
  const transaction = await ensureConversationCodingTransactionAsync(input.session);
  const cache = path.join(path.dirname(transaction.sandbox_root), "dependency-cache", "npm");
  fs.mkdirSync(cache, { recursive: true });
  const started = Date.now();
  const network = input.network === "public" ? "public" : "none";
  const base = { ok: true, transaction_id: transaction.transaction_id, network: network === "public" ? "public" : "disabled" };
  try {
    const output = await (input.manager || getWorkspaceShellSessions()).exec({
      sessionId: conversationWorkspaceSessionId(input.session), userId: input.session.created_by,
      workspaceRoot: transaction.sandbox_root, dependencyCache: cache, network, signal: input.signal,
      command: input.command, argv: input.argv, env: input.env, cwd, timeoutSeconds: input.timeoutSeconds,
    });
    return { ...base, exit_code: 0, ...boundedExecutionOutput(input.session.session_id, output), shell: output.container, duration_ms: Date.now() - started };
  } catch (error) {
    const d = (error && typeof error === "object" ? error : {}) as Record<string, unknown>;
    const out = boundedExecutionOutput(input.session.session_id, { stdout: String(d.stdout || ""), stderr: String(d.stderr || ""),
      ...(d.stdout_ref ? { stdout_ref: d.stdout_ref as never } : {}), ...(d.stderr_ref ? { stderr_ref: d.stderr_ref as never } : {}) });
    const code = typeof d.code === "number" ? d.code : null;
    return { ...base, ok: false, error_code: d.code === "ETIMEDOUT" ? "workspace_shell_timeout" : typeof d.code === "string" && d.code.startsWith("workspace_") ? d.code : "workspace_shell_failed",
      exit_code: code, ...out, error: String(d.message || "Shell command failed."), duration_ms: Date.now() - started };
  }
}

export async function runWorkspaceShellClose(input: { session: SessionRecord; manager?: WorkspaceShellSessions }): Promise<Record<string, unknown>> {
  const closed = await (input.manager || getWorkspaceShellSessions()).closeSession(conversationWorkspaceSessionId(input.session));
  return { ok: true, closed };
}
