import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { buildAgentHarnessResult } from "../src/harness/agent-result.js";
import { runRuntimeWorkerJob } from "../src/worker-runtime.js";
import { setClaudeAgentSdkQueryForTest } from "../src/harness/claude-agent-sdk.js";
import { buildJob } from "./worker-runtime.test.js";
import { runCommandHarness } from "../src/harness/command.js";
import { createTaskContextReader } from "../src/harness/task-context.js";
import { codexProviderConfigArgs } from "../src/harness/codex-provider-config.js";

const BRIDGE_IMAGE = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

for (const channel of ["stderr", "native_result"]) test(`Claude SDK preserves redacted native authentication diagnostics (${channel})`, async () => {
  const secret = "private-test-provider-value";
  setClaudeAgentSdkQueryForTest(params => (async function* () {
    assert.equal(params.options?.pathToClaudeCodeExecutable, "C:/configured/claude.exe");
    if (channel === "stderr") params.options?.stderr?.(`HTTP 401 invalid API key; api_key=${secret}`);
    else yield { type: "result", is_error: true, result: `HTTP 401 invalid API key; api_key=${secret}` };
    throw new Error("Claude Code process exited with code 1");
  })());
  try {
    const job = buildJob(); job.harness.agent_runtime = "claude-sdk";
    job.provision.env.ANTHROPIC_API_KEY = secret;
    job.provision.env.MY_MATE_CLAUDE_CODE_EXECUTABLE = "C:/configured/claude.exe";
    await assert.rejects(runRuntimeWorkerJob(job), (error: unknown) => {
      assert.equal((error as { code: string }).code, "provider_authentication_required");
      assert.match((error as Error).message, /HTTP 401/u);
      assert.doesNotMatch((error as Error).message, /private-test-provider-value/u);
      return true;
    });
  } finally { setClaudeAgentSdkQueryForTest(null); }
});

test("command harness spills output beyond four MiB and publishes a readable complete artifact", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-large-command-"));
  const fixture = path.join(root, "large.mjs");
  fs.writeFileSync(fixture, "process.stdout.write('x'.repeat(5*1024*1024));process.stderr.write('diagnostic');");
  const job = buildJob();
  job.provision.env.MY_MATE_WORKSPACE = root;
  try {
    const result = await runCommandHarness(job, `${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)}`);
    assert.equal(result.reports.at(-1)?.status, "completed");
    const content = result.handoffs?.[0]?.content as { output: string; output_is_preview: boolean; process_output: { stdout: { bytes: number; sha256: string; storage_uri: string } } };
    assert.equal(content.output_is_preview, true);
    assert.ok(Buffer.byteLength(content.output) <= 8192);
    const reference = content.process_output.stdout;
    assert.equal(reference.bytes, 5 * 1024 * 1024);
    const file = path.join(root, reference.storage_uri.replace("workspace://", ""));
    const raw = fs.readFileSync(file);
    assert.equal(raw.length, reference.bytes);
    assert.equal(createHash("sha256").update(raw).digest("hex"), reference.sha256);
  } finally {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function addFrozenContext(job: ReturnType<typeof buildJob>) {
  const serialized = JSON.stringify({ mission_inputs: { requirement: "must read" }, state_input: { data: "input|".repeat(5000) } });
  const snapshot = { context_ref: `sha256:${createHash("sha256").update(serialized).digest("hex")}`, serialized, size_bytes: Buffer.byteLength(serialized), required: true };
  (job.envelope.input_payload as Record<string, unknown>).task_context_snapshot = snapshot;
  job.harness.allowed_tools = ["agent_task_context_read"];
  return snapshot;
}

test("Codex custom Responses providers pin the endpoint and credential name without argv secrets", () => {
  const connection = { connection_id: "responses-fixture", agent_runtime: "codex", provider: "fixture", protocol: "openai-responses" as const,
    base_url: "https://example.com/v1", model: "configured-model", credential_source: "managed" as const, credential_env: "FIXTURE_API_KEY" };
  const args = codexProviderConfigArgs(connection, { FIXTURE_API_KEY: "fixture-secret-must-not-be-in-argv" });
  assert.ok(args.includes('model_providers.my_mate_connection.base_url="https://example.com/v1"'));
  assert.ok(args.includes('model_providers.my_mate_connection.env_key="FIXTURE_API_KEY"'));
  assert.ok(codexProviderConfigArgs({ ...connection, base_url: "https://example.com/" }, { FIXTURE_API_KEY: "fixture-key" }).includes('model_providers.my_mate_connection.base_url="https://example.com/v1"'));
  assert.equal(JSON.stringify(args).includes("fixture-secret-must-not-be-in-argv"), false);
  assert.deepEqual(codexProviderConfigArgs(null, {}), []);
  assert.throws(() => codexProviderConfigArgs({ ...connection, protocol: "openai-compatible" }, { FIXTURE_API_KEY: "key" }), { code: "codex_provider_protocol_unsupported" });
  assert.throws(() => codexProviderConfigArgs(connection, {}), { code: "provider_credential_missing" });
  assert.throws(() => codexProviderConfigArgs({ ...connection, base_url: "https://example.com/v1?token=hidden" }, { FIXTURE_API_KEY: "key" }), { code: "codex_provider_endpoint_invalid" });
});

function addBrowserBridge(job: ReturnType<typeof buildJob>) {
  job.harness.allowed_tools = ["browser_navigate"];
  job.tool_bridge = { bridge_id: "bridge-fixture", session_id: "chat-fixture", workspace_id: job.provision.workspace.workspace_id,
    tools: [{ name: "browser_navigate", description: "Open the current task's shared page", input_schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false } }] };
}

test("Codex dynamic browser tools use the scoped bridge and emit one native call/result", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-browser-codex-"));
  const fixture = path.join(root, "browser-appserver.mjs");
  fs.writeFileSync(fixture, [
    "import readline from 'node:readline';",
    "readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);",
    "if(m.method==='initialize') console.log(JSON.stringify({id:m.id,result:{}}));",
    "if(m.method==='model/list') console.log(JSON.stringify({id:m.id,result:{data:[{model:'account-default',isDefault:true}]}}));",
    "if(m.method==='thread/start'){if(m.params.dynamicTools[0]?.name!=='browser_navigate'||m.params.dynamicTools[0]?.inputSchema.required[0]!=='url')process.exit(42);console.log(JSON.stringify({id:m.id,result:{thread:{id:'browser-thread'}}}));}",
    "if(m.method==='turn/start'){console.log(JSON.stringify({id:m.id,result:{turn:{id:'browser-turn'}}}));console.log(JSON.stringify({method:'item/started',params:{item:{id:'native-browser',type:'dynamicToolCall',tool:'browser_navigate'}}}));console.log(JSON.stringify({id:500,method:'item/tool/call',params:{tool:'browser_navigate',callId:'native-browser',arguments:{url:'https://example.com'}}}));}",
    `if(m.id===500){if(!m.result.success||!JSON.parse(m.result.contentItems[0].text).browser_session_id||m.result.contentItems[1]?.type!=='inputImage'||m.result.contentItems[1]?.imageUrl!=='data:image/png;base64,${BRIDGE_IMAGE}')process.exit(43);console.log(JSON.stringify({method:'item/completed',params:{item:{id:'native-browser',type:'dynamicToolCall',tool:'browser_navigate',status:'completed'}}}));console.log(JSON.stringify({method:'item/completed',params:{item:{id:'answer',type:'agent_message',text:'Browser connected.'}}}));console.log(JSON.stringify({method:'turn/completed',params:{status:'completed'}}));}`,
    "});",
  ].join("\n"));
  try {
    const job = buildJob();
    job.harness.agent_runtime = "codex";
    addBrowserBridge(job);
    job.provision.env = { MY_MATE_CODEX_BIN: process.execPath, MY_MATE_CODEX_APP_SERVER_ARGS_JSON: JSON.stringify([fixture]), MY_MATE_WORKSPACE: root, MY_MATE_AGENT_TURN_TIMEOUT_MS: "5000" };
    const calls: unknown[] = [];
    const result = await runRuntimeWorkerJob(job, { executeTool: async call => { calls.push(call); return { content: { ok: true, browser_session_id: "shared-page" }, is_error: false, images: [{ data: BRIDGE_IMAGE, mime_type: "image/png", attachment_id: "shot" }] }; } });
    assert.deepEqual(calls, [{ call_id: "native-browser", tool_name: "browser_navigate", arguments: { url: "https://example.com" } }]);
    assert.equal(result.events.at(-1)?.kind, "worker.completed");
    assert.equal(result.evidence.filter(event => event.kind === "tool_call").length, 1);
    assert.equal(result.evidence.filter(event => event.kind === "tool_result").length, 1);
    assert.equal(JSON.stringify(result.evidence).includes(BRIDGE_IMAGE), false);
    await assert.rejects(runRuntimeWorkerJob(job), /bridge is unavailable/);
    job.provision.env.MY_MATE_CODEX_HARNESS = "command";
    await assert.rejects(runRuntimeWorkerJob(job), /command harness/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Claude MCP publishes real bridge schemas, delivers results and enforces budget before bridge execution", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-browser-sdk-"));
  try {
    for (const mode of ["success", "budget", "disconnect"]) {
      const budget = mode === "budget";
      const disconnected = mode === "disconnect";
      const job = buildJob();
      job.harness.agent_runtime = "glm";
      addBrowserBridge(job);
      const manifest = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../../../plugins/browser-core/my-mate.plugin.json'), 'utf8'));
      job.tool_bridge!.tools = manifest.capabilities.map((entry: { id: string; description: string; input_schema: Record<string, unknown> }) => ({ name: entry.id, description: entry.description, input_schema: entry.input_schema }));
      job.harness.allowed_tools = job.tool_bridge!.tools.map(entry => entry.name);
      job.provision.env = { GLM_API_KEY: "fixture-key", MY_MATE_GLM_ANTHROPIC_BASE_URL: "https://fixture.invalid/anthropic", MY_MATE_WORKSPACE: root };
      if (budget) (job.envelope.input_payload as Record<string, unknown>).max_tool_rounds = 1;
      let calls = 0;
      setClaudeAgentSdkQueryForTest(params => (async function* () {
        assert.ok(params.options?.allowedTools?.includes("mcp__conversation__browser_navigate"));
        const server = params.options?.mcpServers?.conversation;
        assert.ok(server?.type === "sdk");
        let respond: (message: { result: Record<string, unknown> }) => void = () => {};
        const transport = { onmessage: undefined as ((message: unknown) => void) | undefined, async start() {}, async close() {}, async send(message: { result: Record<string, unknown> }) { respond(message); } };
        await server.instance.connect(transport);
        const request = async (id: number, method: string, args: Record<string, unknown>) => {
          const response = new Promise<{ result: Record<string, unknown> }>(resolve => { respond = resolve; });
          transport.onmessage!({ jsonrpc: "2.0", id, method, params: args });
          return (await response).result;
        };
        try {
          await request(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "browser-test", version: "1" } });
          const listed = await request(2, "tools/list", {});
          assert.equal((listed.tools as Array<{ inputSchema: { properties: Record<string, unknown> } }>).length, manifest.capabilities.length);
          assert.ok((listed.tools as Array<{ inputSchema: { properties: Record<string, unknown> } }>)[0]!.inputSchema.properties.url);
          assert.equal((await request(20, "tools/call", { name: "browser_snapshot", arguments: {} })).isError, true);
          if (budget) {
            const nativeHook = params.options?.hooks?.PreToolUse?.[0]?.hooks[0];
            assert.ok(nativeHook);
            assert.deepEqual(await nativeHook({
              hook_event_name: "PreToolUse", tool_name: "mcp__conversation__browser_navigate",
              tool_input: { url: "https://example.com" }, tool_use_id: "sdk-browser",
              session_id: "fixture", transcript_path: "", cwd: root,
            }, "sdk-browser", { signal: new AbortController().signal }), {});
          }
          const first = await request(3, "tools/call", { name: "browser_navigate", arguments: { url: "https://example.com" } });
          assert.equal(first.isError, disconnected);
          if (disconnected) assert.equal(params.options?.abortController?.signal.aborted, true);
          else {
            assert.equal(JSON.parse((first.content as Array<{ text: string }>)[0]!.text).browser_session_id, "shared-page");
            assert.deepEqual((first.content as unknown[])[1], { type: "image", data: BRIDGE_IMAGE, mimeType: "image/png" });
          }
          if (budget) assert.equal((await request(4, "tools/call", { name: "browser_navigate", arguments: { url: "https://second.example.com" } })).isError, true);
          if (mode === "success") {
            assert.equal((await request(5, "tools/call", { name: "browser_snapshot", arguments: { browser_session_id: "shared-page" } })).isError, false);
            assert.equal((await request(6, "tools/call", { name: "browser_click", arguments: { browser_session_id: "shared-page", ref: "@e1" } })).isError, false);
          }
        } finally { await server.instance.close(); }
        yield { type: "assistant", message: { id: "answer", content: [{ type: "tool_use", id: "sdk-browser", name: "mcp__conversation__browser_navigate", input: { url: "https://example.com" } }, { type: "text", text: "Browser connected." }] } };
        yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "sdk-browser", content: "shared-page" }] } };
        yield { type: "result", subtype: "success", result: "Browser connected." };
      })());
      const events: Array<{ kind: string }> = [];
      const execute = runRuntimeWorkerJob(job, { emitEvidence: event => { events.push(event); }, executeTool: async () => { calls++; if (disconnected) throw new Error("manager disconnected"); return { content: { ok: true, browser_session_id: "shared-page" }, is_error: false, images: [{ data: BRIDGE_IMAGE, mime_type: "image/png", attachment_id: "shot" }] }; } });
      if (budget) await assert.rejects(execute, /budget.*exhausted/);
      else if (disconnected) await assert.rejects(execute, /outcome requires review/);
      else assert.equal((await execute).events.at(-1)?.kind, "worker.completed");
      assert.equal(calls, mode === "success" ? 3 : 1);
      assert.equal(events.filter(event => event.kind === "tool_call").length, calls);
      assert.equal(events.filter(event => event.kind === "tool_result").length, disconnected ? 0 : calls);
    }
  } finally { setClaudeAgentSdkQueryForTest(null); fs.rmSync(root, { recursive: true, force: true }); }
});

test("native command requires a terminal event while generic command uses explicit exit-code policy", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-command-terminal-"));
  const fixture = path.join(root, "partial.mjs");
  fs.writeFileSync(fixture, "console.log('partial model text');", "utf8");
  const previous = process.env.MY_MATE_WORKSPACE;
  process.env.MY_MATE_WORKSPACE = root;
  try {
    const job = buildJob();
    const command = `"${process.execPath}" "${fixture}"`;
    const native = await runCommandHarness(job, command, { terminalPolicy: "native_event", selectTerminalOutcome: () => null });
    assert.equal(native.reports.at(-1)?.terminal_outcome, "incomplete");
    assert.equal(native.reports.at(-1)?.status, "failed");
    assert.equal(native.handoffs, undefined);
    assert.match(fs.readFileSync(path.join(root, "artifacts", job.run_id, job.node_run_id, "harness-output.txt"), "utf8"), /partial model text/);
    const generic = await runCommandHarness(job, command, { terminalPolicy: "exit_code" });
    assert.equal(generic.reports.at(-1)?.status, "completed");
    assert.equal(generic.handoffs?.length, 1);
    const completed = await runCommandHarness(job, command, { terminalPolicy: "native_event", selectTerminalOutcome: () => "completed" });
    assert.equal(completed.handoffs?.length, 1);
    fs.writeFileSync(fixture, "process.exit(7);", "utf8");
    await assert.rejects(runCommandHarness(job, command, { terminalPolicy: "exit_code" }), /7/);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(runCommandHarness(job, command, { signal: controller.signal }), /abort/i);
  } finally {
    if (previous === undefined) delete process.env.MY_MATE_WORKSPACE;
    else process.env.MY_MATE_WORKSPACE = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Worker context reader enforces scope, page bounds, integrity, and unsupported harness admission", async () => {
  const job = buildJob();
  const snapshot = addFrozenContext(job);
  const evidence: Array<{ kind: string; inline_payload?: unknown }> = [];
  const reader = createTaskContextReader(job, async (event) => { evidence.push(event); })!;
  assert.equal(reader.wasRead(), false);
  assert.equal((await reader.read({ context_ref: "wrong" })).code, "agent_task_context_scope_invalid");
  assert.equal((await reader.read({ context_ref: snapshot.context_ref, offset: snapshot.serialized.length })).code, "invalid_arguments");
  assert.equal((await reader.read({ context_ref: snapshot.context_ref, max_chars: 16_001 })).code, "invalid_arguments");
  const first = await reader.read({ context_ref: snapshot.context_ref, max_chars: 160 });
  assert.equal(first.content, snapshot.serialized.slice(0, 160));
  assert.equal(first.next_offset, 160);
  assert.equal(reader.wasRead(), true);
  assert.equal((await reader.read({ context_ref: "wrong" })).ok, false);
  assert.equal(reader.wasRead(), false);
  assert.equal(evidence.filter((event) => event.kind === "tool_call").length, evidence.filter((event) => event.kind === "tool_result").length);
  await assert.rejects(runRuntimeWorkerJob(job), (error: unknown) => (error as { code: string }).code === "agent_task_context_reader_unavailable");
  snapshot.serialized += "tampered";
  assert.throws(() => createTaskContextReader(job, async () => {}), (error: unknown) => (error as { code: string }).code === "agent_task_context_integrity_failed");
});

test("Claude SDK exposes a real scoped MCP reader and prevents unread or failed-read completion", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-context-sdk-"));
  const previous = process.env.MY_MATE_WORKSPACE;
  process.env.MY_MATE_WORKSPACE = root;
  try {
    for (const mode of ["unread", "read", "failed"] as const) {
      const job = buildJob();
      job.harness.agent_runtime = "glm";
      job.provision.env = { GLM_API_KEY: "fixture-key", MY_MATE_GLM_ANTHROPIC_BASE_URL: "https://fixture.invalid/anthropic", MY_MATE_WORKSPACE: root };
      const snapshot = addFrozenContext(job);
      setClaudeAgentSdkQueryForTest((params) => (async function* () {
        assert.ok(String(params.prompt).length < 2000);
        assert.ok(params.options?.allowedTools?.includes("mcp__task_context__agent_task_context_read"));
        const configured = params.options?.mcpServers?.task_context;
        assert.ok(configured && configured.type === "sdk");
        let resolveResponse: (message: { result: Record<string, unknown> }) => void = () => {};
        const transport = {
          onmessage: undefined as ((message: unknown) => void) | undefined,
          async start() {},
          async close() {},
          async send(message: { result: Record<string, unknown> }) { resolveResponse(message); },
        };
        await configured.instance.connect(transport);
        const request = async (id: number, method: string, params: Record<string, unknown>) => {
          const response = new Promise<{ result: Record<string, unknown> }>((resolve) => { resolveResponse = resolve; });
          transport.onmessage!({ jsonrpc: "2.0", id, method, params });
          return (await response).result;
        };
        await request(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "worker-context-test", version: "1" } });
        try {
          if (mode !== "unread") {
            const result = await request(2, "tools/call", { name: "agent_task_context_read", arguments: { context_ref: mode === "failed" ? "foreign" : snapshot.context_ref, max_chars: 400 } });
            assert.equal(result.isError, mode === "failed");
            if (mode === "read") assert.equal(JSON.parse((result.content as Array<{ text: string }>)[0]!.text).content, snapshot.serialized.slice(0, 400));
          }
        } finally {
          await configured.instance.close();
        }
        yield { type: "assistant", message: { id: "answer", content: [{ type: "text", text: "Context considered." }], usage: { input_tokens: 10, output_tokens: 3 } } };
        yield { type: "result", subtype: "success", result: "Context considered.", usage: { input_tokens: 10, output_tokens: 3 } };
      })());
      const result = await runRuntimeWorkerJob(job);
      const terminal = result.events.at(-1)!;
      assert.ok(terminal.kind === "worker.completed" || terminal.kind === "worker.failed");
      assert.equal(terminal.report.terminal_outcome, mode === "read" ? "completed" : "incomplete");
      assert.equal(result.events.filter((event) => event.kind === "worker.handoff").length, mode === "read" ? 1 : 0);
      if (mode === "read") assert.ok(result.evidence.some((item) => item.kind === "tool_result" && (item.inline_payload as { name?: string }).name === "agent_task_context_read"));
    }
  } finally {
    setClaudeAgentSdkQueryForTest(null);
    if (previous === undefined) delete process.env.MY_MATE_WORKSPACE;
    else process.env.MY_MATE_WORKSPACE = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Codex app-server serves frozen context through its dynamic tool request", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-context-codex-"));
  const fixture = path.join(root, "context-appserver.mjs");
  fs.writeFileSync(fixture, [
    "import readline from 'node:readline';",
    "const rl=readline.createInterface({input:process.stdin});",
    "rl.on('line',line=>{const msg=JSON.parse(line);",
    "if(msg.method==='initialize') console.log(JSON.stringify({id:msg.id,result:{}}));",
    "if(msg.method==='model/list') console.log(JSON.stringify({id:msg.id,result:{data:[{id:'account-default',model:'account-default',isDefault:true}]}}));",
    "if(msg.method==='thread/start'){if(msg.params.dynamicTools[0]?.name!=='agent_task_context_read') process.exit(42); console.log(JSON.stringify({id:msg.id,result:{thread:{id:'context-thread'}}}));}",
    "if(msg.method==='turn/start'){console.log(JSON.stringify({id:msg.id,result:{turn:{id:'context-turn'}}})); const ref=msg.params.input[0].text.match(/context_ref=(sha256:[a-f0-9]+)/)[1]; console.log(JSON.stringify({id:500,method:'item/tool/call',params:{tool:'agent_task_context_read',callId:'context-call',arguments:{context_ref:ref,max_chars:300}}}));}",
    "if(msg.id===500){if(!msg.result.success||!JSON.parse(msg.result.contentItems[0].text).content.includes('must read')) process.exit(43); console.log(JSON.stringify({method:'item/completed',params:{item:{id:'answer',type:'agent_message',text:'Verified context.'}}})); console.log(JSON.stringify({method:'turn/completed',params:{status:'completed'}}));}",
    "});",
  ].join("\n"), "utf8");
  const previous = process.env.MY_MATE_WORKSPACE;
  process.env.MY_MATE_WORKSPACE = root;
  try {
    const job = buildJob();
    job.harness.agent_runtime = "codex";
    addFrozenContext(job);
    job.provision.env = { MY_MATE_CODEX_BIN: process.execPath, MY_MATE_CODEX_APP_SERVER_ARGS_JSON: JSON.stringify([fixture]), MY_MATE_WORKSPACE: root };
    const result = await runRuntimeWorkerJob(job);
    assert.equal(result.events.at(-1)?.kind, "worker.completed");
    const tools = result.evidence.filter((item) => item.kind === "tool_result");
    assert.equal(tools.length, 1);
    assert.equal((tools[0]!.inline_payload as { id: string }).id, "context-call");
  } finally {
    if (previous === undefined) delete process.env.MY_MATE_WORKSPACE;
    else process.env.MY_MATE_WORKSPACE = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("agent harness artifacts encode Windows-unsafe receipt identifiers without changing run identity", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-agent-artifact-"));
  const previousWorkspace = process.env.MY_MATE_WORKSPACE;
  process.env.MY_MATE_WORKSPACE = root;
  try {
    const job = buildJob();
    job.run_id = "conversation-worker:session:receipt";
    job.node_run_id = "conversation-turn:receipt";
    const result = buildAgentHarnessResult({ job, output: "fixture output", backend: "claude-sdk" });
    const artifact = result.reports.at(-1)?.artifacts[0];
    assert.equal(result.reports.at(-1)?.run_id, job.run_id);
    assert.equal(result.reports.at(-1)?.node_run_id, job.node_run_id);
    assert.ok(artifact);
    const relativeArtifactPath = artifact.storage_uri.replace("workspace://", "");
    assert.ok(!relativeArtifactPath.includes(":"));
    assert.ok(fs.existsSync(path.join(root, relativeArtifactPath)));
  } finally {
    if (previousWorkspace === undefined) delete process.env.MY_MATE_WORKSPACE;
    else process.env.MY_MATE_WORKSPACE = previousWorkspace;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Codex app-server harness preserves native tool, text, and usage evidence", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-codex-appserver-"));
  const fixture = path.join(root, "appserver-fixture.mjs");
  fs.writeFileSync(fixture, [
    "import readline from 'node:readline';",
    "if(process.env.OPENAI_API_KEY!=='fixture-codex-key') process.exit(42);",
    "const rl=readline.createInterface({input:process.stdin});",
    "rl.on('line',(line)=>{const msg=JSON.parse(line);",
    "if(msg.method==='initialize') console.log(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{}}));",
    "if(msg.method==='model/list'){if(process.env.FIXTURE_EXPECTED_MODEL)process.exit(46);console.log(JSON.stringify({id:msg.id,result:{data:process.env.FIXTURE_EMPTY_CATALOG?[]:[{id:'account-default',model:'account-default',isDefault:true}]}}));}",
    "if(msg.method==='thread/start'){if(msg.params.model!==(process.env.FIXTURE_EXPECTED_MODEL||'account-default')) process.exit(45);if(msg.params.sandbox!=='read-only') process.exit(43);console.log(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{thread:{id:'thread-fixture'}}}));}",
    "if(msg.method==='turn/start'){if(!msg.params.input[0].text.includes('TASK_CHECKPOINT_TOOL_HISTORY:')||!msg.params.input[0].text.includes('completed-read')) process.exit(44);",
    "console.log(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{turn:{id:'turn-fixture'}}}));",
    "console.log(JSON.stringify({jsonrpc:'2.0',method:'item/started',params:{item:{id:'tool-fixture',type:'commandExecution',command:'read fixture'}}}));",
    "console.log(JSON.stringify({jsonrpc:'2.0',method:'item/completed',params:{item:{id:'tool-fixture',type:'commandExecution',aggregatedOutput:'fixture value',exitCode:0}}}));",
    "console.log(JSON.stringify({jsonrpc:'2.0',method:'item/completed',params:{item:{id:'message-fixture',type:'agent_message',text:'fixture-token|42'}}}));",
    "console.log(JSON.stringify({jsonrpc:'2.0',method:'turn/completed',params:{status:'completed',usage:{input_tokens:10,output_tokens:3}}}));",
    "}});",
  ].join("\n"), "utf-8");
  const previous = {
    workspace: process.env.MY_MATE_WORKSPACE,
    mode: process.env.MY_MATE_CODEX_HARNESS,
    openaiApiKey: process.env.OPENAI_API_KEY,
  };
  process.env.MY_MATE_WORKSPACE = root;
  process.env.MY_MATE_CODEX_HARNESS = "app-server";
  process.env.OPENAI_API_KEY = "ambient-key-that-must-not-override-the-job";
  try {
    const job = buildJob();
    job.harness.agent_runtime = "codex";
    const envelope = job.envelope as Record<string, unknown>;
    const inputPayload = envelope.input_payload as Record<string, unknown>;
    envelope.input_payload = {
      ...inputPayload,
      completed_tool_results: [{ tool_call_id: "completed-read", tool_name: "read_file", input: { path: "README.md" }, result: { text: "already read" }, is_error: false }],
    };
    job.provision.env = {
      MY_MATE_CODEX_BIN: process.execPath,
      MY_MATE_CODEX_APP_SERVER_ARGS_JSON: JSON.stringify([fixture]),
      CODEX_API_KEY: "fixture-codex-key",
      MY_MATE_WORKSPACE: root,
    };
    const result = await runRuntimeWorkerJob(job);
    const native = result.evidence.filter((item) => item.source?.synthetic === false);
    assert.ok(native.some((item) => item.kind === "tool_call"));
    assert.ok(native.some((item) => item.kind === "tool_result"));
    const toolResult = native.find((item) => item.kind === "tool_result");
    const toolPayload = toolResult?.inline_payload as { checkpoint?: { checkpoint_id?: string }; effect_receipt?: { receipt_id?: string } };
    assert.match(String(toolPayload.checkpoint?.checkpoint_id), /^provider:/);
    assert.match(String(toolPayload.effect_receipt?.receipt_id), /^receipt:/);
    assert.ok(native.some((item) => item.kind === "model_turn" && (item.inline_payload as { phase?: string })?.phase === "checkpoint"));
    assert.equal(native.find((item) => item.kind === "model_text")?.summary, "fixture-token|42");
    assert.equal(native.find((item) => item.kind === "usage")?.usage?.total_tokens, 13);
    assert.equal(result.events.at(-1)?.kind, "worker.completed");
    job.harness.runtime_agent_ref = "pinned-model";
    job.provision.env.FIXTURE_EXPECTED_MODEL = "pinned-model";
    const pinned = await runRuntimeWorkerJob(job);
    assert.equal(pinned.events.at(-1)?.kind, "worker.completed", "an explicitly selected model must not be replaced by the account default");
    assert.ok(native.every(item => item.source?.model === "account-default"));
    assert.ok(pinned.evidence.filter(item => item.source?.synthetic === false).every(item => item.source?.model === "pinned-model"));
    job.harness.runtime_agent_ref = null;
    delete job.provision.env.FIXTURE_EXPECTED_MODEL;
    job.provision.env.FIXTURE_EMPTY_CATALOG = "1";
    await assert.rejects(runRuntimeWorkerJob(job), /no default model/);

  } finally {
    for (const [key, value] of Object.entries(previous)) {
      const envName = key === "workspace" ? "MY_MATE_WORKSPACE"
        : key === "mode" ? "MY_MATE_CODEX_HARNESS"
          : "OPENAI_API_KEY";
      if (value === undefined) delete process.env[envName];
      else process.env[envName] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Codex app-server preserves partial output without completing failed or interrupted turns", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-codex-terminal-"));
  const fixture = path.join(root, "appserver-fixture.mjs");
  fs.writeFileSync(fixture, [
    "import readline from 'node:readline';",
    "const rl=readline.createInterface({input:process.stdin});",
    "rl.on('line',(line)=>{const msg=JSON.parse(line);",
    "if(msg.method==='initialize') console.log(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{}}));",
    "if(msg.method==='model/list') console.log(JSON.stringify({id:msg.id,result:{data:[{id:'account-default',model:'account-default',isDefault:true}]}}));",
    "if(msg.method==='thread/start') console.log(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{thread:{id:'thread-fixture'}}}));",
    "if(msg.method==='turn/start'){console.log(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{turn:{id:'turn-fixture'}}}));console.log(JSON.stringify({jsonrpc:'2.0',method:'item/agentMessage/delta',params:{item_id:'partial',delta:'partial output'}}));console.log(JSON.stringify({jsonrpc:'2.0',method:'turn/completed',params:{status:process.env.FIXTURE_TERMINAL_STATUS}}));}",
    "});",
  ].join("\n"), "utf-8");
  const previous = { mode: process.env.MY_MATE_CODEX_HARNESS, workspace: process.env.MY_MATE_WORKSPACE };
  process.env.MY_MATE_CODEX_HARNESS = "app-server";
  process.env.MY_MATE_WORKSPACE = root;
  try {
    for (const [status, expected] of [["failed", "worker.failed"], ["interrupted", "worker.cancelled"], ["incomplete", "worker.failed"]] as const) {
      const job = buildJob();
      job.harness.agent_runtime = "codex";
      job.provision.env = {
        MY_MATE_CODEX_BIN: process.execPath,
        MY_MATE_CODEX_APP_SERVER_ARGS_JSON: JSON.stringify([fixture]),
        MY_MATE_WORKSPACE: root,
        FIXTURE_TERMINAL_STATUS: status,
      };
      const result = await runRuntimeWorkerJob(job);
      assert.equal(result.evidence.find((event) => event.kind === "model_text")?.summary, "partial output");
      assert.equal(result.events.at(-1)?.kind, expected);
      assert.equal(result.events.some((event) => event.kind === "worker.handoff"), false);
    }
  } finally {
    if (previous.mode === undefined) delete process.env.MY_MATE_CODEX_HARNESS;
    else process.env.MY_MATE_CODEX_HARNESS = previous.mode;
    if (previous.workspace === undefined) delete process.env.MY_MATE_WORKSPACE;
    else process.env.MY_MATE_WORKSPACE = previous.workspace;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("native harnesses enforce exhausted budgets without rejecting remaining budget", async () => {
  let queryInvoked = false;
  setClaudeAgentSdkQueryForTest(((params) => {
    queryInvoked = true;
    return (async function* () { yield params; })();
  }) as Parameters<typeof setClaudeAgentSdkQueryForTest>[0]);
  try {
    const claude = buildJob();
    claude.harness.agent_runtime = "claude-sdk";
    (claude.envelope.input_payload as Record<string, unknown>).max_tool_rounds = 1;
    (claude.envelope.input_payload as Record<string, unknown>).accumulated_tool_rounds = 1;
    await assert.rejects(runRuntimeWorkerJob(claude), (error: unknown) => (error as { code?: string }).code === "runtime_worker_tool_budget_exhausted");
    assert.equal(queryInvoked, false);

    const remaining = buildJob();
    remaining.harness.agent_runtime = "claude-sdk";
    remaining.provision.env.ANTHROPIC_BASE_URL = "https://fixture.invalid/anthropic";
    remaining.provision.env.MY_MATE_CLAUDE_CODE_EXECUTABLE = "";
    (remaining.envelope.input_payload as Record<string, unknown>).max_tool_rounds = 2;
    (remaining.envelope.input_payload as Record<string, unknown>).accumulated_tool_rounds = 1;
    const result = await runRuntimeWorkerJob(remaining);
    const terminal = result.events.at(-1);
    assert.equal(terminal?.kind, "worker.failed");
    assert.ok(terminal && "report" in terminal);
    assert.equal(terminal.report.terminal_outcome, "incomplete");
    assert.equal(queryInvoked, true);

    queryInvoked = false;
    remaining.provision.env.MY_MATE_CLAUDE_CODE_EXECUTABLE = "C:/configured/claude.exe";
    await assert.rejects(runRuntimeWorkerJob(remaining), { code: "runtime_worker_tool_budget_requires_direct_boundary" });
    remaining.provision.env.MY_MATE_CLAUDE_CODE_EXECUTABLE = "";
    remaining.provision.env.ANTHROPIC_BASE_URL = "https://api.anthropic.com/";
    await assert.rejects(runRuntimeWorkerJob(remaining), { code: "runtime_worker_tool_budget_requires_direct_boundary" });
    remaining.provision.env.MY_MATE_CLAUDE_HARNESS = "command";
    await assert.rejects(runRuntimeWorkerJob(remaining), { code: "runtime_worker_tool_budget_requires_direct_boundary" });
    assert.equal(queryInvoked, false);
  } finally {
    setClaudeAgentSdkQueryForTest(null);
  }
});

for (const runtime of ["claude-sdk", "glm"] as const) test(`bundled Claude Code enforces the ${runtime} tool budget for allowed native tools`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-claude-budget-"));
  const first = path.join(root, "first.txt");
  const second = path.join(root, "second.txt");
  fs.writeFileSync(first, "first-tool-ran");
  fs.writeFileSync(second, "second-tool-ran");
  const intent = "Fixture tool budget acceptance.";
  const requests: Array<{ messages: unknown[]; tools: Array<{ name: string }> }> = [];
  const server = createServer(async (request, response) => {
    if (!request.url?.startsWith("/v1/messages")) {
      response.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    if (!payload.stream) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ id: "msg_auxiliary", type: "message", role: "assistant", model: payload.model, content: [{ type: "text", text: "Fixture" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
      return;
    }
    const isMainTurn = JSON.stringify(payload.messages[0]).includes(intent);
    if (isMainTurn) requests.push(payload);
    const turn = isMainTurn ? requests.length : 3;
    const content = turn < 3
      ? { type: "tool_use", id: `toolu_fixture_${turn}`, name: "Read", input: {} }
      : { type: "text", text: "" };
    const events = [
      { type: "message_start", message: { id: `msg_fixture_${turn}`, type: "message", role: "assistant", model: "claude-sonnet-4-5-20250929", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
      ...(turn === 1 ? [
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial fixture output." } },
        { type: "content_block_stop", index: 0 },
      ] : []),
      { type: "content_block_start", index: turn === 1 ? 1 : 0, content_block: content },
      { type: "content_block_delta", index: turn === 1 ? 1 : 0, delta: turn < 3
        ? { type: "input_json_delta", partial_json: JSON.stringify({ file_path: turn === 1 ? first : second }) }
        : { type: "text_delta", text: "Fixture complete." } },
      { type: "content_block_stop", index: turn === 1 ? 1 : 0 },
      { type: "message_delta", delta: { stop_reason: turn < 3 ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } },
      { type: "message_stop" },
    ];
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const job = buildJob();
    job.envelope.intent = intent;
    job.harness.agent_runtime = runtime;
    job.harness.runtime_agent_ref = runtime === "glm" ? "glm-5.2" : "claude-sonnet-4-5-20250929";
    job.harness.allowed_tools = ["Read"];
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    job.provision.env = {
      MY_MATE_WORKSPACE: root,
      MY_MATE_CLAUDE_HARNESS: "agent-sdk",
      MY_MATE_GLM_HARNESS: "agent-sdk",
      MY_MATE_CLAUDE_CODE_EXECUTABLE: "",
      MY_MATE_AGENT_MAX_TURNS: "4",
      MY_MATE_AGENT_SDK_TIMEOUT_MS: "15000",
      CLAUDE_CONFIG_DIR: root,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_USE_BEDROCK: "0",
      CLAUDE_CODE_USE_VERTEX: "0",
      CLAUDE_CODE_USE_FOUNDRY: "0",
      CLAUDE_CODE_OAUTH_TOKEN: "",
      ANTHROPIC_AUTH_TOKEN: "",
      NO_PROXY: "127.0.0.1",
      ...(runtime === "glm"
        ? { GLM_API_KEY: "fixture-key", MY_MATE_GLM_ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}` }
        : { ANTHROPIC_API_KEY: "fixture-key", ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}` }),
    };
    (job.envelope.input_payload as Record<string, unknown>).max_tool_rounds = 1;
    await assert.rejects(runRuntimeWorkerJob(job), { code: "runtime_worker_tool_budget_exhausted" });
    assert.equal(requests.length, 3);
    assert.ok(requests[0]?.tools.some(tool => tool.name === "Read"));
    const conversation = JSON.stringify(requests.map(request => request.messages));
    assert.match(conversation, /first-tool-ran/);
    assert.match(conversation, /Runtime Worker tool-round budget exhausted before this tool could execute/);
    assert.doesNotMatch(conversation, /second-tool-ran/);
    if (runtime === "claude-sdk") {
      requests.length = 0;
      job.provision.env.MY_MATE_AGENT_MAX_TURNS = "1";
      const result = await runRuntimeWorkerJob(job);
      const terminal = result.events.at(-1);
      assert.equal(terminal?.kind, "worker.failed");
      assert.ok(terminal && "report" in terminal);
      assert.equal(terminal.report.terminal_outcome, "incomplete");
      assert.ok(terminal.report.artifacts.some(artifact => artifact.type === "agent_output"));
      assert.ok(result.evidence.some(event => event.kind === "model_text" && event.summary === "Partial fixture output."));
      assert.ok(result.evidence.some(event => event.kind === "model_turn" &&
        (event.inline_payload as { subtype?: string }).subtype === "error_max_turns"));
      assert.equal(result.events.some(event => event.kind === "worker.handoff"), false);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Claude Agent SDK harness supports Anthropic-compatible GLM identity", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-glm-agent-sdk-"));
  const previousWorkspace = process.env.MY_MATE_WORKSPACE;
  const previousBedrock = process.env.CLAUDE_CODE_USE_BEDROCK;
  process.env.MY_MATE_WORKSPACE = root;
  process.env.CLAUDE_CODE_USE_BEDROCK = "true";
  let queryOptions: Record<string, unknown> | undefined;
  setClaudeAgentSdkQueryForTest(((params) => {
    queryOptions = params.options as unknown as Record<string, unknown>;
    return (async function* () {
    yield {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "glm-tool", name: "Read", input: { file_path: "fixture.json" } },
          { type: "text", text: "glm-fixture|42" },
        ],
        usage: { input_tokens: 20, output_tokens: 5 },
      },
    };
    yield {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "glm-tool", content: "fixture", is_error: false }] },
    };
    yield { type: "result", subtype: "success", result: "glm-fixture|42", usage: { input_tokens: 20, output_tokens: 5 } };
    })();
  }));
  try {
    const job = buildJob();
    job.harness.agent_runtime = "glm";
    job.harness.runtime_agent_ref = null;
    job.harness.allowed_tools = ["read"];
    job.provision.env = {
      MY_MATE_GLM_ANTHROPIC_BASE_URL: "https://glm.example.test/anthropic/",
      MY_MATE_GLM_BASE_URL: "https://wrong.example.test/v1",
      MY_MATE_GLM_MODEL: "glm-5.2-provisioned",
      GLM_API_KEY: "fixture-secret",
      MY_MATE_WORKSPACE: root,
    };
    const result = await runRuntimeWorkerJob(job);
    const native = result.evidence.filter((item) => item.source?.synthetic === false);
    assert.ok(native.every((item) => item.source?.provider === "glm"));
    assert.ok(native.every((item) => item.source?.model === "glm-5.2-provisioned"));
    assert.ok(native.some((item) => item.kind === "tool_call"));
    assert.ok(native.some((item) => item.kind === "tool_result"));
    assert.ok(native.some((item) => item.kind === "usage" && item.usage?.availability === "available"));
    assert.equal(queryOptions?.model, "glm-5.2-provisioned");
    assert.equal(queryOptions?.cwd, root);
    const sdkEnv = queryOptions?.env as NodeJS.ProcessEnv;
    assert.equal(sdkEnv.ANTHROPIC_BASE_URL, "https://glm.example.test/anthropic");
    assert.equal(sdkEnv.ANTHROPIC_API_KEY, "fixture-secret");
    assert.equal(sdkEnv.CLAUDE_CODE_USE_BEDROCK, undefined);
    assert.equal(sdkEnv.ANTHROPIC_MODEL, "glm-5.2-provisioned");
    assert.equal(sdkEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL, "glm-5.2-provisioned");
    assert.equal(sdkEnv.ANTHROPIC_SMALL_FAST_MODEL, "glm-5.2-provisioned");
    assert.equal(sdkEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
    assert.deepEqual(queryOptions?.settingSources, []);
  } finally {
    setClaudeAgentSdkQueryForTest(null);
    if (previousWorkspace === undefined) delete process.env.MY_MATE_WORKSPACE;
    else process.env.MY_MATE_WORKSPACE = previousWorkspace;
    if (previousBedrock === undefined) delete process.env.CLAUDE_CODE_USE_BEDROCK;
    else process.env.CLAUDE_CODE_USE_BEDROCK = previousBedrock;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("GLM Agent Harness rejects a non-Anthropic-compatible base URL", async () => {
  const job = buildJob();
  job.harness.agent_runtime = "glm";
  job.provision.env = {
    MY_MATE_GLM_BASE_URL: "https://glm.example.test/v1",
    GLM_API_KEY: "fixture-secret",
  };
  await assert.rejects(
    runRuntimeWorkerJob(job),
    /requires MY_MATE_GLM_ANTHROPIC_BASE_URL/,
  );
});

test("Claude Agent SDK harness terminates when the Worker signal is aborted", async () => {
  setClaudeAgentSdkQueryForTest((() => ({
    [Symbol.asyncIterator]() {
      return {
        next: () => new Promise<IteratorResult<unknown>>(() => {}),
        return: async () => ({ done: true, value: undefined }),
      };
    },
  })) as Parameters<typeof setClaudeAgentSdkQueryForTest>[0]);
  const controller = new AbortController();
  try {
    const job = buildJob();
    job.harness.agent_runtime = "claude-sdk";
    const execution = runRuntimeWorkerJob(job, { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(execution, /execution was aborted/);
  } finally {
    setClaudeAgentSdkQueryForTest(null);
  }
});

test("command Provider fallback emits a degraded evidence event when no native events are recognized", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-degraded-harness-"));
  const fixture = path.join(root, "unknown-provider-output.mjs");
  fs.writeFileSync(fixture, "console.log(JSON.stringify({ type: 'provider.notice', message: 'unrecognized' }));\n", "utf-8");
  const previousWorkspace = process.env.MY_MATE_WORKSPACE;
  const previousCommand = process.env.MY_MATE_KIMI_COMMAND;
  process.env.MY_MATE_WORKSPACE = root;
  process.env.MY_MATE_KIMI_COMMAND = `"${process.execPath}" "${fixture}"`;
  try {
    const job = buildJob();
    job.harness.agent_runtime = "kimi";
    job.provision.env = { MY_MATE_WORKSPACE: root };
    const result = await runRuntimeWorkerJob(job);
    const degraded = result.evidence.find((item) => item.kind === "degraded");
    assert.ok(degraded);
    assert.equal(degraded?.source?.synthetic, true);
    assert.deepEqual(degraded?.inline_payload, {
      degraded: true,
      reason: "no_recognized_provider_events",
      fallback: "synthetic_result_evidence",
      recognized_event_count: 0,
    });
    assert.equal(result.evidence.some((item) => item.kind === "usage"), true);
  } finally {
    if (previousWorkspace === undefined) delete process.env.MY_MATE_WORKSPACE;
    else process.env.MY_MATE_WORKSPACE = previousWorkspace;
    if (previousCommand === undefined) delete process.env.MY_MATE_KIMI_COMMAND;
    else process.env.MY_MATE_KIMI_COMMAND = previousCommand;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
