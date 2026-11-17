import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resetTestRoot } from "./helpers.js";
import { upsertProviderConnection, recordProviderConnectionVerification } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { saveSession } from "../src/session-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { generateProviderConversationReply, streamProviderConversationReply } from "../src/conversation-provider.js";
import { waitForHumanInput } from "../src/human-input.js";
import { createConversationAction } from "../src/conversation-action-store.js";
import { providerInstructionText } from "./provider-instruction-text.js";

const SCRIPT = `let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{
const p=JSON.parse(d);require('fs').appendFileSync(__LOG__,JSON.stringify(p)+'\\n');
const mode=__MODE__;
if(p.hook_event_name==='PreCompact'&&mode==='veto')console.log(JSON.stringify({decision:'deny',reason:'keep history'}));
else if(p.hook_event_name==='PreCompact'&&mode==='instruct')console.log(JSON.stringify({additional_instructions:'HOOK_EXTRA_GUIDANCE'}));
else console.log('{}');});`;

function setupHooks(events: string[], mode = ""): { log: () => Array<Record<string, unknown>>; restore: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-sites-"));
  const script = path.join(dir, "h.cjs");
  const logFile = path.join(dir, "log.jsonl");
  fs.writeFileSync(script, SCRIPT.replace('__LOG__', JSON.stringify(logFile)).replace('__MODE__', JSON.stringify(mode)));
  fs.writeFileSync(path.join(dir, "hooks.json"), JSON.stringify({ hooks: Object.fromEntries(events.map((e) => [e, [{ command: ["node", script] }]])) }));
  const prev = { dir: process.env.MY_MATE_DATA_DIR, log: process.env.HOOK_LOG, mode: process.env.HOOK_MODE };
  process.env.MY_MATE_DATA_DIR = dir; process.env.HOOK_LOG = logFile; process.env.HOOK_MODE = mode;
  return {
    log: () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
    restore: () => {
      for (const [k, v] of [["MY_MATE_DATA_DIR", prev.dir], ["HOOK_LOG", prev.log], ["HOOK_MODE", prev.mode]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    },
  };
}
interface HookToolInput { session: { workspace_id?: string; session_id: string }; call: { id: string; name: string }; turnRequestId?: string;
  onDesktopCapability?: (request: Record<string, unknown>) => void | Promise<void> }
const settle = () => new Promise((resolve) => setTimeout(resolve, 1500));

function connect(model: string, compression = false) {
  const connection = upsertProviderConnection({ connection_id: model, name: model, agent_runtime: "codex", provider: "openai-compatible",
    protocol: "openai-compatible", base_url: "https://fixture.invalid", models: [model], default_model: model,
    credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "hook-site-secret", status: "active", metadata: {},
    ...(compression ? { context_compression_enabled: true, context_compression_threshold_percent: 50,
      model_descriptors: [{ model, context_window: 4_096, max_output_tokens: 1_024 }], max_output_tokens: 1_024 } : {}) } as never);
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "f", duration_ms: 1, model });
  return createSession({ initial_message: "go", provider_connection_id: model, model });
}
const chat = (model: string, text: string) => Response.json({ model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: text } }] });

async function compactionRun(mode: string) {
  resetTestRoot();
  const hooks = setupHooks(["PreCompact"], mode);
  try {
    const model = `hook-compact-${mode}`;
    const session = connect(model, true);
    createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: `Constraint: ${"KEEP ".repeat(1_500)}` } });
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Continue." } });
    const summaryPrompts: string[] = [];
    await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id), toolsEnabled: false,
      fetchImpl: async (_u, init) => {
        const body = providerInstructionText(JSON.parse(String(init?.body)));
        const isSummary = body.startsWith("Compress a long-running task conversation");
        if (isSummary) summaryPrompts.push(body);
        return chat(model, isSummary ? "short summary" : "ok");
      } });
    return { summaryPrompts, events: hooks.log().map((p) => p.hook_event_name) };
  } finally { hooks.restore(); }
}

test("PreCompact veto skips the summary request", async () => {
  const out = await compactionRun("veto");
  assert.ok(out.events.includes("PreCompact"));
  assert.equal(out.summaryPrompts.length, 0);
});

test("PreCompact additional_instructions reach the summary prompt", async () => {
  const out = await compactionRun("instruct");
  assert.equal(out.summaryPrompts.length, 1);
  assert.match(out.summaryPrompts[0]!, /HOOK_EXTRA_GUIDANCE/u);
});

test("SubagentStop runs for a subagent session and Stop does not", async () => {
  resetTestRoot();
  const hooks = setupHooks(["Stop", "SubagentStop"]);
  try {
    const session = connect("hook-subagent");
    session.metadata = { ...session.metadata, subagent: true, agent_dag_id: "dag-1", agent_task_id: "node-1" };
    saveSession(session);
    await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id), toolsEnabled: false,
      fetchImpl: async () => chat("hook-subagent", "done") });
    const events = hooks.log();
    assert.ok(events.some((p) => p.hook_event_name === "SubagentStop" && p.dag_id === "dag-1" && p.node_id === "node-1" && p.subagent_status === "completed"));
    assert.ok(!events.some((p) => p.hook_event_name === "Stop"));
  } finally { hooks.restore(); }
});

test("Notification fires once per approval and once for human_input", async () => {
  resetTestRoot();
  const hooks = setupHooks(["Notification"]);
  try {
    const session = connect("hook-notify");
    let round = 0;
    const toolRound = (id: string, name: string) => new Response([
      'data: {"model":"hook-notify","choices":[{"delta":{"tool_calls":[{"index":0,"id":"' + id + '","type":"function","function":{"name":"' + name + '","arguments":"{}"}}]},"finish_reason":null}]}\n\n',
      'data: {"model":"hook-notify","choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n', "data: [DONE]\n\n",
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    const fetchImpl: typeof fetch = async () => { round += 1; return toolRound(`call_${round}`, "web_fetch"); };
    let approvals = 0;
    await streamProviderConversationReply({
      session, messages: listSessionMessages(session.session_id), fetchImpl, onDelta: () => {}, allowedToolNames: ["web_fetch"],
      onDesktopCapability: () => { approvals += 1; },
      toolExecutor: async ({ session: s, call, turnRequestId, onDesktopCapability }: HookToolInput) => {
        const action = createConversationAction({ workspaceId: s.workspace_id || "default", sessionId: s.session_id, toolCallId: call.id,
          toolName: call.name, turnRequestId, arguments: { question: "Which environment?" }, riskLevel: "T1" });
        const request = { action_id: action.action_id, session_id: s.session_id, type: "capability.approve", capability_id: call.name,
          executor: "worker", risk_level: "T2", arguments: {} };
        await onDesktopCapability?.(request);
        await onDesktopCapability?.(request);
        const content = { ok: true, waiting_for_human: true, question: "Which environment?" };
        waitForHumanInput(action);
        return { tool_call_id: call.id, tool_name: call.name, action_id: action.action_id, is_error: false, content };
      },
    } as never);
    await settle();
    const notes = hooks.log().filter((p) => p.hook_event_name === "Notification");
    assert.equal(approvals, 2, "the host callback still receives every request");
    assert.equal(notes.filter((p) => p.notification_type === "approval_needed").length, 1);
    assert.equal(notes.filter((p) => p.notification_type === "human_input").length, 1);
  } finally { hooks.restore(); }
});
