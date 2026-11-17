import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExecutionAdapter } from "../src/execution-adapter.js";
import type { NodeAction, RunAction } from "../src/control-actions.js";
import { createApp } from "../src/app.js";
import type { RuntimeDispatcher } from "../src/runtime-dispatcher.js";
import type { SecurityOptions } from "../src/request-security.js";
import type { DoctorServiceOptions } from "../src/diagnostics/doctor-service.js";
import type { RuntimeMemoryMonitor } from "../src/runtime-memory-monitor.js";
import type { executeConversationTool } from "../src/conversation-tools.js";
import type { checkArtifactWorkerAvailability, runArtifactWorker } from "../src/artifact-worker-runner.js";
import {
  APPROVALS_DIR,
  ARTIFACTS_DIR,
  EVENTS_DIR,
  EVALUATION_SNAPSHOTS_DIR,
  EVALUATIONS_DIR,
  AGENT_PROFILES_DIR,
  AGENT_DEFINITIONS_DIR,
  AGENT_VERSIONS_DIR,
  HUMAN_INPUTS_DIR,
  NODE_RUNS_DIR,
  OBSERVABILITY_DIRTY_DIR,
  OBSERVABILITY_RUN_INDEX_DIR,
  overrideDataDir,
  RUN_PLANS_DIR,
  RUN_PLAN_INITIAL_DIR,
  RUN_ROUTES_DIR,
  RUN_INITIALIZATION_DIR,
  RUNS_DIR,
  REPLAYS_DIR,
  REPLAY_PLANS_DIR,
  SCORECARDS_DIR,
  SESSION_ATTACHMENTS_DIR,
  SESSION_INTERVENTIONS_DIR,
  SESSION_MESSAGES_DIR,
  SESSIONS_DIR,
  SKILLS_DIR,
  TEMPLATES_DIR,
} from "../src/config.js";
import { listApprovals } from "../src/approval-store.js";
import { listHumanInputs } from "../src/human-input-store.js";
import { upsertSkill } from "../src/registry-store.js";
import type { DispatchEnvelope, UpsertSkillRequest } from "../src/types.js";
import { resetProviderCircuitBreakersForTest } from "../src/provider-circuit-breaker.js";
import { createJsonStorageBackend, setJsonStorageBackend } from "../src/storage-backend.js";

// Repository-relative scratch root (tmp/ is gitignored). The previous value was the
// literal "C:/project/my-mate", which on Linux/macOS resolved to a relative directory
// literally named "C:" under the current working directory, and broke every consumer
// that splits PATH-style lists on ":" (MY_MATE_PLUGIN_DIRS on POSIX). Override with
// MY_MATE_TEST_ROOT when a different location is needed.
export const TEST_ROOT = path.resolve(
  process.env.MY_MATE_TEST_ROOT
    || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "tmp", "test-control-plane"),
);

function ensureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
}

function writeJson(filePath: string, value: unknown): void {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

export function resetTestRoot(): void {
  ensureDir(TEST_ROOT);
  const nextDataDir = path.join(TEST_ROOT, `case-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  process.env.MY_MATE_DATA_DIR = nextDataDir;
  // The production default is SQLite for a fresh install. Most unit fixtures
  // intentionally exercise the legacy file-json stores unless a test opts in
  // to SQLite explicitly.
  process.env.MY_MATE_STORAGE_BACKEND = "file-json";
  // Provider circuits are process-local runtime state. A new test data root
  // must not inherit an open circuit from a previous scenario.
  resetProviderCircuitBreakersForTest();
  // Legacy Run creation exists only for historical runtime fixture coverage.
  // Production Studio never enables this switch and creates AgentDag runs.
  process.env.MY_MATE_ENABLE_LEGACY_RUN_CREATION = "1";
  // Development identity is deliberately opt-in in the application.  Tests
  // which exercise the local direct API must opt in just as local developers
  // do, instead of silently relying on an owner fallback.
  process.env.MY_MATE_ALLOW_DEV_IDENTITY = "1";
  process.env.MY_MATE_PROVIDER_SECRET_KEY ||= "test-provider-secret-key-with-at-least-32-characters";
  // Fixtures simulate model-service outages synchronously; the production
  // retry wait (docs/146 U-05) would only slow them down. Tests that cover the
  // wait itself set this explicitly.
  process.env.MY_MATE_CONVERSATION_RESUME_BACKOFF_MS ??= "0";
  overrideDataDir(nextDataDir);
  // The storage backend is initialized when modules are imported, before a
  // test calls resetTestRoot. Explicitly replace it here so test fixtures do
  // not accidentally keep the production SQLite connection (and its locks or
  // encrypted records) after switching to a fresh temporary data directory.
  setJsonStorageBackend(createJsonStorageBackend("file-json"), "legacy_file_json");
}

export function buildPublishedTemplate(overrides: Record<string, unknown> = {}) {
  const timestamp = "2026-06-07T00:00:00.000Z";
  return {
    template_id: "mobile-test-template",
    version: 1,
    name: "Mobile Test Template",
    status: "published",
    description: "Published template for control-plane tests",
    workspace_scope: "default",
    input_schema: {
      type: "object",
      properties: {
        goal: { type: "string" },
      },
      required: ["goal"],
    },
    policy: {
      max_parallel_nodes: 1,
      default_timeout_seconds: 900,
      budget_policy: {},
      approval_policy: {},
    },
    agent_profile_bindings: {
      backend: "backend",
    },
    nodes: [
      {
        id: "node_backend",
        name: "Backend Task",
        type: "agent_task",
        agent_profile: "backend",
        allowed_skills: ["coding-agent"],
        config: {
          allowed_tools: ["read", "write", "shell"],
          output_contract: {
            expected_artifacts: ["agent-report"],
          },
        },
        retry_policy: {
          max_attempts: 1,
          backoff_seconds: 5,
        },
        timeout_seconds: 900,
        parallelism: 1,
        approval_kind: null,
        human_input_schema: null,
      },
    ],
    edges: [],
    metadata: {
      legacy_workflow_compatibility: true,
    },
    created_at: timestamp,
    updated_at: timestamp,
    published_at: timestamp,
    ...overrides,
  };
}

export function seedTemplate(template = buildPublishedTemplate()): void {
  writeJson(path.join(TEMPLATES_DIR, `${template.template_id}.json`), template);
}

export function seedAgentProfile(input: {
  profile_id?: string;
  name: string;
  description?: string;
  runtime_agent_ref?: string;
  agent_runtime?: string;
  harness_profile?: string | null;
  provider_connection_id?: string | null;
  default_skills?: string[];
  allowed_tools?: string[];
  disallowed_skills?: string[];
  policy_tags?: string[];
  status?: "active" | "disabled";
  metadata?: Record<string, unknown>;
}): void {
  const timestamp = new Date().toISOString();
  const profileId = input.profile_id || input.name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "") || "legacy-agent";
  writeJson(path.join(AGENT_PROFILES_DIR, `${profileId}.json`), {
    profile_id: profileId,
    workspace_id: "default",
    name: input.name,
    description: input.description || "",
    provider_connection_id: input.provider_connection_id || null,
    default_skills: input.default_skills || [],
    allowed_tools: input.allowed_tools || [],
    disallowed_skills: input.disallowed_skills || [],
    policy_tags: input.policy_tags || [],
    status: input.status || "active",
    metadata: input.metadata || {},
    created_at: timestamp,
    updated_at: timestamp,
  });
}

export function seedSkill(input: UpsertSkillRequest): void {
  upsertSkill(input);
}

export function cleanupTestArtifacts(input: {
  templateId?: string;
  runId?: string;
  agentProfileId?: string;
  agentId?: string;
  skillId?: string;
  sessionId?: string;
}): void {
  if (input.templateId) {
    fs.rmSync(path.join(TEMPLATES_DIR, `${input.templateId}.json`), {
      force: true,
    });
  }

  if (input.runId) {
    fs.rmSync(path.join(RUNS_DIR, `${input.runId}.json`), { force: true });
    fs.rmSync(path.join(RUN_PLANS_DIR, `${input.runId}.json`), { force: true });
    fs.rmSync(path.join(RUN_PLAN_INITIAL_DIR, `${input.runId}.json`), { force: true });
    fs.rmSync(path.join(RUN_ROUTES_DIR, `${encodeURIComponent(input.runId)}.json`), { force: true });
    fs.rmSync(path.join(RUN_INITIALIZATION_DIR, `${encodeURIComponent(input.runId)}.json`), { force: true });
    fs.rmSync(path.join(EVALUATION_SNAPSHOTS_DIR, encodeURIComponent(input.runId)), {
      recursive: true,
      force: true,
    });
    fs.rmSync(path.join(SCORECARDS_DIR, encodeURIComponent(input.runId)), {
      recursive: true,
      force: true,
    });
    fs.rmSync(path.join(EVALUATIONS_DIR, encodeURIComponent(input.runId)), {
      recursive: true,
      force: true,
    });
    fs.rmSync(path.join(REPLAYS_DIR, encodeURIComponent(input.runId)), {
      recursive: true,
      force: true,
    });
    fs.rmSync(path.join(REPLAY_PLANS_DIR, encodeURIComponent(input.runId)), {
      recursive: true,
      force: true,
    });
    fs.rmSync(path.join(NODE_RUNS_DIR, input.runId), { recursive: true, force: true });
    fs.rmSync(path.join(EVENTS_DIR, input.runId), { recursive: true, force: true });
    fs.rmSync(path.join(ARTIFACTS_DIR, input.runId), { recursive: true, force: true });
    fs.rmSync(path.join(OBSERVABILITY_RUN_INDEX_DIR, `${encodeURIComponent(input.runId)}.json`), {
      force: true,
    });
    fs.rmSync(path.join(OBSERVABILITY_DIRTY_DIR, `${encodeURIComponent(input.runId)}.json`), {
      force: true,
    });

    for (const approval of listApprovals()) {
      if (approval.run_id === input.runId) {
        fs.rmSync(path.join(APPROVALS_DIR, `${approval.approval_id}.json`), {
          force: true,
        });
      }
    }

    for (const humanInput of listHumanInputs()) {
      if (humanInput.run_id === input.runId) {
        fs.rmSync(path.join(HUMAN_INPUTS_DIR, `${humanInput.input_request_id}.json`), {
          force: true,
        });
      }
    }
  }

  if (input.agentProfileId) {
    fs.rmSync(path.join(AGENT_PROFILES_DIR, `${input.agentProfileId}.json`), {
      force: true,
    });
  }

  if (input.agentId) {
    fs.rmSync(path.join(AGENT_DEFINITIONS_DIR, `${input.agentId}.json`), {
      force: true,
    });
    fs.rmSync(path.join(AGENT_VERSIONS_DIR, input.agentId), {
      recursive: true,
      force: true,
    });
  }

  if (input.skillId) {
    fs.rmSync(path.join(SKILLS_DIR, `${input.skillId}.json`), {
      force: true,
    });
  }

  if (input.sessionId) {
    fs.rmSync(path.join(SESSIONS_DIR, `${input.sessionId}.json`), {
      force: true,
    });
    fs.rmSync(path.join(SESSION_MESSAGES_DIR, input.sessionId), {
      recursive: true,
      force: true,
    });
    fs.rmSync(path.join(SESSION_INTERVENTIONS_DIR, input.sessionId), {
      recursive: true,
      force: true,
    });
    fs.rmSync(path.join(SESSION_ATTACHMENTS_DIR, input.sessionId), {
      recursive: true,
      force: true,
    });
  }
}

export interface StubExecutionAdapter extends ExecutionAdapter {
  runActions: Array<{ runId: string; action: RunAction }>;
  nodeActions: Array<{ runId: string; nodeRunId: string; action: NodeAction }>;
  maintenanceActions: string[];
  dispatchEnvelopes: DispatchEnvelope[];
}

export function createStubExecutionAdapter(options?: {
  maintenanceResult?: Awaited<ReturnType<ExecutionAdapter["runMaintenance"]>>;
}): StubExecutionAdapter {
  const runActions: Array<{ runId: string; action: RunAction }> = [];
  const nodeActions: Array<{ runId: string; nodeRunId: string; action: NodeAction }> = [];
  const maintenanceActions: string[] = [];
  const dispatchEnvelopes: DispatchEnvelope[] = [];

  return {
    kind: "stub",
    enqueueRun() {
      // no-op
    },
    notifyRunAction(runId, action) {
      runActions.push({ runId, action });
    },
    notifyNodeAction(runId, nodeRunId, action) {
      nodeActions.push({ runId, nodeRunId, action });
    },
    async dispatchNode(envelope) {
      dispatchEnvelopes.push(envelope);
      return {
        dispatch_id: `disp_stub_${envelope.node_run_id}`,
        provider_refs: {},
        status: "accepted",
      };
    },
    async handleReport() {
      // no-op
    },
    async runMaintenance(action) {
      maintenanceActions.push(action);
      return (
        options?.maintenanceResult || {
          action: "dispatch_sweep",
          adapter_kind: "stub",
          supported: false,
          message: "Stub adapter does not maintain external dispatch records.",
          summary: null,
        }
      );
    },
    runActions,
    nodeActions,
    maintenanceActions,
    dispatchEnvelopes,
  };
}

export function withSyntheticProviderToolProbe(fetchImpl: typeof fetch): typeof fetch {
  return (async (request, init = {}) => {
    let body: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(String(init.body || "{}"));
      body = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null;
    } catch {
      // Non-JSON requests are unrelated to the model capability probe.
    }
    const tools = Array.isArray(body?.tools) ? body.tools : [];
    const hasProbeTool = tools.some((candidate) => {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
      const tool = candidate as Record<string, unknown>;
      const fn = tool.function && typeof tool.function === "object" && !Array.isArray(tool.function)
        ? tool.function as Record<string, unknown>
        : null;
      return tool.name === "my_mate_connection_probe" || fn?.name === "my_mate_connection_probe";
    });
    if (!hasProbeTool || !body) return fetchImpl(request, init);

    const model = typeof body.model === "string" ? body.model : "provider-probe-model";
    const responseInput = Array.isArray(body.input) ? body.input : [];
    const hasResponseToolResult = responseInput.some((item) =>
      item && typeof item === "object" && !Array.isArray(item) &&
      (item as Record<string, unknown>).type === "function_call_output"
    );
    if (body.input !== undefined) {
      return hasResponseToolResult
        ? Response.json({
            id: "resp_test_probe_continuation",
            status: "completed",
            model,
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
          })
        : Response.json({
            id: "resp_test_probe_tool",
            status: "completed",
            model,
            output: [{ type: "function_call", call_id: "test_probe_call", name: "my_mate_connection_probe", arguments: "{}" }],
          });
    }

    const messages = Array.isArray(body.messages) ? body.messages : [];
    const anthropic = tools.some((candidate) =>
      candidate && typeof candidate === "object" && !Array.isArray(candidate) &&
      "input_schema" in (candidate as Record<string, unknown>)
    );
    if (anthropic) {
      const hasToolResult = messages.some((message) => {
        if (!message || typeof message !== "object" || Array.isArray(message)) return false;
        const content = (message as Record<string, unknown>).content;
        return Array.isArray(content) && content.some((item) =>
          item && typeof item === "object" && !Array.isArray(item) &&
          (item as Record<string, unknown>).type === "tool_result"
        );
      });
      return hasToolResult
        ? Response.json({ model, stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] })
        : Response.json({ model, stop_reason: "tool_use", content: [{
            type: "tool_use",
            id: "test_probe_call",
            name: "my_mate_connection_probe",
            input: {},
          }] });
    }

    const hasToolResult = messages.some((message) =>
      message && typeof message === "object" && !Array.isArray(message) &&
      (message as Record<string, unknown>).role === "tool"
    );
    return hasToolResult
      ? Response.json({ model, choices: [{ message: { content: "OK" } }] })
      : Response.json({ model, choices: [{ message: { content: null, tool_calls: [{
          id: "test_probe_call",
          type: "function",
          function: { name: "my_mate_connection_probe", arguments: "{}" },
        }] } }] });
  }) as typeof fetch;
}

export async function startTestServer(input?: {
  executionAdapter?: ExecutionAdapter;
  dispatcher?: RuntimeDispatcher;
  doctor?: Omit<DoctorServiceOptions, "runtimeStatus" | "executionAdapterKind">;
  security?: SecurityOptions;
  desktopBridgeToken?: string;
  conversation?: {
    fetchImpl?: typeof fetch;
    toolExecutor?: typeof executeConversationTool;
  };
  artifactWorker?: {
    preflight?: typeof checkArtifactWorkerAvailability;
    run?: typeof runArtifactWorker;
  };
  runtimeMemoryMonitor?: RuntimeMemoryMonitor;
  sessionWorkspaceProjectionTuning?: {
    activeCacheTtlMs?: number;
    quiescentCacheTtlMs?: number;
    streamBackstopIntervalMs?: number;
    streamPollIntervalMs?: number;
    streamBackstopJitterMs?: number;
  };
  onSessionWorkspaceProjectionBuild?: (event: {
    sessionId: string;
    quiescent: boolean;
  }) => void;
  synthesizeProviderToolProbe?: boolean;
}) {
  const { synthesizeProviderToolProbe = true, ...rawAppInput } = input || {};
  const appInput = rawAppInput.conversation?.fetchImpl
    ? { ...rawAppInput, conversation: { ...rawAppInput.conversation, fetchImpl: streamingProviderFetch(rawAppInput.conversation.fetchImpl) } }
    : rawAppInput;
  const app = createApp(appInput.doctor?.fetchImpl && synthesizeProviderToolProbe
    ? {
        ...appInput,
        doctor: {
          ...appInput.doctor,
          fetchImpl: withSyntheticProviderToolProbe(appInput.doctor.fetchImpl),
        },
      }
    : appInput);
  return await new Promise<{
    baseUrl: string;
    app: ReturnType<typeof createApp>;
    close: () => Promise<void>;
  }>((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Test server did not expose an address.");
      }
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        app,
        close: () =>
          new Promise<void>((done, reject) => {
            app.locals.stopUserSchedules?.();
            server.close((error) => {
              if (error) {
                reject(error);
                return;
              }
              done();
            });
            server.closeIdleConnections?.();
            // A completed test must not wait for a client keep-alive socket to expire.
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

export async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    ok: response.ok,
    body: text.trim() ? JSON.parse(text) : null,
  };
}

export async function putJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(url, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    ok: response.ok,
    body: text.trim() ? JSON.parse(text) : null,
  };
}

export async function getJson(url: string, headers: Record<string, string> = {}) {
  const response = await fetch(url, {
    headers,
  });
  const text = await response.text();
  return {
    status: response.status,
    ok: response.ok,
    body: text.trim() ? JSON.parse(text) : null,
  };
}

/**
 * HTTP and streaming Conversation turns share one executor (docs/144 C-09), which
 * always requests a streamed Provider response. Fixtures written as one JSON
 * Provider reply are replayed as the equivalent SSE stream when the request asks
 * for `stream: true`; SSE and error responses pass through unchanged.
 */
export function streamingProviderFetch(fetchImpl: typeof fetch): typeof fetch {
  return async (url, init) => {
    const response = await fetchImpl(url, init);
    let request: Record<string, unknown> = {};
    try {
      request = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    } catch {
      return response;
    }
    if (request.stream !== true || !response.ok || !(response.headers.get("content-type") || "").includes("json")) return response;
    const payload = await response.clone().json() as Record<string, unknown>;
    const sse = (frames: Array<[string | null, unknown]>) => new Response(
      frames.map(([event, data]) => `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`).join(""),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    if (Array.isArray(payload.content)) {
      const usage = (payload.usage || {}) as Record<string, number>;
      const frames: Array<[string, unknown]> = [["message_start", {
        type: "message_start",
        message: { id: payload.id || "msg_fixture", type: "message", role: "assistant", model: payload.model, content: [], stop_reason: null, usage: { input_tokens: usage.input_tokens || 0, output_tokens: 0 } },
      }]];
      (payload.content as Array<Record<string, unknown>>).forEach((block, index) => {
        if (block.type === "tool_use") {
          frames.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } }]);
          frames.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input ?? {}) } }]);
        } else if (block.type === "thinking") {
          frames.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } }]);
          frames.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: String(block.thinking || "") } }]);
        } else {
          frames.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }]);
          frames.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: String(block.text || "") } }]);
        }
        frames.push(["content_block_stop", { type: "content_block_stop", index }]);
      });
      frames.push(["message_delta", { type: "message_delta", delta: { stop_reason: payload.stop_reason ?? "end_turn", stop_sequence: null }, usage: { output_tokens: usage.output_tokens || 0 } }]);
      frames.push(["message_stop", { type: "message_stop" }]);
      return sse(frames);
    }
    if (Array.isArray(payload.choices)) {
      const choices = (payload.choices as Array<Record<string, unknown>>).map((choice, index) => {
        const message = (choice.message || {}) as Record<string, unknown>;
        const toolCalls = Array.isArray(message.tool_calls)
          ? (message.tool_calls as Array<Record<string, unknown>>).map((call, callIndex) => ({ index: callIndex, ...call }))
          : undefined;
        return { index, delta: { ...message, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: choice.finish_reason ?? "stop" };
      });
      return sse([[null, { ...payload, object: "chat.completion.chunk", choices }], [null, "[DONE]"]]);
    }
    return response;
  };
}


export { providerInstructionText } from "./provider-instruction-text.js";
