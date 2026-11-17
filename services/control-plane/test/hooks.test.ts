import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { hookMatches, inspectWorkspaceHooks, loadHooks, parseHooksDocument, HOOKS_RUN_SCOPE } from "../src/hooks/config.js";
import { runPostToolUseHooks, runPreToolUseHooks, runStopHooks, runPreCompactHooks, runSubagentStopHooks, runNotificationHooks, type HookContext } from "../src/hooks/engine.js";
import { HookExecutionError, runHookCommand } from "../src/hooks/runner.js";
import type { HookDefinition, HookInvocation, HookResponse } from "../src/hooks/types.js";

function hook(event: HookDefinition["event"], over: Partial<HookDefinition> = {}): HookDefinition {
  return { id: `h-${event}`, event, source: "user", matcher: "*", type: "command", command: ["x"], timeout_ms: 1000, required: false, on_error: "allow", ...over };
}
function ctx(hooks: HookDefinition[], respond: (h: HookDefinition) => HookResponse | Error, extra: Partial<HookContext> = {}) {
  const audit: HookInvocation[] = [];
  const context: HookContext = { sessionId: "s1", hooks, audit: (i) => { audit.push(i); },
    runner: async (h) => { const r = respond(h); if (r instanceof Error) throw r; return r; }, ...extra };
  return { context, audit };
}

test("matcher supports exact, alternation, glob and regex", () => {
  assert.equal(hookMatches("*", "a"), true);
  assert.equal(hookMatches("read_file|write_file", "write_file"), true);
  assert.equal(hookMatches("workspace_*", "workspace_search"), true);
  assert.equal(hookMatches("workspace_*", "web_fetch"), false);
  assert.equal(hookMatches("/^web_(fetch|search)$/", "web_search"), true);
  assert.equal(hookMatches("/(/", "x"), false);
});

test("PreToolUse deny blocks and audits", async () => {
  const { context, audit } = ctx([hook("PreToolUse", { matcher: "rm" })], () => ({ decision: "deny", reason: "no rm" }));
  assert.deepEqual(await runPreToolUseHooks(context, "rm", {}), { action: "deny", reason: "no rm" });
  assert.equal((await runPreToolUseHooks(context, "ls", {})).action, "allow");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].decision, "deny");
});

test("updated_input is revalidated", async () => {
  const validate = (_: string, input: Record<string, unknown>) => { if (typeof input.path !== "string") throw new Error("path must be string"); };
  const ok = ctx([hook("PreToolUse")], () => ({ updated_input: { path: "a" } }), { validateInput: validate });
  assert.deepEqual(await runPreToolUseHooks(ok.context, "t", { path: "b" }), { action: "allow", input: { path: "a" } });
  const bad = ctx([hook("PreToolUse")], () => ({ updated_input: { path: 1 } }), { validateInput: validate });
  const outcome = await runPreToolUseHooks(bad.context, "t", { path: "b" });
  assert.equal(outcome.action, "deny");
});

test("ask routes to approval", async () => {
  const asked: string[] = [];
  const yes = ctx([hook("PreToolUse")], () => ({ decision: "ask", reason: "sure?" }),
    { requestApproval: async (r) => { asked.push(r.tool_name); return true; } });
  assert.equal((await runPreToolUseHooks(yes.context, "t", {})).action, "allow");
  assert.deepEqual(asked, ["t"]);
  const no = ctx([hook("PreToolUse")], () => ({ decision: "ask" }), { requestApproval: async () => false });
  assert.equal((await runPreToolUseHooks(no.context, "t", {})).action, "deny");
  assert.equal((await runPreToolUseHooks(ctx([hook("PreToolUse")], () => ({ decision: "ask" })).context, "t", {})).action, "deny");
});

test("PostToolUse additional_context is bounded", async () => {
  const { context } = ctx([hook("PostToolUse")], () => ({ additional_context: "x".repeat(10_000) }));
  const out = await runPostToolUseHooks(context, "t", {}, { content: { ok: true }, is_error: false });
  assert.equal(out.additional_context?.length, 4000);
});

test("Stop continuation is bounded to 3", async () => {
  const { context } = ctx([hook("Stop")], () => ({ continue: true, reason: "more" }));
  let forced = 0;
  while ((await runStopHooks(context, forced)).continue) forced += 1;
  assert.equal(forced, 3);
});

test("failure policy: Pre required denies, optional and Post allow", async () => {
  const boom = new HookExecutionError("timeout", "slow");
  const req = ctx([hook("PreToolUse", { required: true, on_error: "deny" })], () => boom);
  assert.equal((await runPreToolUseHooks(req.context, "t", {})).action, "deny");
  assert.equal(req.audit[0].outcome, "timeout");
  const opt = ctx([hook("PreToolUse")], () => new Error("crash"));
  assert.equal((await runPreToolUseHooks(opt.context, "t", {})).action, "allow");
  assert.equal(opt.audit[0].outcome, "error");
  const post = ctx([hook("PostToolUse")], () => new Error("crash"));
  assert.deepEqual(await runPostToolUseHooks(post.context, "t", {}, { content: {}, is_error: false }), {});
});

test("parse defaults: required Pre defaults on_error to deny; timeout clamped; shell strings rejected", () => {
  const doc = JSON.stringify({ hooks: { PreToolUse: [
    { command: ["a"], required: true, timeout_ms: 999999 }, { command: "rm -rf /" }, { type: "http", url: "http://127.0.0.1:1/h" }] } });
  const hooks = parseHooksDocument(doc, "user", "u");
  assert.equal(hooks.length, 2);
  assert.equal(hooks[0].on_error, "deny");
  assert.equal(hooks[0].timeout_ms, 120_000);
});

test("untrusted workspace hooks are not loaded until the content hash is approved", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-ws-"));
  fs.mkdirSync(path.join(root, ".my-mate"));
  const body = JSON.stringify({ hooks: { Stop: [{ command: ["node", "-v"] }] } });
  fs.writeFileSync(path.join(root, ".my-mate", "hooks.json"), body);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-data-"));
  const approved = new Set<string>();
  const trust = (s: { digest: string }) => approved.has(s.digest);
  const before = loadHooks({ workspaceId: "w", workspaceRoot: root, dataDir: empty, trust });
  assert.equal(before.length, 0);
  const status = inspectWorkspaceHooks("w", root, trust);
  assert.equal(status.approved, false);
  approved.add(status.digest!);
  assert.equal(loadHooks({ workspaceId: "w", workspaceRoot: root, dataDir: empty, trust }).length, 1);
  fs.writeFileSync(path.join(root, ".my-mate", "hooks.json"), body.replace("-v", "-p"));
  assert.equal(loadHooks({ workspaceId: "w", workspaceRoot: root, dataDir: empty, trust }).length, 0);
  assert.equal(HOOKS_RUN_SCOPE, "hooks.run");
});

test("command runner pipes JSON on stdin, parses stdout and enforces timeout", async () => {
  const echo = hook("PreToolUse", { command: [process.execPath, "-e",
    "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.stringify({decision:'deny',reason:JSON.parse(d).tool_name})))"], timeout_ms: 30_000 });
  const payload = { hook_event_name: "PreToolUse" as const, session_id: "s", conversation_id: "s", workspace_id: null, workspace_root: null, tool_name: "abc" };
  assert.deepEqual(await runHookCommand(echo, payload), { decision: "deny", reason: "abc" });
  const slow = hook("PreToolUse", { command: [process.execPath, "-e", "setTimeout(()=>{},10000)"], timeout_ms: 4_000 });
  await assert.rejects(runHookCommand(slow, payload), (e: HookExecutionError) => e.kind === "timeout");
});

test("PreCompact can veto with a reason", async () => {
  const { context } = ctx([hook("PreCompact")], () => ({ decision: "deny", reason: "keep full history" }));
  const out = await runPreCompactHooks(context, { trigger: "auto", estimated_tokens: 10 });
  assert.equal(out.vetoed, "keep full history");
});

test("PreCompact additional_instructions are bounded and cannot veto otherwise", async () => {
  let seen: unknown;
  const { context } = ctx([hook("PreCompact")], () => ({ additional_instructions: "k".repeat(9_000) }),
    { runner: async (_h, payload) => { seen = payload; return { additional_instructions: "k".repeat(9_000) }; } });
  const out = await runPreCompactHooks(context, { trigger: "auto" });
  assert.equal(out.vetoed, undefined);
  assert.equal(out.additional_instructions?.length, 2000);
  assert.equal((seen as { hook_event_name: string }).hook_event_name, "PreCompact");
});

test("SubagentStop payload carries ids and status; continue is capped at 3", async () => {
  const payloads: Array<Record<string, unknown>> = [];
  const { context } = ctx([hook("SubagentStop")], () => ({}), {
    agentId: "a1", dagId: "d1", nodeId: "n1",
    runner: async (_h, payload) => { payloads.push(payload as never); return { continue: true, reason: "more" }; },
  });
  let forced = 0;
  while ((await runSubagentStopHooks(context, { status: "completed", subagent_session_id: "s9" }, forced)).continue) forced += 1;
  assert.equal(forced, 3);
  assert.equal(payloads[0]!.agent_id, "a1");
  assert.equal(payloads[0]!.dag_id, "d1");
  assert.equal(payloads[0]!.node_id, "n1");
  assert.equal(payloads[0]!.subagent_status, "completed");
  assert.equal(payloads[1]!.stop_hook_active, true);
});

test("Notification is fire-and-forget and never throws", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const { context } = ctx([hook("Notification"), hook("Notification", { id: "bad" })], () => ({}), {
    runner: async (h, payload) => { seen.push(payload as never); if (h.id === "bad") throw new Error("boom"); return { decision: "deny" }; },
  });
  assert.equal(runNotificationHooks(context, "approval_needed", "needs you"), undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.notification_type, "approval_needed");
  assert.equal(seen[0]!.message, "needs you");
});
