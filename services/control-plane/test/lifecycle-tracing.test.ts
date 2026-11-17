import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { resetTestRoot, startTestServer } from "./helpers.js";
import { DATA_DIR } from "../src/config.js";
import { createSession } from "../src/session-store.js";
import { listSessionMessages } from "../src/session-message-store.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { generateProviderConversationReply } from "../src/conversation-provider.js";
import { completeConversationAction, createConversationAction, markConversationActionApproved, markConversationActionPendingApproval } from "../src/conversation-action-store.js";
import { flushLifecycleTracing, shutdownLifecycleTracing, withLifecycleSpan, withSessionLifecycleTrace } from "../src/lifecycle-tracing.js";
import { pruneLifecycleTraces, readSessionLifecycleTrace } from "../src/lifecycle-trace-store.js";

test("real OTel export covers parallel tools, failures, session isolation and process restart without content", async () => {
  resetTestRoot();
  const bodies: string[] = [];
  const collector = http.createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += String(chunk); });
    req.on("end", () => { bodies.push(body); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  });
  await new Promise<void>(resolve => collector.listen(0, "127.0.0.1", resolve));
  const address = collector.address();
  assert.ok(address && typeof address !== "string");
  process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `http://127.0.0.1:${address.port}/v1/traces`;
  try {
    getCapabilityPluginHost().resetForTests();
    getCapabilityRegistry().clear();
    getCapabilityPluginHost().discover();
    const model = "trace-fixture-model";
    const connection = upsertProviderConnection({ name: "Trace fixture", agent_runtime: "codex", provider: "openai-compatible",
      protocol: "openai-compatible", base_url: "https://provider.example", models: [model], default_model: model,
      credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "secret-credential-never-export", status: "active", metadata: {} });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", model, detail: "fixture", duration_ms: 1, tested_at: new Date().toISOString() });
    const session = createSession({ initial_message: "private-user-prompt-never-export", provider_connection_id: connection.connection_id, model });
    session.metadata.agent_dag_id = "trace-fixture-dag";
    let calls = 0;
    let observedRounds = 0;
    await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id),
      allowedToolNames: ["workspace_read_text"], onProviderRound: () => { observedRounds += 1; },
      fetchImpl: async () => {
        calls += 1;
        return Response.json({ model, usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 50 } },
          choices: [{ finish_reason: calls === 1 ? "tool_calls" : "stop", message: calls === 1
            ? { role: "assistant", content: null, tool_calls: ["a", "b"].map(id => ({ id, type: "function", function: { name: "workspace_read_text", arguments: JSON.stringify({ path: `private-argument-never-export-${id}.ts` }) } })) }
            : { role: "assistant", content: "private-model-answer-never-export" } }] });
      },
      toolExecutor: async ({ call }) => {
        await new Promise(resolve => setTimeout(resolve, call.id === "a" ? 20 : 5));
        return { tool_call_id: call.id, tool_name: call.name, action_id: `action-${call.id}`, is_error: false, content: { secret: "private-tool-result-never-export" } };
      },
    });
    assert.equal(observedRounds, 2);
    const before = readSessionLifecycleTrace("default", session.session_id, { limit: 500 });
    const models = before.items.filter(span => span.attributes["gen_ai.operation.name"] === "chat");
    const tools = before.items.filter(span => span.attributes["gen_ai.operation.name"] === "execute_tool");
    assert.equal(models.length, 2);
    assert.ok(models.every(span => span.attributes["my_mate.dag_id"] === "trace-fixture-dag"));
    assert.equal(tools.length, 2);
    assert.equal(new Set(before.items.map(span => span.trace_id)).size, 1);
    assert.equal(new Set(tools.map(span => span.parent_span_id)).size, 1);
    assert.notEqual(tools[0]!.span_id, tools[1]!.span_id);
    assert.ok(before.items.every(span => span.status === "ok" && span.finished_at !== null));
    assert.equal(models.reduce((sum, span) => sum + Number(span.attributes["gen_ai.usage.input_tokens"]), 0), 200);

    await assert.rejects(withSessionLifecycleTrace(session, "my_mate.failure", () => withLifecycleSpan("execute_tool test", {
      "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "test", "prompt": "private-attribute-never-export",
    }, async () => { throw Object.assign(new Error("secret-exception-message-never-export"), { code: "fixture_failure" }); })), /secret-exception/);
    const failed = readSessionLifecycleTrace("default", session.session_id, { limit: 500 });
    assert.equal(failed.items.filter(span => span.status === "error").length, 2);
    assert.ok(failed.items.some(span => span.attributes["error.type"] === "fixture_failure"));
    const pending = markConversationActionPendingApproval(createConversationAction({ workspaceId: "default", sessionId: session.session_id,
      toolCallId: "approval-call", toolName: "workspace_read_text", arguments: {}, riskLevel: "T0" }));
    const approved = markConversationActionApproved(pending);
    completeConversationAction({ action: approved, result: { ok: true } });
    await Promise.resolve();
    const approvals = readSessionLifecycleTrace("default", session.session_id, { limit: 500 }).items.filter(span => span.name.startsWith("my_mate.approval."));
    assert.deepEqual(approvals.map(span => span.attributes["my_mate.outcome"]).sort(), ["approved", "pending_approval"]);

    const second = createSession({ initial_message: "another session" });
    await Promise.all([withSessionLifecycleTrace(session, "my_mate.concurrent_one", async () => {}),
      withSessionLifecycleTrace(second, "my_mate.concurrent_two", async () => {})]);
    assert.notEqual(readSessionLifecycleTrace("default", second.session_id).trace_id, before.trace_id);
    assert.equal(readSessionLifecycleTrace("other-workspace", session.session_id).items.length, 0);

    // A separate Node process reopens the persisted trace anchor rather than creating a disconnected trace.
    const script = `import {getSession} from './src/session-store.ts'; import {withSessionLifecycleTrace,shutdownLifecycleTracing} from './src/lifecycle-tracing.ts';
      const session=getSession(process.argv[1]); if(!session) throw new Error('missing fixture session');
      await withSessionLifecycleTrace(session,'my_mate.restart_resume',async()=>{}); await shutdownLifecycleTracing();`;
    execFileSync(process.execPath, ["--experimental-sqlite", "--import", "tsx", "--input-type=module", "-e", script, session.session_id], {
      cwd: process.cwd(), windowsHide: true, timeout: 30_000, stdio: "pipe",
      env: { ...process.env, MY_MATE_DATA_DIR: DATA_DIR, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "", OTEL_EXPORTER_OTLP_ENDPOINT: "" },
    });
    const resumed = readSessionLifecycleTrace("default", session.session_id, { limit: 500 });
    assert.equal(resumed.trace_id, before.trace_id);
    assert.ok(resumed.items.some(span => span.name === "my_mate.restart_resume" && span.trace_id === before.trace_id));
    const page = readSessionLifecycleTrace("default", session.session_id, { limit: 2 });
    assert.equal(page.items.length, 2);
    assert.equal(page.has_more, true);
    assert.equal(readSessionLifecycleTrace("default", session.session_id, { limit: 2, after: page.next_after! }).items.some(item => page.items.some(previous => previous.span_id === item.span_id)), false);
    const api = await startTestServer();
    try {
      const response = await fetch(`${api.baseUrl}/api/sessions/${session.session_id}/lifecycle-trace?limit=2`);
      assert.equal(response.status, 200);
      const payload = await response.json() as { trace_id: string; items: unknown[]; content_capture: boolean };
      assert.equal(payload.trace_id, before.trace_id);
      assert.equal(payload.items.length, 2);
      assert.equal(payload.content_capture, false);
      assert.equal((await fetch(`${api.baseUrl}/api/sessions/nonexistent/lifecycle-trace`)).status, 404);
    } finally { await api.close(); }
    await flushLifecycleTracing();
    assert.ok(bodies.length > 0, "the real OTLP HTTP exporter reached the collector");
    const exported = bodies.join("\n");
    assert.ok(exported.includes("gen_ai.operation.name"));
    assert.ok(exported.includes("fixture_failure"));
    for (const secret of ["secret-credential-never-export", "private-user-prompt-never-export", "private-argument-never-export", "private-model-answer-never-export", "private-tool-result-never-export", "secret-exception-message-never-export", "private-attribute-never-export"]) {
      assert.equal(exported.includes(secret), false, `OTLP leaked ${secret}`);
      assert.equal(JSON.stringify(resumed).includes(secret), false, `local trace leaked ${secret}`);
    }
    if (process.env.MY_MATE_TRACE_TEST_EVIDENCE_DIR) {
      const output = path.resolve(process.env.MY_MATE_TRACE_TEST_EVIDENCE_DIR);
      fs.mkdirSync(output, { recursive: true });
      fs.writeFileSync(path.join(output, "trace.json"), JSON.stringify(resumed, null, 2));
      fs.writeFileSync(path.join(output, "otlp.json"), JSON.stringify(bodies.map(body => JSON.parse(body)), null, 2));
      fs.writeFileSync(path.join(output, "verification.json"), JSON.stringify({ scenario: "fixture_provider_real_otel_sdk_http_collector_and_api",
        real_model: false, native_desktop_ui: false, trace_id: before.trace_id, model_rounds: models.length, parallel_tools: tools.length,
        cross_process_resume: true, separate_session_isolation: true, metadata_only: true, api_query: "passed" }, null, 2));
    }
  } finally {
    await shutdownLifecycleTracing();
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    await new Promise<void>((resolve, reject) => collector.close(error => error ? reject(error) : resolve()));
  }
});

test("trace retention removes inactive sidecars and preserves active root anchors and task data", async () => {
  resetTestRoot();
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const workspace = path.join(DATA_DIR, "lifecycle-traces", hash("default"));
  const old = path.join(workspace, hash("old"));
  const active = path.join(workspace, hash("active"));
  const child = path.join(workspace, hash("child"));
  for (const folder of [old, active, child]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(child, "_context.json"), JSON.stringify({ root_session_id: "active" }));
  const oldTime = new Date(Date.now() - 20 * 86_400_000);
  fs.utimesSync(old, oldTime, oldTime);
  fs.utimesSync(child, oldTime, oldTime);
  const tasks = path.join(DATA_DIR, "sessions");
  fs.mkdirSync(tasks, { recursive: true });
  fs.writeFileSync(path.join(tasks, "keep.json"), '{"preserved":true}');
  assert.equal(await pruneLifecycleTraces(14), 1);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(active), true);
  assert.equal(fs.existsSync(child), true);
  assert.equal(fs.readFileSync(path.join(tasks, "keep.json"), "utf8"), '{"preserved":true}');
});
