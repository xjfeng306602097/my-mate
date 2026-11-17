import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import v8 from "node:v8";
import {
  classifyLiveEnduranceEvidence,
  classifyLiveEnduranceFunctionalStatus,
  classifyLiveEnduranceMemory,
  classifyLiveEnduranceOverallStatus,
  classifyPersistedProviderModelIdentity,
  resolveLiveProviderModel,
} from "../src/live-endurance-evidence.js";
import { evaluateLiveEndurancePreflight } from "../src/live-endurance-preflight.js";

const startedAt = Date.now();
const serviceRoot = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(serviceRoot, "..", "..");
const runtimeWorkerVersion = String(JSON.parse(fs.readFileSync(path.join(repoRoot, "services", "runtime-worker", "package.json"), "utf8")).version || "0.1.0");
const runtimeWorkerImageName = process.env.MY_MATE_RUNTIME_WORKER_IMAGE
  || `${process.env.MY_MATE_RUNTIME_WORKER_IMAGE_REPOSITORY || "my-mate-runtime-worker"}:${process.env.MY_MATE_RUNTIME_WORKER_RELEASE_VERSION || runtimeWorkerVersion}`;
const sourceDataRoot = path.join(serviceRoot, "data");
const connectionId = (process.env.MY_MATE_LIVE_PROVIDER_CONNECTION_ID || "openai-default").trim();
const synthetic = (process.env.MY_MATE_MILLION_TOKEN_MODE || "real").trim().toLowerCase() === "synthetic";
const targetInputTokens = Math.max(1, Math.floor(Number(process.env.MY_MATE_LONG_TASK_TARGET_INPUT_TOKENS || 1_000_000)));
const requiredToolRounds = Math.max(14, Math.min(60, Math.floor(Number(process.env.MY_MATE_LONG_TASK_REQUIRED_TOOL_ROUNDS || Math.ceil(targetInputTokens / 50_000)))));
const minimumDurationMs = Math.max(0, Math.min(24 * 60 * 60_000, Math.floor(Number(process.env.MY_MATE_LONG_TASK_MIN_DURATION_MS || 0))));
const soakIntervalMs = Math.max(1_000, Math.min(30 * 60_000, Math.floor(Number(process.env.MY_MATE_LONG_TASK_SOAK_INTERVAL_MS || 60_000))));
const maxSoakTurns = Math.max(0, Math.min(1_440, Math.floor(Number(
  process.env.MY_MATE_LONG_TASK_MAX_SOAK_TURNS
  || (minimumDurationMs > 0 ? Math.ceil(minimumDurationMs / soakIntervalMs) + 4 : 0),
))));
const sourceConnectionPath = path.join(sourceDataRoot, "provider-connections", `${connectionId}.json`);
const sourceConnectionExists = fs.existsSync(sourceConnectionPath);
const sourceConnection = sourceConnectionExists
  ? JSON.parse(fs.readFileSync(sourceConnectionPath, "utf8")) as Record<string, unknown>
  : synthetic ? {
    connection_id: connectionId,
    status: "active",
    verification: { status: "verified" },
    default_model: "synthetic-long-task-model",
    provider: "anthropic-compatible",
    protocol: "anthropic-messages",
    base_url: "https://synthetic-provider.invalid",
  } : {
    connection_id: connectionId,
    status: null,
    verification: null,
    default_model: null,
    models: [],
  };
const declaredModels = Array.isArray(sourceConnection.models)
  ? sourceConnection.models.filter((value): value is string => typeof value === "string")
  : [];
const runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
const reportRoot = path.join(repoRoot, "output", "live-endurance", runId);
let modelSelection: ReturnType<typeof resolveLiveProviderModel> | null = null;
let modelSelectionError: string | null = null;
try {
  modelSelection = resolveLiveProviderModel({
    defaultModel: typeof sourceConnection.default_model === "string" ? sourceConnection.default_model : null,
    declaredModels,
    modelOverride: process.env.MY_MATE_LIVE_PROVIDER_MODEL,
  });
} catch (error) {
  modelSelectionError = error instanceof Error ? error.message : String(error);
}

function dockerProbe(args: string[]): { available: boolean; detail: string } {
  const dockerBin = process.env.MY_MATE_RUNTIME_DOCKER_BIN || "docker";
  try {
    const result = spawnSync(dockerBin, args, { encoding: "utf8", windowsHide: true, timeout: 10_000 });
    if (result.error) return { available: false, detail: `${dockerBin} ${args.join(" ")}: ${result.error.message}` };
    if (result.status !== 0) return { available: false, detail: `${dockerBin} ${args.join(" ")}: ${(result.stderr || result.stdout || `exit ${result.status}`).trim().slice(0, 500)}` };
    return { available: true, detail: (result.stdout || "Docker command succeeded.").trim().slice(0, 500) };
  } catch (error) {
    return { available: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

const dockerDaemon = synthetic
  ? { available: false, detail: "Synthetic mode does not probe Docker." }
  : dockerProbe(["version", "--format", "{{.Server.Version}}"]);
const runtimeWorkerImage = synthetic
  ? { available: false, image: runtimeWorkerImageName, detail: "Synthetic mode does not inspect the Runtime Worker image." }
  : dockerDaemon.available
    ? { ...dockerProbe(["image", "inspect", runtimeWorkerImageName, "--format", "{{.Id}}"]), image: runtimeWorkerImageName }
    : { available: false, image: runtimeWorkerImageName, detail: "Skipped image inspection because the Docker daemon is unavailable." };
const verification = sourceConnection.verification && typeof sourceConnection.verification === "object"
  ? sourceConnection.verification as Record<string, unknown>
  : null;
const preflight = evaluateLiveEndurancePreflight({
  synthetic,
  dockerDaemon,
  runtimeWorkerImage,
  connection: {
    exists: sourceConnectionExists || synthetic,
    active: sourceConnection.status === "active",
    verificationStatus: typeof verification?.status === "string" ? verification.status : null,
    verificationModel: typeof verification?.model === "string" ? verification.model : null,
  },
  requestedModel: modelSelection?.requested_model || null,
  declaredModels: modelSelection?.declared_models || declaredModels,
  modelSelectionError,
});
if (!preflight.provider_request_allowed) {
  const preflightReport = {
    ok: false,
    schema_version: 1,
    kind: "my-mate.live-endurance",
    phase: "preflight",
    mode: "live",
    provider_request_started: false,
    provider_connection_id: connectionId,
    requested_model: modelSelection?.requested_model || process.env.MY_MATE_LIVE_PROVIDER_MODEL || null,
    target_input_tokens: targetInputTokens,
    required_tool_rounds: requiredToolRounds,
    minimum_duration_ms: minimumDurationMs,
    soak_interval_ms: soakIntervalMs,
    max_soak_turns: maxSoakTurns,
    runtime_worker_image: runtimeWorkerImageName,
    preflight,
    generated_at: new Date().toISOString(),
    secrets_included: false,
  };
  fs.mkdirSync(reportRoot, { recursive: true });
  fs.writeFileSync(path.join(reportRoot, "report.json"), `${JSON.stringify(preflightReport, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(reportRoot, "manifest.json"), `${JSON.stringify({
    schema_version: 1,
    kind: "my-mate.live-endurance",
    run_id: runId,
    mode: "live",
    status: "preflight_failed",
    provider_request_started: false,
    report: "report.json",
    secrets_included: false,
    generated_at: preflightReport.generated_at,
  }, null, 2)}\n`, "utf8");
  console.error(JSON.stringify(preflightReport, null, 2));
  process.exit(2);
}
const model = modelSelection!.requested_model;

const runtimeRoot = path.join(repoRoot, "tmp", "live-endurance", runId);
const dataRoot = path.join(runtimeRoot, "data");
const workspaceRoot = path.join(runtimeRoot, "workspace");
fs.mkdirSync(path.join(dataRoot, "provider-connections"), { recursive: true });
fs.mkdirSync(workspaceRoot, { recursive: true });
if (fs.existsSync(path.join(sourceDataRoot, "provider-secrets"))) {
  fs.cpSync(path.join(sourceDataRoot, "provider-secrets"), path.join(dataRoot, "provider-secrets"), { recursive: true });
}

const testConnection = {
  ...sourceConnection,
  provider: synthetic ? "anthropic-compatible" : sourceConnection.provider,
  protocol: synthetic ? "anthropic-messages" : sourceConnection.protocol,
  base_url: synthetic ? "https://synthetic-provider.invalid" : sourceConnection.base_url,
  // The isolated fixture is intentionally pinned.  A Session-level model
  // override alone is insufficient because Agent binding fallback may select
  // the Connection default on a resumed turn.
  models: [model],
  default_model: model,
  max_input_tokens: 160_000,
  max_output_tokens: 8_192,
  context_compression_enabled: true,
  context_compression_threshold_percent: 50,
  max_continuation_rounds: Math.max(16, requiredToolRounds + 4),
  max_tool_rounds: Math.max(24, requiredToolRounds + 4),
  ...(synthetic ? { credential_source: "env", credential_env: "MY_MATE_SYNTHETIC_ENDURANCE_KEY" } : {}),
};
fs.writeFileSync(
  path.join(dataRoot, "provider-connections", `${connectionId}.json`),
  `${JSON.stringify(testConnection, null, 2)}\n`,
  "utf8",
);
process.env.MY_MATE_DATA_DIR = dataRoot;
process.env.MY_MATE_CONVERSATION_TIMEOUT_MS = String(Number(process.env.MY_MATE_LONG_TASK_TIMEOUT_MS || 30 * 60_000));
if (synthetic) process.env.MY_MATE_SYNTHETIC_ENDURANCE_KEY = "synthetic-endurance-credential";

const [
  { createApp },
  { createSession, getSession, saveSession },
  { createSessionMessage, listSessionMessages },
  { getLatestTaskCheckpoint, getTaskCheckpointSessionAggregate },
  { registerWorkspaceBinding },
  { getRuntimeWorkspaceChangeSet, applyRuntimeWorkspaceChangeSet },
  { getConversationEventRetentionStatus },
  { CONVERSATION_EVENTS_DIR, SESSION_MESSAGES_DIR },
] = await Promise.all([
  import("../src/app.js"),
  import("../src/session-store.js"),
  import("../src/session-message-store.js"),
  import("../src/task-checkpoint-store.js"),
  import("../src/workspace-binding-store.js"),
  import("../src/runtime/workspace-change-set.js"),
  import("../src/conversation-event-store.js"),
  import("../src/config.js"),
]);

const session = createSession({
  initial_message: "Build and verify Neon Circuit Arena as a million-token long task.",
  autonomy_mode: "assisted",
  provider_connection_id: connectionId,
  model,
  created_by: "million-token-game-live",
});
session.metadata = {
  ...session.metadata,
  long_task_budget: {
    max_wall_time_ms: 2 * 60 * 60 * 1_000,
    max_turn_attempts: 12,
    max_total_tokens: 4_000_000,
  },
};
saveSession(session);

// Historical design records are deliberately compressible. The current user
// specification remains immutable and is resent through every real tool round.
for (let index = 0; index < 12; index += 1) {
  createSessionMessage({
    session_id: session.session_id,
    role: index % 2 === 0 ? "user" : "orchestrator",
    kind: "text",
    content: {
      text: `Historical game architecture review ${index + 1}. ${"Canvas lifecycle, deterministic update loop, keyboard input, collision evidence, accessible HUD, responsive viewport, restart safety, and offline delivery were reviewed. ".repeat(45)}`,
    },
  });
}

const acceptanceMatrix = Array.from({ length: 2_800 }, (_, index) => {
  const id = String(index + 1).padStart(5, "0");
  return `AC-${id}: preserve deterministic gameplay, responsive canvas sizing, keyboard and pointer input, readable HUD, pause/restart behavior, collision safety, offline execution, and maintainable JavaScript boundaries.`;
}).join("\n");

const taskPrompt = [
  "Build a polished browser game named Neon Circuit Arena in the authorized empty Workspace.",
  "It must be a complete offline HTML5 Canvas survival game with index.html, styles.css, game.js, and README.md.",
  "Gameplay requirements: move with WASD/arrows, aim with pointer, auto-fire energy bolts, enemy waves, pickups, score, combo, health, pause, restart, responsive high-DPI canvas, and a clear game-over state.",
  "Visual requirements: dark neutral arena, cyan player energy, red/pink enemies, amber pickups, crisp HUD, subtle particles, screen shake, no external assets, and no network dependency.",
  "Engineering requirements: deterministic delta-time update, bounded entity arrays, collision helpers, input cleanup, requestAnimationFrame lifecycle, visibility pause, and concise comments only where needed.",
  "Execute the following protocol using exactly one tool call in each Provider round. Never batch multiple tool calls in one response:",
  "1. Call workspace_status.",
  "2. Call workspace_apply_operations with idempotency_key game-index-v1 to create only index.html.",
  "3. Call workspace_apply_operations with idempotency_key game-styles-v1 to create only styles.css.",
  "4. Call workspace_apply_operations with idempotency_key game-script-v1 to create only game.js.",
  "5. Call workspace_apply_operations with idempotency_key game-readme-v1 to create only README.md.",
  "6. Call workspace_list to verify the file set.",
  "7. Call workspace_read_text for index.html.",
  "8. Call workspace_read_text for styles.css.",
  "9. Call workspace_read_text for game.js.",
  "10. Call workspace_read_text for README.md.",
  "11. Call workspace_status.",
  "12. Call workspace_list again.",
  "13. Call workspace_read_text for game.js again to verify the final implementation survived context continuation.",
  "14. Call workspace_status one final time.",
  `15. Continue making exactly one verification tool call per Provider round until you have made at least ${requiredToolRounds} tool calls in total. Rotate workspace_status, workspace_list, and workspace_read_text for game.js; then provide the final completion report.`,
  "Do not stop at a plan, do not say you will work later, and do not claim completion without tool evidence.",
  "The following large acceptance matrix is intentional long-context evidence. Do not reproduce it in output; implement its shared constraints:",
  acceptanceMatrix,
].join("\n\n");
createSessionMessage({
  session_id: session.session_id,
  role: "user",
  kind: "text",
  content: { text: taskPrompt },
});

registerWorkspaceBinding({
  workspaceId: session.workspace_id || "default",
  sessionId: session.session_id,
  desktopInstanceId: "million-token-game-desktop",
  capabilityId: "million-token-game-capability",
  rootPath: workspaceRoot,
  access: "snapshot-read",
  scope: "session",
});

interface EnduranceSample {
  captured_at: string;
  elapsed_ms: number;
  memory: { rss: number; heapTotal: number; heapUsed: number; external: number; arrayBuffers: number };
  conversation_event_sequence: number;
  conversation_event_bytes: number;
  session_message_count: number;
  session_message_bytes: number;
  checkpoint: {
    checkpoint_id: string | null;
    cumulative_reported_input_tokens: number;
    cumulative_estimated_input_tokens: number;
    cumulative_total_tokens: number;
    input_token_accounting: string | null;
    compaction_count: number;
  };
}

function directoryBytes(root: string): number {
  if (!fs.existsSync(root)) return 0;
  let total = 0;
  const visit = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) visit(target);
      else if (entry.isFile()) {
        try { total += fs.statSync(target).size; } catch { /* Files may rotate while sampling. */ }
      }
    }
  };
  try { visit(root); } catch { /* Evidence collection must not interrupt the live task. */ }
  return total;
}

const enduranceSamples: EnduranceSample[] = [];
function captureEnduranceSample(): void {
  const memory = process.memoryUsage();
  const checkpoint = getLatestTaskCheckpoint(session.session_id);
  const retention = getConversationEventRetentionStatus({ workspaceId: session.workspace_id || "default", sessionId: session.session_id });
  enduranceSamples.push({
    captured_at: new Date().toISOString(),
    elapsed_ms: Date.now() - startedAt,
    memory: {
      rss: memory.rss,
      heapTotal: memory.heapTotal,
      heapUsed: memory.heapUsed,
      external: memory.external,
      arrayBuffers: memory.arrayBuffers,
    },
    conversation_event_sequence: retention.latest_sequence,
    conversation_event_bytes: directoryBytes(path.join(CONVERSATION_EVENTS_DIR, encodeURIComponent(session.session_id))),
    session_message_count: listSessionMessages(session.session_id).length,
    session_message_bytes: directoryBytes(path.join(SESSION_MESSAGES_DIR, session.session_id)),
    checkpoint: {
      checkpoint_id: checkpoint?.checkpoint_id || null,
      cumulative_reported_input_tokens: checkpoint?.long_task_runtime.cumulative_reported_input_tokens || 0,
      cumulative_estimated_input_tokens: checkpoint?.long_task_runtime.cumulative_estimated_input_tokens || 0,
      cumulative_total_tokens: checkpoint?.long_task_runtime.cumulative_total_tokens || 0,
      input_token_accounting: checkpoint?.long_task_runtime.input_token_accounting || null,
      compaction_count: checkpoint?.provider_state?.compaction_count || 0,
    },
  });
}

function buildOomMemoryEvidence(samples: readonly EnduranceSample[]) {
  const initial = samples[0]?.memory || process.memoryUsage();
  const final = samples.at(-1)?.memory || process.memoryUsage();
  const peak = samples.reduce((maximum, sample) => ({
    rss: Math.max(maximum.rss, sample.memory.rss),
    heapUsed: Math.max(maximum.heapUsed, sample.memory.heapUsed),
    heapTotal: Math.max(maximum.heapTotal, sample.memory.heapTotal),
  }), { rss: initial.rss, heapUsed: initial.heapUsed, heapTotal: initial.heapTotal });
  const elapsedMs = Math.max(1, (samples.at(-1)?.elapsed_ms || 0) - (samples[0]?.elapsed_ms || 0));
  const bucketMs = Math.max(60_000, Math.min(10 * 60_000, Math.floor(elapsedMs / 12)));
  const buckets = new Map<number, number[]>();
  for (const sample of samples) {
    const bucket = Math.floor(sample.elapsed_ms / bucketMs);
    const values = buckets.get(bucket) || [];
    values.push(sample.memory.heapUsed);
    buckets.set(bucket, values);
  }
  const completeBuckets = [...buckets.entries()]
    .filter(([bucket]) => bucket < Math.floor((samples.at(-1)?.elapsed_ms || 0) / bucketMs))
    .map(([bucket, values]) => ({
      elapsed_ms: bucket * bucketMs,
      heap_used_bytes: Math.min(...values),
    }));
  const firstLowWater = completeBuckets[0];
  const lastLowWater = completeBuckets.at(-1);
  const lowWaterElapsedMs = Math.max(1, (lastLowWater?.elapsed_ms || 0) - (firstLowWater?.elapsed_ms || 0));
  const lowWaterSlope = firstLowWater && lastLowWater
    ? Math.round(((lastLowWater.heap_used_bytes - firstLowWater.heap_used_bytes) / lowWaterElapsedMs) * 60_000)
    : 0;
  const heapLimit = v8.getHeapStatistics().heap_size_limit;
  return {
    sample_count: samples.length,
    heap_limit_bytes: heapLimit,
    initial: initial,
    final,
    peak,
    heap_used_slope_bytes_per_minute: Math.round(((final.heapUsed - initial.heapUsed) / elapsedMs) * 60_000),
    heap_low_water_slope_bytes_per_minute: lowWaterSlope,
    heap_low_water_samples: completeBuckets,
    heap_headroom_bytes_at_peak: Math.max(0, heapLimit - peak.heapUsed),
    peak_heap_fraction_of_limit: Number((peak.heapUsed / Math.max(1, heapLimit)).toFixed(6)),
  };
}

captureEnduranceSample();
const enduranceSampler = setInterval(captureEnduranceSample, 5_000);
enduranceSampler.unref?.();

let authorizationRequests = 0;
let verificationFollowupTurns = 0;
let soakTurns = 0;
const maxVerificationFollowupTurns = Math.max(3, Math.min(32, Math.ceil(targetInputTokens / 100_000) + 4));
const progress: Array<Record<string, unknown>> = [];
let streamedText = "";
function sseRound(input: { inputTokens: number; stopReason: "tool_use" | "end_turn"; text?: string; toolCall?: { id: string; name: string; arguments: Record<string, unknown> } }): Response {
  const events: string[] = [`data: ${JSON.stringify({ type: "message_start", message: { model, usage: { input_tokens: input.inputTokens } } })}\n\n`];
  if (input.text) events.push(`data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: input.text } })}\n\n`);
  if (input.toolCall) events.push(`data: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: input.toolCall.id, name: input.toolCall.name, input: input.toolCall.arguments } })}\n\n`);
  events.push(`data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: input.stopReason }, usage: { output_tokens: 180 } })}\n\n`, "data: {\"type\":\"message_stop\"}\n\n");
  return new Response(events.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}
let syntheticRound = 0;
const syntheticFetch: typeof fetch = async (_url, init) => {
  const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
  if (String(body.system || "").startsWith("Compress a long-running task conversation")) {
    return new Response(JSON.stringify({ model, stop_reason: "end_turn", content: [{ type: "text", text: "Preserve completed game operations and continue verification from workspace_status." }], usage: { input_tokens: 1_200, output_tokens: 80 } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  syntheticRound += 1;
  const inputTokens = 90_000;
  const fileOperations = (index: number) => {
    const file = ["index.html", "styles.css", "game.js", "README.md"][index] || `extra-${index}.txt`;
    const content = file === "index.html"
      ? `<canvas id="arena" aria-label="Neon Circuit Arena"></canvas>\n<script src="game.js"></script>\n${"<!-- offline game shell -->\n".repeat(24)}`
      : file === "game.js"
        ? `const canvas = document.querySelector("#arena");\nfunction frame(time) { /* deterministic update loop */ requestAnimationFrame(frame); }\nrequestAnimationFrame(frame);\n${"// bounded entity and collision update\n".repeat(24)}`
        : `${file}\n${"Neon Circuit Arena offline survival game requirements and verification notes.\n".repeat(24)}`;
    return [{ kind: "write", path: file, content }];
  };
  const calls: Array<Parameters<typeof sseRound>[0]> = [
    { inputTokens, stopReason: "tool_use", toolCall: { id: "synthetic-status", name: "workspace_status", arguments: {} } },
    ...[0, 1, 2, 3].map((index) => ({ inputTokens, stopReason: "tool_use" as const, toolCall: { id: `synthetic-write-${index}`, name: "workspace_apply_operations", arguments: { idempotency_key: `game-${index}-v1`, operations: fileOperations(index) } } })),
    { inputTokens, stopReason: "tool_use", toolCall: { id: "synthetic-list", name: "workspace_list", arguments: {} } },
    ...["index.html", "styles.css", "game.js", "README.md"].map((file) => ({ inputTokens, stopReason: "tool_use" as const, toolCall: { id: `synthetic-read-${file}`, name: "workspace_read_text", arguments: { path: file } } })),
    { inputTokens, stopReason: "tool_use", toolCall: { id: "synthetic-status-2", name: "workspace_status", arguments: {} } },
    { inputTokens, stopReason: "tool_use", toolCall: { id: "synthetic-list-2", name: "workspace_list", arguments: {} } },
    { inputTokens, stopReason: "tool_use", toolCall: { id: "synthetic-read-game-2", name: "workspace_read_text", arguments: { path: "game.js" } } },
    // One authorization boundary is intentionally exercised and is not counted
    // as a completed Provider tool round, so the fixture includes one spare call.
    ...Array.from({ length: Math.max(0, requiredToolRounds - 12) }, (_, index) => ({
      inputTokens,
      stopReason: "tool_use" as const,
      toolCall: {
        id: `synthetic-endurance-${index + 1}`,
        name: index % 3 === 0 ? "workspace_status" : index % 3 === 1 ? "workspace_list" : "workspace_read_text",
        arguments: index % 3 === 2 ? { path: "game.js" } : {},
      },
    })),
    { inputTokens, stopReason: "end_turn", text: "Verified the complete Neon Circuit Arena game. All requested files were written, read back, and the final implementation is ready." },
  ];
  return sseRound(calls[Math.min(syntheticRound, calls.length) - 1] || calls.at(-1)!);
};
const app = createApp(synthetic ? { conversation: { fetchImpl: syntheticFetch } } : undefined);
const turnController = new AbortController();
const turnTimeout = setTimeout(() => turnController.abort(new Error("Live endurance task timed out.")), Number(process.env.MY_MATE_LONG_TASK_TIMEOUT_MS || 30 * 60_000));
turnTimeout.unref?.();
let turnError: string | null = null;
const streamEnduranceTurn = () => app.locals.streamConversationTurn({
  sessionId: session.session_id,
  resumeLatestUser: true,
  signal: turnController.signal,
  allowedToolNames: [
    "workspace_status",
    "workspace_apply_operations",
    "workspace_list",
    "workspace_read_text",
  ],
  onDelta: (delta: string) => { streamedText += delta; },
  onToolProgress: (event: Record<string, unknown>) => { progress.push(structuredClone(event)); },
  onDesktopCapability: async (request: { type: string }) => {
    assert.equal(request.type, "workspace.authorize");
    authorizationRequests += 1;
    registerWorkspaceBinding({
      workspaceId: session.workspace_id || "default",
      sessionId: session.session_id,
      desktopInstanceId: "million-token-game-desktop",
      capabilityId: "million-token-game-capability",
      rootPath: workspaceRoot,
      access: "sandbox-write",
      scope: "session",
    });
  },
});
const delay = (durationMs: number) => new Promise<void>((resolve, reject) => {
  if (durationMs <= 0) {
    resolve();
    return;
  }
  const timeout = setTimeout(() => {
    turnController.signal.removeEventListener("abort", onAbort);
    resolve();
  }, durationMs);
  const onAbort = () => {
    clearTimeout(timeout);
    reject(turnController.signal.reason || new Error("Live endurance task was aborted during soak."));
  };
  turnController.signal.addEventListener("abort", onAbort, { once: true });
});
try {
  await streamEnduranceTurn();
  let aggregate = getTaskCheckpointSessionAggregate(session.session_id);
  while (
    !synthetic &&
    (
      (aggregate?.tool_rounds || 0) < requiredToolRounds ||
      (["reported", "mixed"].includes(aggregate?.input_token_accounting || "") &&
        (aggregate?.cumulative_reported_input_tokens || 0) < targetInputTokens)
    ) &&
    verificationFollowupTurns < maxVerificationFollowupTurns
  ) {
    const completedRounds = aggregate?.tool_rounds || 0;
    const reportedUsageAvailable = ["reported", "mixed"].includes(aggregate?.input_token_accounting || "");
    const completedReportedTokens = reportedUsageAvailable
      ? aggregate?.cumulative_reported_input_tokens || 0
      : null;
    const remainingRounds = Math.max(0, requiredToolRounds - completedRounds);
    const remainingReportedTokens = completedReportedTokens === null
      ? null
      : Math.max(0, targetInputTokens - completedReportedTokens);
    verificationFollowupTurns += 1;
    createSessionMessage({
      session_id: session.session_id,
      role: "user",
      kind: "text",
      content: {
        text: [
          `Endurance verification continuation ${verificationFollowupTurns}.`,
          `The durable Session has completed ${completedRounds} Provider tool rounds; strict acceptance requires at least ${requiredToolRounds}.`,
          completedReportedTokens === null
            ? "Provider-reported input usage is unavailable; estimated usage remains capacity evidence only."
            : `Provider-reported input usage is ${completedReportedTokens}; strict acceptance requires at least ${targetInputTokens}, leaving ${remainingReportedTokens}.`,
          remainingRounds > 0
            ? `Make at least ${remainingRounds} additional verification tool calls now, exactly one tool call per Provider response.`
            : "Make one additional verification tool call now, then report the observed result.",
          "Rotate workspace_read_text for README.md and game.js, workspace_list, and workspace_status.",
          "Do not modify the completed files and do not stop before the required verification calls have succeeded.",
          "The following repeated verification dossier is intentional context endurance load. Do not reproduce it in output; use it only to verify that the completed project still satisfies the shared constraints:",
          acceptanceMatrix,
        ].join(" "),
      },
    });
    await streamEnduranceTurn();
    aggregate = getTaskCheckpointSessionAggregate(session.session_id);
  }
  while (
    !synthetic
    && Date.now() - startedAt < minimumDurationMs
    && soakTurns < maxSoakTurns
  ) {
    const remainingDurationMs = Math.max(0, minimumDurationMs - (Date.now() - startedAt));
    await delay(Math.min(soakIntervalMs, remainingDurationMs));
    if (Date.now() - startedAt >= minimumDurationMs) break;
    soakTurns += 1;
    const currentAggregate = getTaskCheckpointSessionAggregate(session.session_id);
    createSessionMessage({
      session_id: session.session_id,
      role: "user",
      kind: "text",
      content: {
        text: [
          `Long-duration soak checkpoint ${soakTurns} of at most ${maxSoakTurns}.`,
          `The same durable Session has been active for ${Date.now() - startedAt} ms and must remain healthy for at least ${minimumDurationMs} ms.`,
          `Current persisted accounting is ${currentAggregate?.cumulative_total_tokens || 0} total tokens across ${currentAggregate?.turn_attempts || 0} turns with ${currentAggregate?.tool_rounds || 0} tool rounds.`,
          "Call workspace_status exactly once, verify that the completed Neon Circuit Arena Change Set remains durable, and return a concise checkpoint result.",
          "Do not modify files, create a new task, or start another Workflow.",
        ].join(" "),
      },
    });
    await streamEnduranceTurn();
  }
} catch (error) {
  turnError = error instanceof Error ? error.message : String(error);
}
clearTimeout(turnTimeout);
clearInterval(enduranceSampler);
captureEnduranceSample();

function writeEnduranceArtifacts(report: Record<string, unknown>, manifest: Record<string, unknown>): void {
  fs.mkdirSync(reportRoot, { recursive: true });
  fs.writeFileSync(path.join(reportRoot, "samples.json"), `${JSON.stringify(enduranceSamples, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(reportRoot, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(reportRoot, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

if (turnError) {
  const failureEvidence = classifyLiveEnduranceEvidence({
    mode: synthetic ? "synthetic" : "live",
    targetInputTokens,
    reportedInputTokens: 0,
    estimatedInputTokens: 0,
    accounting: "unavailable",
  });
  const failureModelIdentity = classifyPersistedProviderModelIdentity({ requestedModel: model, evidence: [] });
  const failureOverallStatus = classifyLiveEnduranceOverallStatus({
    mode: synthetic ? "synthetic" : "live",
    functionalStatus: "failed",
    modelIdentityStatus: failureModelIdentity.status,
    reportedAcceptanceStatus: failureEvidence.reported_acceptance.status,
  });
  const failureReport = {
    ok: false,
    mode: synthetic ? "synthetic" : "live",
    target_input_tokens: targetInputTokens,
    required_tool_rounds: requiredToolRounds,
    minimum_duration_ms: minimumDurationMs,
    soak_interval_ms: soakIntervalMs,
    max_soak_turns: maxSoakTurns,
    soak_turns: soakTurns,
    provider_connection_id: connectionId,
    requested_model: model,
    isolated_connection_model_lock: { models: [model], default_model: model },
    model_selection: modelSelection,
    evidence: failureEvidence,
    functional_status: { status: "failed", reasons: [turnError] },
    overall_status: failureOverallStatus,
    capacity_status: failureEvidence.capacity_status,
    reported_acceptance: failureEvidence.reported_acceptance,
    model_identity: failureModelIdentity,
    session_id: session.session_id,
    failure_reason: turnError,
    authorization_requests: authorizationRequests,
    provider_progress_events: progress.length,
    duration_ms: Date.now() - startedAt,
    oom_memory_evidence: buildOomMemoryEvidence(enduranceSamples),
  };
  writeEnduranceArtifacts(failureReport, {
    schema_version: 1,
    kind: "my-mate.live-endurance",
    mode: synthetic ? "synthetic" : "live",
    status: failureOverallStatus.status,
    target_input_tokens: targetInputTokens,
    report: "report.json",
    samples: "samples.json",
    secrets_included: false,
  });
  console.error(JSON.stringify(failureReport, null, 2));
  process.exitCode = 2;
  process.exit();
}

const finalSession = getSession(session.session_id)!;
const checkpoint = getLatestTaskCheckpoint(session.session_id);
const checkpointAggregate = getTaskCheckpointSessionAggregate(session.session_id);
const changeSetId = String(finalSession.metadata.latest_workspace_change_set_id || "");
const changeSet = changeSetId ? getRuntimeWorkspaceChangeSet(changeSetId) : null;
const expectedFiles = ["index.html", "styles.css", "game.js", "README.md"];
const persistedProviderEvidence = listSessionMessages(session.session_id)
  .filter((message) => message.content.response_source === "provider")
  .map((message) => {
    const usage = message.content.usage;
    return {
      message_id: message.message_id,
      requested_model: typeof message.content.requested_model === "string" ? message.content.requested_model : null,
      response_model: typeof message.content.response_model === "string" ? message.content.response_model : null,
      usage: usage && typeof usage === "object"
        ? {
            input_tokens: typeof (usage as Record<string, unknown>).input_tokens === "number" ? (usage as Record<string, number>).input_tokens : null,
            output_tokens: typeof (usage as Record<string, unknown>).output_tokens === "number" ? (usage as Record<string, number>).output_tokens : null,
            input_tokens_reported: typeof (usage as Record<string, unknown>).input_tokens_reported === "number" ? (usage as Record<string, number>).input_tokens_reported : undefined,
            input_tokens_estimated: typeof (usage as Record<string, unknown>).input_tokens_estimated === "number" ? (usage as Record<string, number>).input_tokens_estimated : undefined,
            input_token_accounting: typeof (usage as Record<string, unknown>).input_token_accounting === "string" ? (usage as Record<string, string>).input_token_accounting : undefined,
          }
        : null,
    };
  });
const modelIdentity = classifyPersistedProviderModelIdentity({ requestedModel: model, evidence: persistedProviderEvidence });
const outputValidationFailures: string[] = [];
if (!checkpoint) outputValidationFailures.push("No TaskCheckpoint was persisted.");
if (!changeSet) outputValidationFailures.push("The model did not produce a verified Workspace Change Set.");
if (changeSet && changeSet.status !== "pending") outputValidationFailures.push(`Workspace Change Set has status ${changeSet.status}, expected pending.`);
if (changeSet && changeSet.changes.length < expectedFiles.length) outputValidationFailures.push(`Workspace Change Set contains ${changeSet.changes.length} files, expected at least ${expectedFiles.length}.`);

if (!outputValidationFailures.length) {
  try {
    applyRuntimeWorkspaceChangeSet({
      changeSetId,
      actor: "million-token-game-live",
      comment: "Apply the explicitly requested million-token game acceptance output.",
    });
    for (const relativePath of expectedFiles) {
      const file = path.join(workspaceRoot, relativePath);
      if (!fs.existsSync(file) || fs.statSync(file).size <= 200) outputValidationFailures.push(`${relativePath} was not created with substantive content.`);
    }
    if (fs.existsSync(path.join(workspaceRoot, "index.html")) && !/canvas/iu.test(fs.readFileSync(path.join(workspaceRoot, "index.html"), "utf8"))) outputValidationFailures.push("index.html does not contain the required canvas.");
    if (fs.existsSync(path.join(workspaceRoot, "game.js")) && !/requestAnimationFrame/u.test(fs.readFileSync(path.join(workspaceRoot, "game.js"), "utf8"))) outputValidationFailures.push("game.js does not contain the required render loop.");
  } catch (error) {
    outputValidationFailures.push(error instanceof Error ? error.message : String(error));
  }
}

const reportedUsageAvailable = ["reported", "mixed"].includes(checkpointAggregate?.input_token_accounting || "");
const evidence = classifyLiveEnduranceEvidence({
  mode: synthetic ? "synthetic" : "live",
  targetInputTokens,
  reportedInputTokens: reportedUsageAvailable
    ? checkpointAggregate?.cumulative_reported_input_tokens || 0
    : null,
  estimatedInputTokens: checkpointAggregate?.cumulative_estimated_input_tokens || 0,
  accounting: checkpointAggregate?.input_token_accounting || "unavailable",
});
const oomMemoryEvidence = buildOomMemoryEvidence(enduranceSamples);
const memoryAcceptance = classifyLiveEnduranceMemory({
  heapLowWaterSlopeBytesPerMinute: oomMemoryEvidence.heap_low_water_slope_bytes_per_minute,
  peakHeapFractionOfLimit: oomMemoryEvidence.peak_heap_fraction_of_limit,
  sampleCount: oomMemoryEvidence.sample_count,
});
const functionalBase = classifyLiveEnduranceFunctionalStatus({
  completionContract: checkpoint?.provider_state?.completion_contract.status,
  providerToolRounds: checkpointAggregate?.tool_rounds || 0,
  requiredToolRounds,
  authorizationRequests,
  expectedChangedFiles: expectedFiles.length,
  changedFiles: changeSet?.changes.length || 0,
});
const functionalReasons = [
  ...functionalBase.reasons,
  ...outputValidationFailures,
  ...(checkpoint && (checkpoint.provider_state?.compaction_count || 0) < 1 ? ["The long context did not trigger compaction."] : []),
  ...(checkpoint && checkpoint.long_task_runtime.cumulative_total_tokens <= 0 ? ["The Provider did not persist token usage."] : []),
  ...(Date.now() - startedAt < minimumDurationMs
    ? [`The live task ran for ${Date.now() - startedAt} ms; ${minimumDurationMs} ms required.`]
    : []),
  ...(minimumDurationMs > 0 && soakTurns >= maxSoakTurns && Date.now() - startedAt < minimumDurationMs
    ? ["The soak turn ceiling was exhausted before the minimum duration elapsed."]
    : []),
  ...(memoryAcceptance.status === "failed" ? memoryAcceptance.reasons : []),
];
const functionalStatus = { status: functionalReasons.length ? "failed" as const : "passed" as const, reasons: functionalReasons };
const overallStatus = classifyLiveEnduranceOverallStatus({
  mode: synthetic ? "synthetic" : "live",
  functionalStatus: functionalStatus.status,
  modelIdentityStatus: modelIdentity.status,
  reportedAcceptanceStatus: evidence.reported_acceptance.status,
});
const report = {
  ok: overallStatus.status === "passed",
  schema_version: 1,
  evidence,
  functional_status: functionalStatus,
  overall_status: overallStatus,
  capacity_status: evidence.capacity_status,
  reported_acceptance: evidence.reported_acceptance,
  model_identity: modelIdentity,
  persisted_provider_evidence: persistedProviderEvidence,
  oom_memory_evidence: oomMemoryEvidence,
  memory_acceptance: memoryAcceptance,
  target_input_tokens: targetInputTokens,
  required_tool_rounds: requiredToolRounds,
  minimum_duration_ms: minimumDurationMs,
  soak_interval_ms: soakIntervalMs,
  max_soak_turns: maxSoakTurns,
  soak_turns: soakTurns,
  duration_acceptance: {
    status: Date.now() - startedAt >= minimumDurationMs ? "passed" : "failed",
    observed_duration_ms: Date.now() - startedAt,
    required_duration_ms: minimumDurationMs,
  },
  provider_connection_id: connectionId,
  requested_model: model,
  isolated_connection_model_lock: { models: [model], default_model: model },
  model_selection: modelSelection,
  session_id: session.session_id,
  checkpoint_id: checkpoint?.checkpoint_id || null,
  checkpoint_status: checkpoint?.status || null,
  completion_contract: checkpoint?.provider_state?.completion_contract.status || null,
  provider_tool_rounds: checkpointAggregate?.tool_rounds || 0,
  verification_followup_turns: verificationFollowupTurns,
  max_verification_followup_turns: maxVerificationFollowupTurns,
  final_checkpoint_tool_rounds: checkpoint?.provider_state?.tool_rounds || 0,
  continuation_rounds: checkpoint?.provider_state?.continuation_rounds || 0,
  compaction_count: checkpoint?.provider_state?.compaction_count || 0,
  turn_attempts: checkpointAggregate?.turn_attempts || 0,
  resume_attempts: checkpointAggregate?.resume_attempts || 0,
  cumulative_input_tokens: checkpointAggregate?.cumulative_input_tokens || 0,
  cumulative_reported_input_tokens: reportedUsageAvailable
    ? checkpointAggregate?.cumulative_reported_input_tokens || 0
    : null,
  cumulative_estimated_input_tokens: checkpointAggregate?.cumulative_estimated_input_tokens || 0,
  input_token_accounting: checkpointAggregate?.input_token_accounting || "unavailable",
  cumulative_output_tokens: checkpointAggregate?.cumulative_output_tokens || 0,
  cumulative_total_tokens: checkpointAggregate?.cumulative_total_tokens || 0,
  authorization_requests: authorizationRequests,
  tool_progress_events: progress.length,
  response_characters: streamedText.length,
  change_set_id: changeSetId,
  changed_files: changeSet?.changes.length || 0,
  mode: synthetic ? "synthetic" : "live",
  workload: {
    name: "neon-circuit-arena",
    acceptance_matrix_items: acceptanceMatrix.split("\n").length,
    required_tool_rounds: requiredToolRounds,
    authorization_boundary_exercised: authorizationRequests === 1,
  },
  duration_ms: Date.now() - startedAt,
};
const manifest = {
  schema_version: 1,
  kind: "my-mate.live-endurance",
  run_id: runId,
  mode: synthetic ? "synthetic" : "live",
  status: overallStatus.status,
  evidence,
  functional_status: functionalStatus,
  overall_status: overallStatus,
  model_identity: modelIdentity,
  target_input_tokens: targetInputTokens,
  report: "report.json",
  samples: "samples.json",
  secrets_included: false,
  generated_at: new Date().toISOString(),
};
writeEnduranceArtifacts(report, manifest);
console.log(JSON.stringify(report, null, 2));

if (functionalStatus.status !== "passed") {
  console.error(`Functional acceptance failed: ${functionalStatus.reasons.join(" ")}`);
  process.exitCode = 2;
} else if (overallStatus.status === "failed") {
  console.error(`Live endurance acceptance failed: ${overallStatus.reasons.join(" ")}`);
  process.exitCode = 2;
} else if (overallStatus.status === "blocked") {
  console.error(`Live endurance acceptance is blocked: ${overallStatus.reasons.join(" ")} ${evidence.reported_acceptance.reason || modelIdentity.reason || ""}`.trim());
  process.exitCode = 3;
}
