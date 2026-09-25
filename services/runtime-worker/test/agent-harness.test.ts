import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildAgentHarnessResult } from "../src/harness/agent-result.js";
import { runRuntimeWorkerJob } from "../src/worker-runtime.js";
import { setClaudeAgentSdkQueryForTest } from "../src/harness/claude-agent-sdk.js";
import { buildJob } from "./worker-runtime.test.js";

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
    "if(msg.method==='thread/start'){if(msg.params.sandbox!=='read-only') process.exit(43);console.log(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{thread:{id:'thread-fixture'}}}));}",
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
    (remaining.envelope.input_payload as Record<string, unknown>).max_tool_rounds = 2;
    (remaining.envelope.input_payload as Record<string, unknown>).accumulated_tool_rounds = 1;
    await assert.rejects(runRuntimeWorkerJob(remaining), /ended before a terminal result/);
    assert.equal(queryInvoked, true);
  } finally {
    setClaudeAgentSdkQueryForTest(null);
  }
});

test("Claude native budget admission denies the second tool before execution", async () => {
  let canUseTool: ((name: string, input: Record<string, unknown>, options: { toolUseID: string; signal: AbortSignal }) => Promise<{ behavior: string; interrupt?: boolean }>) | null = null;
  setClaudeAgentSdkQueryForTest(((params) => {
    canUseTool = (params.options as { canUseTool?: typeof canUseTool }).canUseTool || null;
    return (async function* () {
      yield { type: "assistant", message: { content: [{ type: "text", text: "bounded result" }] } };
      yield { type: "result", subtype: "success", result: "bounded result" };
    })();
  }) as Parameters<typeof setClaudeAgentSdkQueryForTest>[0]);
  const previousKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "fixture-claude-key";
  try {
    const job = buildJob();
    job.harness.agent_runtime = "claude-sdk";
    (job.envelope.input_payload as Record<string, unknown>).max_tool_rounds = 1;
    (job.envelope.input_payload as Record<string, unknown>).accumulated_tool_rounds = 0;
    await runRuntimeWorkerJob(job);
    if (typeof canUseTool !== "function") throw new Error("Claude SDK did not expose pre-tool admission callback.");
    const admission = canUseTool as unknown as (name: string, input: Record<string, unknown>, options: { toolUseID: string; signal: AbortSignal }) => Promise<{ behavior: string; interrupt?: boolean }>;
    const first = await admission("Bash", { command: "first" }, { toolUseID: "tool-1", signal: new AbortController().signal });
    const second = await admission("Bash", { command: "second" }, { toolUseID: "tool-2", signal: new AbortController().signal });
    assert.equal(first.behavior, "allow");
    assert.equal(second.behavior, "deny");
    assert.equal(second.interrupt, true);
  } finally {
    setClaudeAgentSdkQueryForTest(null);
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousKey;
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
