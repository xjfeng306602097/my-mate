import assert from "node:assert/strict";
import test from "node:test";
import { runDoctor } from "../src/diagnostics/doctor-service.js";
import { runLiveProviderProbe } from "../src/diagnostics/provider-probe.js";
import type {
  DoctorCommandRunner,
  DoctorRuntimeStatus,
  DoctorWorkerHub,
} from "../src/diagnostics/types.js";
import { RUNTIME_PROTOCOL_VERSION } from "../src/runtime-protocol.js";
import { createJsonStorageBackend } from "../src/storage-backend.js";
import {
  createStubExecutionAdapter,
  postJson,
  resetTestRoot,
  startTestServer,
} from "./helpers.js";

function runtimeStatus(overrides: Partial<DoctorRuntimeStatus> = {}): DoctorRuntimeStatus {
  return {
    dispatcher_kind: "local-runtime-worker",
    legacy_execution_adapter_bridge: false,
    node_provisioner_kind: "local",
    node_provisioner_status: "ready",
    worker_hub_kind: null,
    connected_workers: 0,
    busy_workers: 0,
    stale_workers: 0,
    worker_capacity_limit: 4,
    worker_capacity_active: 0,
    worker_queue_depth: 0,
    worker_queue_limit: 100,
    worker_queue_timeout_ms: 120000,
    worker_cleanup_pending: 0,
    worker_cleanup_failed: 0,
    worker_reconciliation_at: "2026-07-10T02:59:00.000Z",
    worker_reconciliation_status: "healthy",
    worker_reconciliation_discovered: 0,
    worker_reconciliation_orphans: 0,
    worker_reconciliation_removed: 0,
    worker_reconciliation_failures: 0,
    ...overrides,
  };
}

function openAiProbeResponse(init: RequestInit, model: string): Response {
  const body = JSON.parse(String(init.body || "{}")) as { messages?: Array<{ role?: string }>; tools?: unknown[] };
  if (!Array.isArray(body.tools)) {
    return Response.json({ model, choices: [{ message: { content: "OK" } }] });
  }
  if (body.messages?.some((message) => message.role === "tool")) {
    return Response.json({ model, choices: [{ message: { content: "OK" } }] });
  }
  return Response.json({
    model,
    choices: [{ message: { content: null, tool_calls: [{
      id: "probe_call",
      type: "function",
      function: { name: "my_mate_connection_probe", arguments: "{}" },
    }] } }],
  });
}

function responsesProbeResponse(init: RequestInit, model: string): Response {
  const body = JSON.parse(String(init.body || "{}")) as { input?: unknown; tools?: unknown[] };
  if (!Array.isArray(body.tools)) {
    return Response.json({
      id: "resp_probe_generation",
      object: "response",
      status: "completed",
      model,
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
    });
  }
  if (Array.isArray(body.input) && body.input.some((item) =>
    item && typeof item === "object" && (item as { type?: unknown }).type === "function_call_output"
  )) {
    return Response.json({
      id: "resp_probe_continuation",
      object: "response",
      status: "completed",
      model,
      output: [{
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "OK", annotations: [] }],
      }],
    });
  }
  return Response.json({
    id: "resp_probe_tool",
    object: "response",
    status: "completed",
    model,
    output: [{
      type: "function_call",
      call_id: "probe_call",
      name: "my_mate_connection_probe",
      arguments: "{}",
    }],
  });
}

function anthropicProbeResponse(init: RequestInit, model: string): Response {
  const body = JSON.parse(String(init.body || "{}")) as { messages?: Array<{ content?: unknown }>; tools?: unknown[] };
  if (!Array.isArray(body.tools)) {
    return Response.json({ model, stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] });
  }
  const hasToolResult = body.messages?.some((message) =>
    Array.isArray(message.content) && message.content.some((item) =>
      item && typeof item === "object" && (item as { type?: unknown }).type === "tool_result"
    )
  );
  return Response.json(hasToolResult
    ? { model, stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] }
    : { model, stop_reason: "tool_use", content: [{
      type: "tool_use",
      id: "probe_call",
      name: "my_mate_connection_probe",
      input: {},
    }] });
}

test("doctor quick mode separates deterministic and model readiness", async () => {
  resetTestRoot();
  const report = await runDoctor(
    { mode: "quick", runtime: "local" },
    {
      storage: createJsonStorageBackend("file-json"),
      storageBackendKind: "file-json",
      runtimeStatus: runtimeStatus(),
      executionAdapterKind: "local",
      env: { MY_MATE_HOST_SHELL: "test-host-shell" },
      commandRunner: async (command) => ({
        exitCode: command === "test-host-shell" ? 0 : 1,
        stdout: command === "test-host-shell" ? "host-shell-ready" : "",
        stderr: "",
      }),
      now: () => new Date("2026-07-10T03:00:00.000Z"),
    },
  );

  assert.equal(report.schema_version, 1);
  assert.equal(report.generated_at, "2026-07-10T03:00:00.000Z");
  assert.equal(report.runtime_ready, true);
  assert.equal(report.deterministic_ready, true);
  assert.equal(report.model_ready, false);
  assert.equal(report.model_verified, null);
  assert.equal(
    report.checks.find((check) => check.id === "provider.credential")?.status,
    "skipped",
  );
  assert.equal(report.checks.find((check) => check.id === "host.shell")?.status, "pass");
});

test("doctor docker mode verifies client, daemon, image, mount, and Worker registration", async () => {
  resetTestRoot();
  const calls: string[][] = [];
  const runner: DoctorCommandRunner = async (_command, args) => {
    calls.push(args);
    if (args[0] === "info") return { exitCode: 0, stdout: "linux", stderr: "" };
    if (args[0] === "image" && args.at(-1)?.includes("runtime-protocol")) {
      return { exitCode: 0, stdout: RUNTIME_PROTOCOL_VERSION, stderr: "" };
    }
    if (args[0] === "image") return { exitCode: 0, stdout: "sha256:image", stderr: "" };
    if (args[0] === "version") return { exitCode: 0, stdout: "27.0.0", stderr: "" };
    if (args[0] === "run") return { exitCode: 0, stdout: "container-id", stderr: "" };
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const workerCalls: string[] = [];
  const workerHub: DoctorWorkerHub = {
    expectWorker(input) {
      workerCalls.push(`expect:${input.workerId}`);
    },
    async waitForWorker(workerId) {
      workerCalls.push(`wait:${workerId}`);
      return {};
    },
    releaseWorker(workerId) {
      workerCalls.push(`release:${workerId}`);
    },
  };
  const report = await runDoctor(
    { mode: "docker", runtime: "docker-worker" },
    {
      storage: createJsonStorageBackend("file-json"),
      runtimeStatus: runtimeStatus({
        dispatcher_kind: "docker-runtime-worker",
        node_provisioner_kind: "docker",
        worker_hub_kind: "websocket-worker-hub",
      }),
      executionAdapterKind: "local",
      commandRunner: runner,
      workerHub,
      publicBaseUrl: "http://127.0.0.1:4010",
      env: {},
    },
  );

  assert.equal(report.runtime_ready, true);
  assert.equal(report.deterministic_ready, true);
  assert.equal(report.model_ready, false);
  assert.ok(report.checks.filter((check) => check.status === "fail").length === 0);
  assert.equal(report.checks.find((check) => check.id === "worker.capacity")?.status, "pass");
  assert.equal(report.checks.find((check) => check.id === "worker.image_identity")?.status, "pass");
  assert.equal(report.checks.find((check) => check.id === "docker.image_healthcheck")?.status, "pass");
  assert.ok(calls.some((args) => args[0] === "run" && args.includes("--mount")));
  assert.ok(calls.some((args) => args[0] === "run" && args.includes("-d")));
  assert.deepEqual(workerCalls.map((value) => value.split(":")[0]), ["expect", "wait", "release"]);
});

test("doctor warns about a mutable Runtime Worker image without breaking local readiness", async () => {
  resetTestRoot();
  const report = await runDoctor(
    { mode: "quick", runtime: "docker-worker" },
    {
      storage: createJsonStorageBackend("file-json"),
      runtimeStatus: runtimeStatus({
        dispatcher_kind: "docker-runtime-worker",
        node_provisioner_kind: "docker",
        worker_hub_kind: "websocket-worker-hub",
      }),
      executionAdapterKind: "local",
      workerImage: "my-mate-runtime-worker:latest",
      env: {},
    },
  );

  assert.equal(report.runtime_ready, true);
  assert.equal(report.checks.find((check) => check.id === "worker.image_identity")?.status, "warn");
  assert.match(
    report.checks.find((check) => check.id === "worker.image_identity")?.detail || "",
    /kind=latest/,
  );
});

test("doctor docker mode fails deterministic readiness when the image healthcheck is missing", async () => {
  resetTestRoot();
  const runner: DoctorCommandRunner = async (_command, args) => {
    if (args[0] === "info") return { exitCode: 0, stdout: "linux", stderr: "" };
    if (args[0] === "image" && args.at(-1)?.includes("runtime-protocol")) {
      return { exitCode: 0, stdout: RUNTIME_PROTOCOL_VERSION, stderr: "" };
    }
    if (args[0] === "image" && args.at(-1)?.includes("Healthcheck")) {
      return { exitCode: 0, stdout: "null", stderr: "" };
    }
    if (args[0] === "image") return { exitCode: 0, stdout: "sha256:image", stderr: "" };
    if (args[0] === "version") return { exitCode: 0, stdout: "27.0.0", stderr: "" };
    if (args[0] === "run") return { exitCode: 0, stdout: "container-id", stderr: "" };
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const report = await runDoctor(
    { mode: "docker", runtime: "docker-worker" },
    {
      storage: createJsonStorageBackend("file-json"),
      runtimeStatus: runtimeStatus({
        dispatcher_kind: "docker-runtime-worker",
        node_provisioner_kind: "docker",
        worker_hub_kind: "websocket-worker-hub",
      }),
      executionAdapterKind: "local",
      commandRunner: runner,
      env: {},
    },
  );

  assert.equal(report.deterministic_ready, false);
  assert.equal(report.checks.find((check) => check.id === "docker.image_healthcheck")?.status, "fail");
  assert.match(
    report.checks.find((check) => check.id === "docker.image_healthcheck")?.detail || "",
    /health check is missing/,
  );
});

test("doctor reports failed Runtime Worker compensation as not runtime ready", async () => {
  resetTestRoot();
  const report = await runDoctor(
    { mode: "quick", runtime: "docker-worker" },
    {
      storage: createJsonStorageBackend("file-json"),
      runtimeStatus: runtimeStatus({
        dispatcher_kind: "docker-runtime-worker",
        node_provisioner_kind: "docker",
        worker_hub_kind: "websocket-worker-hub",
        worker_cleanup_failed: 1,
        worker_reconciliation_status: "degraded",
        worker_reconciliation_failures: 1,
      }),
      executionAdapterKind: "local",
      env: {},
    },
  );

  assert.equal(report.runtime_ready, false);
  assert.equal(report.checks.find((check) => check.id === "worker.recovery")?.status, "fail");
  assert.match(
    report.checks.find((check) => check.id === "worker.recovery")?.detail || "",
    /cleanup_failed=1/,
  );
});

test("doctor model mode reports configured separately from live verification without leaking secrets", async () => {
  resetTestRoot();
  const secret = "anthropic-secret-value";
  const report = await runDoctor(
    { mode: "model", runtime: "claude-sdk", model_probe: false },
    {
      storage: createJsonStorageBackend("file-json"),
      runtimeStatus: runtimeStatus(),
      executionAdapterKind: "claude-sdk",
      env: {
        ANTHROPIC_API_KEY: secret,
      },
    },
  );

  assert.equal(report.runtime_ready, true);
  assert.equal(report.model_ready, true);
  assert.equal(report.model_verified, null);
  assert.equal(report.checks.find((check) => check.id === "provider.credential")?.status, "pass");
  assert.equal(JSON.stringify(report).includes(secret), false);
});

test("doctor GLM live probe uses the Anthropic-compatible messages endpoint", async () => {
  resetTestRoot();
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const report = await runDoctor(
    { mode: "model", runtime: "glm", model_probe: true },
    {
      storage: createJsonStorageBackend("file-json"),
      runtimeStatus: runtimeStatus(),
      executionAdapterKind: "glm",
      env: {
        MY_MATE_GLM_ANTHROPIC_BASE_URL: "https://glm.example.test/anthropic/",
        GLM_API_KEY: "glm-secret-value",
        MY_MATE_GLM_MODEL: "glm-5.2",
      },
      fetchImpl: (async (input, init = {}) => {
        requests.push({ url: String(input), init });
        return anthropicProbeResponse(init, "glm-5.2");
      }) as typeof fetch,
    },
  );

  assert.equal(report.model_verified, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.url, "https://glm.example.test/anthropic/v1/messages");
  assert.equal((requests[0]?.init.headers as Record<string, string>)["x-api-key"], "glm-secret-value");
  assert.match(String(requests[0]?.init.body), /"model":"glm-5.2"/);
  assert.equal(report.provider_probe_timings?.model_catalog_ms, null);
  assert.equal(typeof report.provider_probe_timings?.tool_call_ms, "number");
  assert.equal(typeof report.provider_probe_timings?.tool_continuation_ms, "number");
  assert.equal(JSON.stringify(report).includes("glm-secret-value"), false);
});

test("Kimi live probe accepts an official base URL that already includes v1", async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  await runLiveProviderProbe({
    runtime: "kimi",
    env: {
      KIMI_API_KEY: "kimi-secret-value",
      KIMI_BASE_URL: "https://api.moonshot.cn/v1/",
      MY_MATE_KIMI_MODEL: "kimi-k3",
    },
    fetchImpl: (async (input, init = {}) => {
      requests.push({ url: String(input), init });
      return String(input).endsWith("/v1/models")
        ? Response.json({ data: [{ id: "kimi-k3" }] })
        : openAiProbeResponse(init, "kimi-k3");
    }) as typeof fetch,
  });

  assert.deepEqual(requests.map((request) => request.url), [
    "https://api.moonshot.cn/v1/models",
    "https://api.moonshot.cn/v1/chat/completions",
    "https://api.moonshot.cn/v1/chat/completions",
  ]);
  const generationBody = JSON.parse(String(requests[1]?.init.body || "{}"));
  assert.equal(generationBody.model, "kimi-k3");
  assert.equal(generationBody.max_tokens, 32);
  assert.equal(generationBody.stream, false);
  assert.equal(generationBody.tool_choice.function.name, "my_mate_connection_probe");
  assert.equal(generationBody.tools?.[0]?.function?.name, "my_mate_connection_probe");
  assert.equal("additionalProperties" in generationBody.tools[0].function.parameters, false);
});

test("OpenAI-compatible live probe validates the declared model with an optimized two-stage request", async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const result = await runLiveProviderProbe({
    runtime: "codex",
    env: {
      OPENAI_API_KEY: "openai-secret-value",
      OPENAI_BASE_URL: "https://openai.example.test/v1/",
      MY_MATE_CODEX_MODEL: "gpt-5.6-sol",
    },
    fetchImpl: (async (input, init = {}) => {
      requests.push({ url: String(input), init });
      return String(input).endsWith("/v1/models")
        ? Response.json({ data: [{ id: "gpt-5.6-sol" }] })
        : openAiProbeResponse(init, "gpt-5.6-sol");
    }) as typeof fetch,
  });

  assert.deepEqual(requests.map((request) => request.url), [
    "https://openai.example.test/v1/models",
    "https://openai.example.test/v1/chat/completions",
    "https://openai.example.test/v1/chat/completions",
  ]);
  const generationBody = JSON.parse(String(requests[1]?.init.body || "{}"));
  assert.equal(generationBody.model, "gpt-5.6-sol");
  assert.equal(generationBody.max_tokens, 128);
  assert.equal(generationBody.stream, false);
  assert.equal(generationBody.tool_choice.function.name, "my_mate_connection_probe");
  assert.equal(generationBody.tools?.[0]?.function?.name, "my_mate_connection_probe");
  assert.equal(typeof result.timings.model_catalog_ms, "number");
  assert.equal(typeof result.timings.tool_call_ms, "number");
  assert.equal(typeof result.timings.tool_continuation_ms, "number");
});

test("OpenCode Go live probe uses an isolated stable session header", async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  await runLiveProviderProbe({
    runtime: "codex",
    env: {
      OPENAI_API_KEY: "opencode-go-secret",
      OPENAI_BASE_URL: "https://opencode.ai/zen/go/v1",
      MY_MATE_CODEX_MODEL: "deepseek-v4-flash",
    },
    fetchImpl: (async (input, init = {}) => {
      requests.push({ url: String(input), init });
      return String(input).endsWith("/v1/models")
        ? Response.json({ data: [{ id: "deepseek-v4-flash" }] })
        : openAiProbeResponse(init, "deepseek-v4-flash");
    }) as typeof fetch,
  });

  const headers = requests.map((request) => Object.fromEntries(new Headers(request.init.headers).entries()));
  assert.equal(requests.length, 3);
  assert.ok(headers.every((header) => header["x-opencode-session"] === "provider-probe-codex-deepseek-v4-flash"));
  assert.equal(new Set(headers.map((header) => header["x-opencode-session"])).size, 1);
});

test("OpenAI-compatible live probe starts model catalog and tool-call checks in parallel", async () => {
  let firstStageCalls = 0;
  let releaseFirstStage!: () => void;
  const bothStarted = new Promise<void>((resolve) => {
    releaseFirstStage = resolve;
  });
  const markFirstStageStarted = async () => {
    firstStageCalls += 1;
    if (firstStageCalls === 2) releaseFirstStage();
    await bothStarted;
  };

  const result = await runLiveProviderProbe({
    runtime: "codex",
    env: {
      OPENAI_API_KEY: "openai-secret-value",
      OPENAI_BASE_URL: "https://parallel.example.test/v1/",
      MY_MATE_CODEX_MODEL: "gpt-parallel",
    },
    fetchImpl: (async (input, init = {}) => {
      if (String(input).endsWith("/v1/models")) {
        await markFirstStageStarted();
        return Response.json({ data: [{ id: "gpt-parallel" }] });
      }
      const body = JSON.parse(String(init.body || "{}")) as { messages?: Array<{ role?: string }> };
      if (!body.messages?.some((message) => message.role === "tool")) {
        await markFirstStageStarted();
      }
      return openAiProbeResponse(init, "gpt-parallel");
    }) as typeof fetch,
  });

  assert.equal(firstStageCalls, 2);
  assert.deepEqual(result.capabilities, {
    generation: true,
    tool_definitions: true,
    tool_continuation: true,
  });
});

test("OpenAI-compatible live probe retries without forced tool choice for thinking models", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const result = await runLiveProviderProbe({
    runtime: "codex",
    env: {
      OPENAI_API_KEY: "openai-secret-value",
      OPENAI_BASE_URL: "https://thinking.example.test/v1/",
      MY_MATE_CODEX_MODEL: "thinking-model",
    },
    fetchImpl: (async (input, init = {}) => {
      if (String(input).endsWith("/v1/models")) {
        return Response.json({ data: [{ id: "thinking-model" }] });
      }
      const body = JSON.parse(String(init.body || "{}")) as Record<string, unknown>;
      requests.push(body);
      if (body.tool_choice) {
        return Response.json({ error: { message: "Thinking mode does not support this tool_choice" } }, { status: 400 });
      }
      return openAiProbeResponse(init, "thinking-model");
    }) as typeof fetch,
  });

  assert.equal(requests.length, 3);
  assert.equal(Boolean(requests[0]?.tool_choice), true);
  assert.equal("tool_choice" in requests[1]!, false);
  assert.deepEqual(result.capabilities, {
    generation: true,
    tool_definitions: true,
    tool_continuation: true,
  });
});

test("DeepSeek Flash probes omit unsupported forced tool choice up front", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const result = await runLiveProviderProbe({
    runtime: "codex",
    provider: "deepseek",
    env: {
      OPENAI_API_KEY: "deepseek-secret-value",
      OPENAI_BASE_URL: "https://api.deepseek.example/v1/",
      MY_MATE_CODEX_MODEL: "deepseek-flash",
    },
    fetchImpl: (async (input, init = {}) => {
      if (String(input).endsWith("/v1/models")) return Response.json({ data: [{ id: "deepseek-flash" }] });
      const body = JSON.parse(String(init.body || "{}")) as Record<string, unknown>;
      requests.push(body);
      return openAiProbeResponse(init, "deepseek-flash");
    }) as typeof fetch,
  });

  assert.equal(requests.length, 2);
  assert.equal("tool_choice" in requests[0]!, false);
  assert.equal(result.capabilities.generation, true);
  assert.equal(result.capabilities.tool_definitions, true);
  assert.equal(result.capabilities.tool_continuation, true);
});

test("ordinary provider 400 remains a probe failure instead of compatibility retry", async () => {
  let requests = 0;
  await assert.rejects(() => runLiveProviderProbe({
    runtime: "codex",
    env: {
      OPENAI_API_KEY: "ordinary-secret-value",
      OPENAI_BASE_URL: "https://ordinary.example.test/v1/",
      MY_MATE_CODEX_MODEL: "ordinary-model",
    },
    fetchImpl: (async (input, init = {}) => {
      if (String(input).endsWith("/v1/models")) return Response.json({ data: [{ id: "ordinary-model" }] });
      requests += 1;
      return Response.json({ error: { message: "invalid request" } }, { status: 400 });
    }) as typeof fetch,
  }), /Provider returned HTTP 400/u);
  assert.equal(requests, 1);
});

test("DeepSeek Flash Anthropic-compatible probes omit unsupported tool choice", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const result = await runLiveProviderProbe({
    runtime: "claude-sdk",
    provider: "anthropic",
    env: {
      ANTHROPIC_API_KEY: "deepseek-secret-value",
      ANTHROPIC_BASE_URL: "https://api.deepseek.example/anthropic",
      MY_MATE_CLAUDE_MODEL: "deepseek-flash",
    },
    fetchImpl: (async (_input, init = {}) => {
      const body = JSON.parse(String(init.body || "{}")) as Record<string, unknown>;
      requests.push(body);
      return anthropicProbeResponse(init, "deepseek-flash");
    }) as typeof fetch,
  });

  assert.equal(requests.length, 2);
  assert.equal("tool_choice" in requests[0]!, false);
  assert.equal(result.capabilities.generation, true);
  assert.equal(result.capabilities.tool_definitions, true);
  assert.equal(result.capabilities.tool_continuation, true);
});

test("DeepSeek Flash Anthropic-compatible probe records basic generation when thinking ignores the tool", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const result = await runLiveProviderProbe({
    runtime: "claude-sdk",
    provider: "anthropic",
    env: {
      ANTHROPIC_API_KEY: "deepseek-secret-value",
      ANTHROPIC_BASE_URL: "https://api.deepseek.example/anthropic",
      MY_MATE_CLAUDE_MODEL: "deepseek-flash",
    },
    fetchImpl: (async (_input, init = {}) => {
      const body = JSON.parse(String(init.body || "{}")) as Record<string, unknown>;
      requests.push(body);
      return Response.json({ model: "deepseek-flash", stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] });
    }) as typeof fetch,
  });

  assert.equal(requests.length, 1);
  assert.equal("tool_choice" in requests[0]!, false);
  assert.deepEqual(result.capabilities, {
    generation: true,
    tool_definitions: true,
    tool_continuation: false,
  });
  assert.equal(result.timings.tool_continuation_ms, null);
});

test("OpenAI Responses live probe uses the native Responses request shape", async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  await runLiveProviderProbe({
    runtime: "codex",
    protocol: "openai-responses",
    env: {
      OPENAI_API_KEY: "openai-secret-value",
      OPENAI_BASE_URL: "https://responses.example.test/codex",
      MY_MATE_CODEX_MODEL: "gpt-5.6-sol",
    },
    fetchImpl: (async (input, init = {}) => {
      requests.push({ url: String(input), init });
      return String(input).endsWith("/v1/models")
        ? Response.json({ data: [{ id: "gpt-5.6-sol" }] })
        : responsesProbeResponse(init, "gpt-5.6-sol");
    }) as typeof fetch,
  });

  assert.deepEqual(requests.map((request) => request.url), [
    "https://responses.example.test/codex/v1/models",
    "https://responses.example.test/codex/v1/responses",
    "https://responses.example.test/codex/v1/responses",
  ]);
  const generationBody = JSON.parse(String(requests[1]?.init.body || "{}"));
  assert.equal(generationBody.model, "gpt-5.6-sol");
  assert.match(generationBody.input, /my_mate_connection_probe/u);
  assert.equal(generationBody.max_output_tokens, 128);
  assert.equal(generationBody.stream, false);
  assert.equal(generationBody.tool_choice.name, "my_mate_connection_probe");
  assert.equal(generationBody.tools?.[0]?.name, "my_mate_connection_probe");
  assert.equal("function" in generationBody.tools[0], false);
});

test("OpenAI-compatible live probe rejects catalog-only access when generation is forbidden", async () => {
  await assert.rejects(() => runLiveProviderProbe({
    runtime: "codex",
    env: {
      OPENAI_API_KEY: "openai-secret-value",
      OPENAI_BASE_URL: "https://openai.example.test/v1/",
    },
    requiredModel: "gpt-5.6-sol",
    fetchImpl: (async (input) => String(input).endsWith("/v1/models")
      ? Response.json({ data: [{ id: "gpt-5.6-sol" }] })
      : Response.json({ error: "Codex is not enabled" }, { status: 403 })) as typeof fetch,
  }), /HTTP 403.*Codex is not enabled/u);
});

test("provider probe preserves generation evidence when the model ignores the required tool", async () => {
  resetTestRoot();
  const report = await runDoctor(
    { mode: "model", runtime: "codex", model_probe: true, model: "gpt-5.6-sol" },
    {
      storage: createJsonStorageBackend("file-json"),
      runtimeStatus: runtimeStatus(),
      executionAdapterKind: "codex",
      env: {
        OPENAI_API_KEY: "openai-secret-value",
        OPENAI_BASE_URL: "https://openai.example.test/v1/",
      },
      fetchImpl: (async (input) => String(input).endsWith("/v1/models")
        ? Response.json({ data: [{ id: "gpt-5.6-sol" }] })
        : Response.json({ model: "gpt-5.6-sol", choices: [{ message: { content: "OK" } }] })) as typeof fetch,
    },
  );

  assert.equal(report.model_verified, false);
  assert.deepEqual(report.provider_capabilities, {
    generation: true,
    tool_definitions: false,
    tool_continuation: false,
  });
  assert.equal(typeof report.provider_probe_timings?.tool_call_ms, "number");
  assert.match(report.checks.find((check) => check.id === "provider.live_probe")?.detail || "", /did not honor/u);
});

test("provider probe reports a failed tool-result continuation separately from generation", async () => {
  resetTestRoot();
  let generationCalls = 0;
  const report = await runDoctor(
    { mode: "model", runtime: "codex", model_probe: true, model: "gpt-5.6-sol" },
    {
      storage: createJsonStorageBackend("file-json"),
      runtimeStatus: runtimeStatus(),
      executionAdapterKind: "codex",
      env: {
        OPENAI_API_KEY: "openai-secret-value",
        OPENAI_BASE_URL: "https://openai.example.test/v1/",
      },
      fetchImpl: (async (input, init = {}) => {
        if (String(input).endsWith("/v1/models")) {
          return Response.json({ data: [{ id: "gpt-5.6-sol" }] });
        }
        generationCalls += 1;
        if (generationCalls <= 1) return openAiProbeResponse(init, "gpt-5.6-sol");
        return Response.json({ error: "tool continuation rejected" }, { status: 400 });
      }) as typeof fetch,
    },
  );
  assert.equal(report.model_verified, false);
  assert.deepEqual(report.provider_capabilities, {
    generation: true,
    tool_definitions: true,
    tool_continuation: false,
  });
  assert.match(report.checks.find((check) => check.id === "provider.live_probe")?.detail || "", /HTTP 400/u);
});

test("Kimi live probe supports the Kimi Coding endpoint and validates its model id", async () => {
  const requests: string[] = [];
  await runLiveProviderProbe({
    runtime: "kimi",
    env: {
      MOONSHOT_API_KEY: "kimi-coding-secret-value",
      KIMI_BASE_URL: "https://api.kimi.com/coding/v1",
      MY_MATE_KIMI_MODEL: "k3",
    },
    fetchImpl: (async (input, init = {}) => {
      requests.push(String(input));
      return String(input).endsWith("/models")
        ? Response.json({ data: [{ id: "k3" }, { id: "kimi-for-coding" }] })
        : openAiProbeResponse(init, "k3");
    }) as typeof fetch,
  });

  assert.deepEqual(requests, [
    "https://api.kimi.com/coding/v1/models",
    "https://api.kimi.com/coding/v1/chat/completions",
    "https://api.kimi.com/coding/v1/chat/completions",
  ]);
});

test("doctor recognizes the GLM Agent Harness and Anthropic-compatible endpoint", async () => {
  resetTestRoot();
  const secret = "glm-secret-value";
  const report = await runDoctor(
    { mode: "model", runtime: "glm", model_probe: false },
    {
      storage: createJsonStorageBackend("file-json"),
      runtimeStatus: runtimeStatus(),
      executionAdapterKind: "glm",
      env: {
        MY_MATE_GLM_ANTHROPIC_BASE_URL: "https://glm.example.test/anthropic",
        GLM_API_KEY: secret,
        MY_MATE_GLM_MODEL: "glm-5.2",
      },
    },
  );

  assert.equal(report.runtime_ready, true);
  assert.equal(report.model_ready, true);
  assert.equal(report.model_verified, null);
  assert.equal(report.checks.find((check) => check.id === "harness.configuration")?.status, "pass");
  assert.equal(report.checks.find((check) => check.id === "provider.credential")?.status, "pass");
  assert.equal(JSON.stringify(report).includes(secret), false);
});

test("doctor API validates mode and exposes the readiness contract", async () => {
  resetTestRoot();
  const server = await startTestServer({ executionAdapter: createStubExecutionAdapter() });
  try {
    const invalid = await postJson(`${server.baseUrl}/api/diagnostics/doctor`, {
      mode: "unsafe",
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, "invalid_request");

    const quick = await postJson(`${server.baseUrl}/api/diagnostics/doctor`, {
      mode: "quick",
      runtime: "local",
    });
    assert.equal(quick.status, 200);
    assert.equal(quick.body.schema_version, 1);
    assert.equal(typeof quick.body.runtime_ready, "boolean");
    assert.equal(typeof quick.body.deterministic_ready, "boolean");
    assert.equal(quick.body.model_ready, false);
  } finally {
    await server.close();
  }
});

test("doctor live Web Search probe reports the complete capability path", async () => {
  resetTestRoot();
  const pass = await runDoctor(
    { mode: "quick", runtime: "local", web_probe: true },
    {
      storage: createJsonStorageBackend("file-json"),
      runtimeStatus: runtimeStatus(),
      executionAdapterKind: "local",
      env: {},
      webSearchProbe: async () => ({ ok: true, provider: "test", result_count: 1 }),
    },
  );
  assert.equal(pass.checks.find((check) => check.id === "web.search_live_probe")?.status, "pass");

  const failed = await runDoctor(
    { mode: "quick", runtime: "local", web_probe: true },
    {
      storage: createJsonStorageBackend("file-json"),
      runtimeStatus: runtimeStatus(),
      executionAdapterKind: "local",
      env: {},
      webSearchProbe: async () => {
        throw new Error("web_url_private_blocked: Fake-IP conflict");
      },
    },
  );
  const check = failed.checks.find((item) => item.id === "web.search_live_probe");
  assert.equal(check?.status, "fail");
  assert.match(check?.detail || "", /Fake-IP conflict/u);
  assert.match(check?.remediation || "", /Fake-IP filtering/u);
});

test("doctor resolves a Provider Connection without returning its credential value", async () => {
  resetTestRoot();
  const previous = process.env.GLM_API_KEY;
  const secret = "doctor-provider-connection-secret";
  delete process.env.GLM_API_KEY;
  const server = await startTestServer({ executionAdapter: createStubExecutionAdapter() });
  try {
    const connection = await postJson(`${server.baseUrl}/api/registry/provider-connections`, {
      connection_id: "doctor-glm",
      name: "Doctor GLM",
      agent_runtime: "glm",
      provider: "anthropic-compatible",
      protocol: "anthropic-messages",
      base_url: "https://glm.example.test/anthropic",
      models: ["glm-5.2"],
      default_model: "glm-5.2",
      credential_source: "managed",
      api_key: secret,
    });
    assert.equal(connection.status, 201);

    const report = await postJson(`${server.baseUrl}/api/diagnostics/doctor`, {
      mode: "model",
      runtime: "glm",
      provider_connection_id: "doctor-glm",
      model_probe: false,
    });
    assert.equal(report.status, 200);
    assert.equal(report.body.model_ready, true);
    assert.equal(
      report.body.checks.find((check: { id: string }) => check.id === "provider.connection")?.status,
      "pass",
    );
    assert.equal(
      report.body.checks.find((check: { id: string }) => check.id === "provider.credential")?.status,
      "pass",
    );
    assert.equal(JSON.stringify(report.body).includes(secret), false);

    const missing = await postJson(`${server.baseUrl}/api/diagnostics/doctor`, {
      mode: "model",
      runtime: "glm",
      provider_connection_id: "missing-connection",
    });
    assert.equal(missing.status, 200);
    assert.equal(missing.body.model_ready, false);
    assert.equal(
      missing.body.checks.find((check: { id: string }) => check.id === "provider.connection")?.status,
      "fail",
    );
  } finally {
    await server.close();
    if (previous === undefined) delete process.env.GLM_API_KEY;
    else process.env.GLM_API_KEY = previous;
  }
});
