import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createDeepSeekHarness, deepSeekHarnessAvailable, deepSeekTextOnlyPatch } from "../src/harness/deepseek.js";
import { runDeepSeekSdkTurn } from "../src/harness/deepseek-protocol.js";
import { stopHarnessProcess } from "../src/harness/process-tree.js";
import type { HarnessEvidenceEvent, RuntimeWorkerJob } from "../src/types.js";

test("only default-sized official DeepSeek requests get an explicit non-thinking text profile", () => {
  const providerFor = (baseURL: string, maxTokens = 8_192) => JSON.parse(deepSeekTextOnlyPatch({ model: "deepseek-flash", baseURL, maxTokens }))
    .find((entry: { insert?: unknown }) => entry.insert).insert[0].config.providers["my-mate-connection"];

  const official = providerFor("https://api.deepseek.com/v1");
  assert.equal(official.reasoning, "off");
  assert.equal(official.compat.thinkingFormat, "deepseek");
  assert.equal(official.models[0].reasoningEfforts.off, "none");
  assert.equal(providerFor("https://api.deepseek.com/v1", 8_193).reasoning, undefined);
  for (const endpoint of ["http://api.deepseek.com/v1", "https://api.deepseek.com.example/v1", "http://localhost:8080/v1"]) {
    assert.equal(providerFor(endpoint).reasoning, undefined);
  }
});

test("DeepSeek Worker refuses jobs requesting native tools before launching a process", async () => {
  const job = {
    envelope: { intent: "Execute a tool" },
    harness: { agent_runtime: "deepseek-harness", allowed_tools: ["shell"], allowed_skills: [] },
    provision: { workspace: {} },
  } as unknown as RuntimeWorkerJob;
  await assert.rejects(createDeepSeekHarness().execute(job, async () => {}, new AbortController().signal), {
    code: "deepseek_harness_text_only",
  });
});

test("DeepSeek SDK rejects a queue receipt and idle without a committed turn", async () => {
  const child = spawn(process.execPath, ["-e", String.raw`
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, method, params } = JSON.parse(line);
      if (method === "session/prompt") console.log(JSON.stringify({
        jsonrpc: "2.0", method: "session.status", params: { sessionId: params.sessionId, status: "idle" },
      }));
      const result = method === "initialize" ? { serverInfo: { name: "deepseek-harness-sdk-runtime" } }
        : method === "session/prompt" ? { messageId: "queued-id" } : {};
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  `], { stdio: "pipe", windowsHide: true });
  try {
    await assert.rejects(runDeepSeekSdkTurn(child, {
      cwd: os.tmpdir(), model: "stub", maxTokens: 64, prompt: "Test", signal: AbortSignal.timeout(8_000),
    }), { code: "deepseek_harness_protocol_failed" });
  } finally {
    await stopHarnessProcess(child);
  }
});

test("DeepSeek SDK aborts an outstanding RPC and the Worker reaps the subprocess", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: "pipe", windowsHide: true });
  const controller = new AbortController();
  const turn = runDeepSeekSdkTurn(child, {
    cwd: os.tmpdir(), model: "stub", maxTokens: 64, prompt: "Test", signal: controller.signal,
  });
  controller.abort();
  try {
    await assert.rejects(turn, { code: "deepseek_harness_interrupted" });
  } finally {
    await stopHarnessProcess(child);
  }
  assert.ok(child.exitCode !== null || child.signalCode !== null);
});

const liveNode = process.env.MY_MATE_DEEPSEEK_NODE || process.execPath;
const liveRoot = process.env.MY_MATE_DEEPSEEK_DSH_ROOT;
const model = "my-test-model";
const systemPrompt = "Frozen system instruction";
const prompt = "/schedule literal chat text";
const key = "local-test-credential";

const budgetCases = [
  { name: "runs a tool-free native turn", limit: false, requested: 128, provider: 96, flat: 80, checkpoint: 64, expected: 64 },
  { name: "reports the output limit", limit: true, requested: 128, provider: 96, flat: 80, checkpoint: 64, expected: 64 },
  { name: "forwards an explicit budget above 8,192 within the provider and turn ceilings", limit: false,
    requested: 12_000, provider: 10_000, flat: 11_000, checkpoint: 9_216, expected: 9_216 },
  { name: "uses the bounded default when no explicit output budget is set", limit: false,
    requested: undefined, provider: 65_536, flat: 20_000, checkpoint: 16_384, expected: 8_192 },
];
for (const { name, limit, requested, provider, flat, checkpoint, expected } of budgetCases) {
  test(`official dsh ${name} against a local model`, { skip: !liveRoot }, async (context) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-dsh-test-"));
    const requests: { url?: string; authorization?: string; body: Record<string, unknown> }[] = [];
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push({ url: req.url, authorization: req.headers.authorization, body });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const frames = [
        { choices: [{ index: 0, delta: { role: "assistant", content: "Native answer" }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: limit ? "length" : "stop" }] },
        { choices: [], usage: { prompt_tokens: 19, completion_tokens: 3, total_tokens: 22 } },
      ];
      for (const frame of frames) {
        const event = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model, ...frame };
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    });
    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const baseURL = `http://127.0.0.1:${address.port}/api/v4`;
      const signal = AbortSignal.timeout(20_000);
      if (deepSeekHarnessAvailable()) {
        assert.ok(process.env.GLM_API_KEY === key, "Set GLM_API_KEY=local-test-credential for the isolated live test.");
        const originalWorkspace = process.env.MY_MATE_WORKSPACE;
        process.env.MY_MATE_WORKSPACE = root;
        const job = {
          job_id: "dsh-job", run_id: "dsh-run", node_run_id: "dsh-node-run", node_id: "dsh-node",
          node_name: "DeepSeek test", dispatch_sequence: 1,
          envelope: { intent: prompt, ...(limit ? { timeout_seconds: 600 } : {}),
            agent_binding_snapshot: { system_prompt: systemPrompt },
            input_payload: { max_output_tokens: requested, remaining_total_tokens: flat,
              execution_budget: { remaining_total_tokens: checkpoint, ...(limit ? { remaining_wall_time_ms: 480_000 } : {}) } } },
          harness: {
            agent_runtime: "deepseek-harness", allowed_tools: [], allowed_skills: [],
            provider_connection: { agent_runtime: "glm", protocol: "openai-compatible", model,
              base_url: baseURL, credential_env: "GLM_API_KEY", max_output_tokens: provider },
          },
          provision: { target_kind: "docker", workspace: {},
            env: { GLM_API_KEY: "untrusted-override", MY_MATE_DEEPSEEK_NODE: "/untrusted" } },
        } as unknown as RuntimeWorkerJob;
        const evidence: HarnessEvidenceEvent[] = [];
        try {
          const workerTimeout = context.mock.method(AbortSignal, "timeout");
          const result = await createDeepSeekHarness().execute(job, async event => { evidence.push(event); }, signal);
          assert.deepEqual(workerTimeout.mock.calls.map(call => call.arguments), [[limit ? 480_000 : 120_000]]);
          if (limit) {
            assert.equal(result.reports.at(-1)?.terminal_outcome, "incomplete");
            assert.equal(result.handoffs, undefined);
          } else {
            assert.equal(result.reports.at(-1)?.terminal_outcome, "completed");
            assert.equal(evidence.find(event => event.kind === "model_text")?.summary, "Native answer");
          }
          const usage = evidence.find(event => event.kind === "usage");
          assert.equal(usage?.usage?.total_tokens, 22);
          assert.deepEqual(usage?.inline_payload, {
            max_output_tokens: expected, finish_reason: limit ? "max-tokens" : "completed", reasoning_present: false,
          });
          const nativeIds = evidence.map(event => event.source?.native_event_id);
          assert.equal(new Set(nativeIds).size, nativeIds.length);
          assert.match(evidence.find(event => event.kind === "usage")?.source?.native_event_id || "", /:usage$/u);
          assert.match(evidence.find(event => event.kind === "model_text")?.source?.native_event_id || "", /:text$/u);
          if (limit) assert.match(evidence.find(event => event.kind === "error")?.source?.native_event_id || "", /:terminal$/u);
        } finally {
          if (originalWorkspace === undefined) delete process.env.MY_MATE_WORKSPACE;
          else process.env.MY_MATE_WORKSPACE = originalWorkspace;
        }
      } else {
        const patch = path.join(root, "text-only.patch.yml");
        fs.writeFileSync(patch, deepSeekTextOnlyPatch({ model, baseURL: `${baseURL}/v1`, systemPrompt, maxTokens: expected }));
        const child = spawn(liveNode, [path.join(liveRoot!, "lib", "bin.js"), "--profile", "sdk-minimal", "--patch", patch], {
          cwd: root, stdio: "pipe", windowsHide: true,
          env: { HOME: root, USERPROFILE: root, DSH_HOME: path.join(root, "dsh-home"),
            SystemRoot: process.env.SystemRoot, MY_MATE_DSH_MODEL_KEY: key },
        });
        let diagnostic = "";
        child.stderr.setEncoding("utf8").on("data", data => { diagnostic = (diagnostic + data).slice(-4000); });
        try {
          const result = await runDeepSeekSdkTurn(child, { cwd: root, model, maxTokens: expected, prompt, signal });
          assert.equal(result.finishReason, limit ? "max-tokens" : "completed");
          assert.equal(result.text, "Native answer");
          assert.equal(result.usage?.total_tokens, 22);
        } catch (cause) {
          throw new Error(`Native SDK integration failed (${cause}): ${diagnostic}`, { cause });
        } finally {
          await stopHarnessProcess(child);
        }
      }
      assert.equal(requests.length, 1);
      const [req] = requests;
      assert.equal(req.url, "/api/v4/v1/chat/completions");
      assert.equal(req.authorization, `Bearer ${key}`);
      assert.equal(req.body.model, model);
      assert.equal(req.body.max_tokens ?? req.body.max_completion_tokens, expected);
      assert.deepEqual(req.body.tools ?? [], []);
      assert.match(JSON.stringify(req.body.messages), /Frozen system instruction/u);
      assert.match(JSON.stringify(req.body.messages), /\/schedule literal chat text/u);
    } finally {
      server.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
