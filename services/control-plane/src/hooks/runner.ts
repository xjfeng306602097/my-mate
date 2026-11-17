import { spawnIsolated } from "../spawn-isolated.js";
import { HOOK_MAX_OUTPUT_BYTES, type HookDefinition, type HookPayload, type HookResponse } from "./types.js";

export class HookExecutionError extends Error {
  constructor(readonly kind: "error" | "timeout", message: string) { super(message); }
}

const SAFE_ENV = ["PATH", "PATHEXT", "SystemRoot", "SYSTEMROOT", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG"];

export function parseHookResponse(stdout: string): HookResponse {
  const text = stdout.trim();
  if (!text) return {};
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new HookExecutionError("error", "Hook stdout was not valid JSON."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HookExecutionError("error", "Hook response must be a JSON object.");
  const v = value as Record<string, unknown>;
  const out: HookResponse = {};
  if (v.decision === "allow" || v.decision === "deny" || v.decision === "ask") out.decision = v.decision;
  else if (v.decision !== undefined) throw new HookExecutionError("error", "Hook decision must be allow, deny or ask.");
  if (typeof v.reason === "string") out.reason = v.reason;
  if (typeof v.additional_context === "string") out.additional_context = v.additional_context;
  if (typeof v.additional_instructions === "string") out.additional_instructions = v.additional_instructions;
  if (typeof v.continue === "boolean") out.continue = v.continue;
  if (v.updated_input && typeof v.updated_input === "object" && !Array.isArray(v.updated_input)) out.updated_input = v.updated_input as Record<string, unknown>;
  return out;
}

/** Single swap point for process launch; routed through the platform isolation helper. */
export function spawnHookProcess(hook: HookDefinition, payload: HookPayload, cwd?: string) {
  const [exe, ...args] = hook.command || [];
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV) if (process.env[key] !== undefined) env[key] = process.env[key];
  env.MY_MATE_HOOK_EVENT = payload.hook_event_name;
  return spawnIsolated(exe, args, { cwd, env, input: JSON.stringify(payload), timeoutMs: hook.timeout_ms, maxBuffer: HOOK_MAX_OUTPUT_BYTES });
}

export async function runHookCommand(hook: HookDefinition, payload: HookPayload, cwd?: string): Promise<HookResponse> {
  let result;
  try { result = await spawnHookProcess(hook, payload, cwd); }
  catch (error) { throw new HookExecutionError("error", (error as Error).message); }
  if (result.timedOut) throw new HookExecutionError("timeout", `Hook timed out after ${hook.timeout_ms}ms.`);
  if (result.code !== 0) throw new HookExecutionError("error", `Hook exited with code ${result.code}.`);
  if (result.stdout.length >= HOOK_MAX_OUTPUT_BYTES) throw new HookExecutionError("error", "Hook output exceeded the bound.");
  return parseHookResponse(result.stdout);
}

function httpAllowed(url: URL): boolean {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  const allow = (process.env.MY_MATE_HOOK_HTTP_ALLOWLIST || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  return allow.includes(host);
}

export async function runHookHttp(hook: HookDefinition, payload: HookPayload): Promise<HookResponse> {
  let url: URL;
  try { url = new URL(hook.url || ""); } catch { throw new HookExecutionError("error", "Hook URL is invalid."); }
  if (!httpAllowed(url)) throw new HookExecutionError("error", "Hook URL host is not loopback or allowlisted.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), hook.timeout_ms);
  try {
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(payload), signal: controller.signal, redirect: "error" });
    if (!response.ok) throw new HookExecutionError("error", `Hook HTTP status ${response.status}.`);
    return parseHookResponse((await response.text()).slice(0, HOOK_MAX_OUTPUT_BYTES));
  } catch (error) {
    if (error instanceof HookExecutionError) throw error;
    throw new HookExecutionError(controller.signal.aborted ? "timeout" : "error", (error as Error).message);
  } finally { clearTimeout(timer); }
}

export function defaultHookRunner(hook: HookDefinition, payload: HookPayload): Promise<HookResponse> {
  return hook.type === "http" ? runHookHttp(hook, payload) : runHookCommand(hook, payload, payload.workspace_root || undefined);
}
