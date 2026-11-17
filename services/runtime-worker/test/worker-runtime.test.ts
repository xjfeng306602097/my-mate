import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildWorkerEvidenceV2 } from "../src/evidence-normalizer.js";
import { createRuntimeWorkerServer } from "../src/server.js";
import { buildRuntimeWorkerEvents, runRuntimeWorkerJob } from "../src/worker-runtime.js";
import { buildHarnessEnvironment } from "../src/harness/command.js";
import type { HarnessResult, RuntimeWorkerJob, WorkerEvent } from "../src/types.js";

export function buildJob(): RuntimeWorkerJob {
  return {
    job_id: "run-worker-001:node-worker-001:attempt-1:dispatch-1",
    run_id: "run-worker-001",
    node_run_id: "node-worker-001",
    node_id: "node_worker",
    node_name: "Worker Node",
    node_type: "agent_task",
    attempt: 1,
    dispatch_sequence: 1,
    envelope: {
      run_id: "run-worker-001",
      node_run_id: "node-worker-001",
      template_id: "template-worker",
      template_version: 1,
      workspace_id: "workspace-worker",
      requested_by: "tester",
      intent: "Run local worker",
      node_id: "node_worker",
      node_name: "Worker Node",
      node_type: "agent_task",
      agent_profile: "local-agent",
      runtime_agent_ref: null,
      agent_runtime: "local",
      harness_profile: null,
      allowed_skills: [],
      allowed_tools: [],
      registry_provenance: {
        agent_profile_requested: "local-agent",
        agent_profile_resolved: "local-agent",
        agent_profile_status: "active",
        agent_profile_source: "registry",
        runtime_agent_ref_source: "registry",
        skill_bindings: [],
        tool_bindings: [],
      },
      timeout_seconds: 900,
      parallelism_budget: 1,
      retry_policy: {
        max_attempts: 1,
        attempt: 1,
      },
      input_payload: {
        node_config: {},
      },
      output_contract: {},
      trace_context: {
        run_id: "run-worker-001",
        node_run_id: "node-worker-001",
        requested_by: "tester",
      },
    },
    harness: {
      agent_runtime: "local",
      runtime_agent_ref: null,
      harness_profile: null,
      allowed_skills: [],
      allowed_tools: [],
    },
    provision: {
      required: false,
      target_kind: "local",
      execution_policy: {
        risk_level: "low",
        workspace_access: "none",
        requires_change_approval: false,
        requested_target_kind: "local",
        resolved_target_kind: "local",
        reasons: ["Runtime Worker test fixture."],
      },
      image: null,
      container_group: null,
      required_capabilities: [],
      env: {},
      workspace: {
        workspace_id: "workspace-worker",
        mode: "shared",
        project_slug: null,
        project_local_repo: null,
        metadata: {},
      },
    },
    trace_context: {
      run_id: "run-worker-001",
      node_run_id: "node-worker-001",
      requested_by: "tester",
    },
    created_at: "2026-07-10T00:00:00.000Z",
  };
}

test("command harness builds a minimal environment and rejects injected credentials", () => {
  const environment = buildHarnessEnvironment(
    { PATH: "C:/bin", OPENAI_API_KEY: "host-secret", LANG: "en_US.UTF-8" },
    { MY_MATE_WORKSPACE: "C:/workspace", SAFE_FLAG: "1" },
    { MY_MATE_JOB_ID: "job-1" },
  );
  assert.equal(environment.PATH, "C:/bin");
  assert.equal(environment.LANG, "en_US.UTF-8");
  assert.equal(environment.MY_MATE_JOB_ID, "job-1");
  assert.equal(environment.OPENAI_API_KEY, undefined);
  assert.equal(environment.SAFE_FLAG, "1");
  assert.throws(
    () => buildHarnessEnvironment({}, { DEEPSEEK_API_KEY: "secret" }),
    (error: unknown) => (error as { code?: string }).code === "runtime_worker_sensitive_env_rejected",
  );
});

test("command harness preserves configured CA trust without inheriting TLS bypasses or host secrets", () => {
  const trust = { NODE_EXTRA_CA_CERTS: "C:/trust/node.pem", SSL_CERT_FILE: "C:/trust/python.pem", SSL_CERT_DIR: "C:/trust/roots" };
  const environment = buildHarnessEnvironment({ ...trust,
    NODE_TLS_REJECT_UNAUTHORIZED: "0", PYTHONHTTPSVERIFY: "0", NODE_OPTIONS: "--require injected.cjs", MOONSHOT_API_KEY: "host-secret",
  }, {});
  for (const [name, value] of Object.entries(trust)) assert.equal(environment[name], value);
  for (const name of ["NODE_TLS_REJECT_UNAUTHORIZED", "PYTHONHTTPSVERIFY", "NODE_OPTIONS", "MOONSHOT_API_KEY"]) {
    assert.equal(environment[name], undefined);
  }
});

test("runtime worker withholds handoffs when a harness has not completed", () => {
  const job = buildJob();
  const createdAt = "2026-07-10T00:00:00.000Z";
  const result: HarnessResult = {
    reports: ["accepted", "running", "waiting_human"].map((status) => ({
      run_id: job.run_id,
      node_run_id: job.node_run_id,
      status: status as "accepted" | "running" | "waiting_human",
      progress: { percent: 50, message: status },
      artifacts: [],
      error: null,
      raw_ref: { dispatch_id: job.job_id },
      created_at: createdAt,
    })),
    handoffs: [{
      type: "node_handoff",
      handoff_id: `handoff:${job.job_id}:success`,
      job_id: job.job_id,
      run_id: job.run_id,
      node_run_id: job.node_run_id,
      node_id: job.node_id,
      port: "success",
      content: { summary: "must not route before completion" },
      content_ref: null,
      summary: "Premature success handoff",
      created_at: createdAt,
    }],
  };

  assert.deepEqual(
    buildRuntimeWorkerEvents(job, "worker-incomplete", result).map((event) => event.kind),
    ["worker.accepted", "worker.progress", "worker.waiting_human"],
  );
});

test("runtime worker emits an explicit failure handoff before a failed report", () => {
  const job = buildJob();
  const createdAt = "2026-07-10T00:00:00.000Z";
  const result: HarnessResult = {
    reports: ["accepted", "running", "failed"].map((status) => ({
      run_id: job.run_id,
      node_run_id: job.node_run_id,
      status: status as "accepted" | "running" | "failed",
      progress: { percent: 50, message: status },
      artifacts: [],
      error: status === "failed" ? { code: "test_failure", message: "Test failure" } : null,
      raw_ref: { dispatch_id: job.job_id },
      created_at: createdAt,
    })),
    handoffs: [{
      type: "node_handoff",
      handoff_id: `handoff:${job.job_id}:error`,
      job_id: job.job_id,
      run_id: job.run_id,
      node_run_id: job.node_run_id,
      node_id: job.node_id,
      port: "error",
      content: { summary: "failure context" },
      content_ref: null,
      summary: "Failure handoff",
      created_at: createdAt,
    }],
  };

  assert.deepEqual(
    buildRuntimeWorkerEvents(job, "worker-failure", result).map((event) => event.kind),
    ["worker.accepted", "worker.progress", "worker.handoff", "worker.failed"],
  );
});

test("runtime worker preserves custom result ports before a completed report", () => {
  const job = buildJob();
  const createdAt = "2026-07-10T00:00:00.000Z";
  const result: HarnessResult = {
    reports: ["accepted", "completed"].map((status) => ({
      run_id: job.run_id,
      node_run_id: job.node_run_id,
      status: status as "accepted" | "completed",
      progress: { percent: 100, message: status },
      artifacts: [],
      error: null,
      raw_ref: { dispatch_id: job.job_id },
      created_at: createdAt,
    })),
    handoffs: ["result", "needs_review"].map((port) => ({
      type: "node_handoff" as const,
      handoff_id: `handoff:${job.job_id}:${port}`,
      job_id: job.job_id,
      run_id: job.run_id,
      node_run_id: job.node_run_id,
      node_id: job.node_id,
      port,
      content: { summary: `${port} context` },
      content_ref: null,
      summary: `${port} handoff`,
      created_at: createdAt,
    })),
  };

  const events = buildRuntimeWorkerEvents(job, "worker-custom-route", result);
  assert.deepEqual(events.map((event) => event.kind), [
    "worker.accepted",
    "worker.handoff",
    "worker.handoff",
    "worker.completed",
  ]);
  assert.deepEqual(
    events.filter((event) => event.kind === "worker.handoff").map((event) => event.handoff.port),
    ["result", "needs_review"],
  );
});

test("runtime worker local harness emits accepted progress handoff completed events", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-local-harness-"));
  const previousWorkspace = process.env.MY_MATE_WORKSPACE;
  process.env.MY_MATE_WORKSPACE = tempRoot;

  try {
    const job = buildJob();
    job.envelope.input_payload = {
      node_config: {
        deterministic_output: "Checklist for {{intent}} with {{upstream}}",
      },
      upstream_handoffs: [
        {
          content: { summary: "upstream context" },
        },
      ],
    };
    const result = await runRuntimeWorkerJob(job, {
      workerId: "runtime-worker-local",
    });

    assert.equal(result.events.length, 4);
    assert.equal(result.events[0]?.kind, "worker.accepted");
    assert.equal(result.events[1]?.kind, "worker.progress");
    assert.equal(result.events[2]?.kind, "worker.handoff");
    assert.equal(result.events[3]?.kind, "worker.completed");
    const completedEvent = result.events[3] as WorkerEvent;
    assert.ok("report" in completedEvent);
    assert.equal(completedEvent.report.artifacts.length, 1);
    assert.equal(completedEvent.sequence, 4);
    assert.match(completedEvent.idempotency_key, /worker\.completed$/);
    const handoffEvent = result.events[2];
    assert.ok(handoffEvent?.kind === "worker.handoff");
    const handoffContent = handoffEvent.handoff.content as { summary?: string };
    assert.equal(
      handoffContent.summary,
      "Checklist for Run local worker with upstream context",
    );
    const artifactPath = path.join(
      tempRoot,
      "artifacts",
      job.run_id,
      job.node_run_id,
      "summary.txt",
    );
    assert.match(fs.readFileSync(artifactPath, "utf-8"), /Checklist for Run local worker/);
    assert.deepEqual(result.evidence.map((item) => item.sequence), [1, 2, 3, 4, 5]);
    assert.ok(result.evidence.every((item) => item.evidence_schema_version === 2));
    assert.ok(result.evidence.every((item) => item.source?.synthetic === true));
    assert.equal(result.evidence.find((item) => item.kind === "usage")?.usage?.availability, "unavailable");
    assert.equal(result.evidence.some((item) => item.kind === "tool_call"), false);
  } finally {
    if (previousWorkspace === undefined) {
      delete process.env.MY_MATE_WORKSPACE;
    } else {
      process.env.MY_MATE_WORKSPACE = previousWorkspace;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("runtime worker server runs a RuntimeWorkerJob over HTTP", async () => {
  const app = createRuntimeWorkerServer();
  const server = await new Promise<{
    baseUrl: string;
    close: () => Promise<void>;
  }>((resolve) => {
    app.listen(0, "127.0.0.1", () => {
      const address = app.address();
      if (!address || typeof address === "string") {
        throw new Error("Worker test server address missing.");
      }
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise<void>((done, reject) => {
            app.close((error?: Error | undefined) => {
              if (error) {
                reject(error);
                return;
              }
              done();
            });
          }),
      });
    });
  });

  try {
    const healthResponse = await fetch(`${server.baseUrl}/health`);
    const health = (await healthResponse.json()) as {
      status: string;
      build: {
        version: string;
        image_reference: string | null;
        revision: string | null;
      };
    };
    assert.equal(healthResponse.status, 200);
    assert.equal(health.status, "ok");
    assert.equal(health.build.version, "0.1.0");
    assert.equal(health.build.image_reference, null);
    assert.equal(health.build.revision, null);

    const response = await fetch(`${server.baseUrl}/api/runtime-worker/jobs/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify(buildJob()),
    });
    assert.equal(response.status, 202);
    const body = (await response.json()) as {
      worker_id: string;
      events: Array<{ kind: string }>;
      evidence: Array<{ evidence_schema_version: number; kind: string }>;
    };
    assert.equal(body.worker_id, "runtime-worker-local");
    assert.equal(body.events.length, 4);
    assert.equal(body.events[2]?.kind, "worker.handoff");
    assert.equal(body.events[3]?.kind, "worker.completed");
    assert.equal(body.evidence.length, 5);
    assert.ok(body.evidence.every((item) => item.evidence_schema_version === 2));
  } finally {
    await server.close();
  }
});

test("runtime worker native command without terminal evidence fails and preserves output artifact", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-command-harness-"));
  const scriptPath = path.join(tempRoot, "backend.mjs");
  fs.writeFileSync(
    scriptPath,
    [
      "let prompt = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => { prompt += chunk; });",
      "process.stdin.on('end', () => {",
      "  process.stdout.write(`backend received ${prompt.length} chars for ${process.env.MY_MATE_JOB_ID}`);",
      "});",
    ].join("\n"),
    "utf-8",
  );
  const previousWorkspace = process.env.MY_MATE_WORKSPACE;
  const previousCommand = process.env.MY_MATE_CODEX_COMMAND;
  const previousHarness = process.env.MY_MATE_CODEX_HARNESS;
  process.env.MY_MATE_WORKSPACE = tempRoot;
  process.env.MY_MATE_CODEX_COMMAND = `"${process.execPath}" "${scriptPath}"`;
  process.env.MY_MATE_CODEX_HARNESS = "command";

  try {
    const job = buildJob();
    job.harness.agent_runtime = "codex";
    job.harness.runtime_agent_ref = "codex-test";
    job.provision.target_kind = "docker-worker";
    job.provision.required = true;
    const result = await runRuntimeWorkerJob(job, { workerId: "worker-command" });

    assert.deepEqual(
      result.events.map((event) => event.kind),
      ["worker.accepted", "worker.progress", "worker.failed"],
    );
    const failed = result.events[2];
    assert.ok(failed && "report" in failed);
    assert.equal(failed.report.terminal_outcome, "incomplete");
    assert.match(failed.report.progress.message, /backend received \d+ chars/);
    const artifactPath = path.join(
      tempRoot,
      "artifacts",
      job.run_id,
      job.node_run_id,
      "harness-output.txt",
    );
    assert.match(fs.readFileSync(artifactPath, "utf-8"), /backend received/);
    assert.ok(
      fs.existsSync(path.join(tempRoot, ".my-mate", "jobs")),
      "command harness should persist the complete job envelope",
    );
    const textEvidence = result.evidence.find((item) => item.kind === "model_text");
    assert.equal(textEvidence, undefined);
    assert.equal(result.evidence.find((item) => item.kind === "degraded")?.source?.provider, "codex");
    assert.equal(result.evidence.find((item) => item.kind === "usage")?.usage?.availability, "unavailable");
  } finally {
    if (previousWorkspace === undefined) {
      delete process.env.MY_MATE_WORKSPACE;
    } else {
      process.env.MY_MATE_WORKSPACE = previousWorkspace;
    }
    if (previousCommand === undefined) {
      delete process.env.MY_MATE_CODEX_COMMAND;
    } else {
      process.env.MY_MATE_CODEX_COMMAND = previousCommand;
    }
    if (previousHarness === undefined) delete process.env.MY_MATE_CODEX_HARNESS;
    else process.env.MY_MATE_CODEX_HARNESS = previousHarness;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("runtime worker materializes a scoped file view and merges only allowed writes", async () => {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-worker-scope-allowed-"));
  const harnessRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-worker-scope-harness-"));
  const scriptPath = path.join(harnessRoot, "allowed.mjs");
  fs.mkdirSync(path.join(workspaceRoot, "src"), { recursive: true });
  fs.mkdirSync(path.join(workspaceRoot, "test"), { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, "src", "app.ts"), "export const stable = true;\n", "utf-8");
  fs.writeFileSync(path.join(workspaceRoot, "test", "existing.txt"), "existing\n", "utf-8");
  fs.writeFileSync(path.join(workspaceRoot, ".env"), "SECRET=hidden\n", "utf-8");
  fs.writeFileSync(scriptPath, [
    "import fs from 'node:fs';",
    "fs.mkdirSync('test', { recursive: true });",
    "fs.writeFileSync('test/result.txt', 'scoped write\\n');",
    "if (fs.existsSync('.env')) throw new Error('denied file leaked into scoped view');",
    "process.stdout.write('scoped write completed');",
  ].join("\n"), "utf-8");
  const previousWorkspace = process.env.MY_MATE_WORKSPACE;
  const previousCommand = process.env.MY_MATE_CODEX_COMMAND;
  const previousHarness = process.env.MY_MATE_CODEX_HARNESS;
  process.env.MY_MATE_WORKSPACE = workspaceRoot;
  process.env.MY_MATE_CODEX_COMMAND = `"${process.execPath}" "${scriptPath}"`;
  process.env.MY_MATE_CODEX_HARNESS = "command";
  try {
    const job = buildJob();
    job.harness.agent_runtime = "codex";
    job.harness.runtime_agent_ref = "scope-test";
    job.provision.target_kind = "docker-worker";
    job.provision.required = true;
    job.provision.workspace.project_local_repo = workspaceRoot;
    job.provision.workspace.path_scope = {
      read_globs: ["**/*"],
      write_globs: ["test/**"],
      deny_globs: ["**/.env"],
    };
    await runRuntimeWorkerJob(job, { workerId: "worker-scope-allowed" });
    assert.equal(fs.readFileSync(path.join(workspaceRoot, "test", "result.txt"), "utf-8"), "scoped write\n");
    assert.equal(fs.readFileSync(path.join(workspaceRoot, "src", "app.ts"), "utf-8"), "export const stable = true;\n");
    assert.equal(job.provision.workspace.metadata.workspace_scope_enforced, true);
  } finally {
    if (previousWorkspace === undefined) delete process.env.MY_MATE_WORKSPACE;
    else process.env.MY_MATE_WORKSPACE = previousWorkspace;
    if (previousCommand === undefined) delete process.env.MY_MATE_CODEX_COMMAND;
    else process.env.MY_MATE_CODEX_COMMAND = previousCommand;
    if (previousHarness === undefined) delete process.env.MY_MATE_CODEX_HARNESS;
    else process.env.MY_MATE_CODEX_HARNESS = previousHarness;
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
    fs.rmSync(harnessRoot, { recursive: true, force: true });
  }
});

test("runtime worker rejects and rolls back writes outside the frozen scope", async () => {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-worker-scope-denied-"));
  const harnessRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-worker-scope-harness-"));
  const scriptPath = path.join(harnessRoot, "denied.mjs");
  fs.mkdirSync(path.join(workspaceRoot, "src"), { recursive: true });
  fs.mkdirSync(path.join(workspaceRoot, "test"), { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, "src", "app.ts"), "original\n", "utf-8");
  fs.writeFileSync(scriptPath, "import fs from 'node:fs'; fs.writeFileSync('src/app.ts', 'forbidden\\n'); process.stdout.write('attempted');\n", "utf-8");
  const previousWorkspace = process.env.MY_MATE_WORKSPACE;
  const previousCommand = process.env.MY_MATE_CODEX_COMMAND;
  const previousHarness = process.env.MY_MATE_CODEX_HARNESS;
  process.env.MY_MATE_WORKSPACE = workspaceRoot;
  process.env.MY_MATE_CODEX_COMMAND = `"${process.execPath}" "${scriptPath}"`;
  process.env.MY_MATE_CODEX_HARNESS = "command";
  try {
    const job = buildJob();
    job.harness.agent_runtime = "codex";
    job.harness.runtime_agent_ref = "scope-test";
    job.provision.target_kind = "docker-worker";
    job.provision.required = true;
    job.provision.workspace.project_local_repo = workspaceRoot;
    job.provision.workspace.path_scope = {
      read_globs: ["**/*"],
      write_globs: ["test/**"],
      deny_globs: [],
    };
    await assert.rejects(
      runRuntimeWorkerJob(job, { workerId: "worker-scope-denied" }),
      (error: unknown) => (error as { code?: string }).code === "workspace_scope_denied",
    );
    assert.equal(fs.readFileSync(path.join(workspaceRoot, "src", "app.ts"), "utf-8"), "original\n");
  } finally {
    if (previousWorkspace === undefined) delete process.env.MY_MATE_WORKSPACE;
    else process.env.MY_MATE_WORKSPACE = previousWorkspace;
    if (previousCommand === undefined) delete process.env.MY_MATE_CODEX_COMMAND;
    else process.env.MY_MATE_CODEX_COMMAND = previousCommand;
    if (previousHarness === undefined) delete process.env.MY_MATE_CODEX_HARNESS;
    else process.env.MY_MATE_CODEX_HARNESS = previousHarness;
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
    fs.rmSync(harnessRoot, { recursive: true, force: true });
  }
});

test("runtime worker command harness streams recognized provider JSONL as native evidence", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-native-command-"));
  const scriptPath = path.join(tempRoot, "native-backend.mjs");
  fs.writeFileSync(
    scriptPath,
    [
      "process.stdin.resume();",
      "process.stdin.on('end', () => {",
      "  console.log(JSON.stringify({ type: 'turn.started', id: 'turn-native', model: 'codex-native-test' }));",
      "  console.log(JSON.stringify({ type: 'item.agentMessage.delta', params: { item_id: 'message-native', delta: 'native output' } }));",
      "  console.log(JSON.stringify({ type: 'turn.completed', id: 'turn-native-done', params: { usage: { input_tokens: 12, output_tokens: 3 } } }));",
      "});",
    ].join("\n"),
    "utf-8",
  );
  const previousWorkspace = process.env.MY_MATE_WORKSPACE;
  const previousCommand = process.env.MY_MATE_CODEX_COMMAND;
  const previousHarness = process.env.MY_MATE_CODEX_HARNESS;
  process.env.MY_MATE_WORKSPACE = tempRoot;
  process.env.MY_MATE_CODEX_COMMAND = `"${process.execPath}" "${scriptPath}"`;
  process.env.MY_MATE_CODEX_HARNESS = "command";

  try {
    const job = buildJob();
    job.harness.agent_runtime = "codex";
    const result = await runRuntimeWorkerJob(job, { workerId: "worker-native-command" });
    const native = result.evidence.filter((item) => item.source?.synthetic === false);
    assert.deepEqual(native.map((item) => item.kind), ["model_turn", "model_text", "usage", "model_turn"]);
    assert.equal(native.find((item) => item.kind === "model_text")?.summary, "native output");
    assert.equal(native.find((item) => item.kind === "usage")?.usage?.total_tokens, 15);
    assert.equal(native.every((item) => item.source?.model === "codex-native-test"), true);
    assert.equal(
      result.evidence.some((item) => item.kind === "usage" && item.source?.synthetic === true),
      false,
    );
  } finally {
    if (previousWorkspace === undefined) delete process.env.MY_MATE_WORKSPACE;
    else process.env.MY_MATE_WORKSPACE = previousWorkspace;
    if (previousCommand === undefined) delete process.env.MY_MATE_CODEX_COMMAND;
    else process.env.MY_MATE_CODEX_COMMAND = previousCommand;
    if (previousHarness === undefined) delete process.env.MY_MATE_CODEX_HARNESS;
    else process.env.MY_MATE_CODEX_HARNESS = previousHarness;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("worker evidence V2 redacts secrets and externalizes oversized payloads", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-evidence-v2-"));
  const previousWorkspace = process.env.MY_MATE_WORKSPACE;
  process.env.MY_MATE_WORKSPACE = tempRoot;
  try {
    const record = buildWorkerEvidenceV2({
      job: buildJob(),
      workerId: "worker-evidence-v2",
      sequence: 7,
      event: {
        kind: "tool_call",
        summary: "Authorization: Bearer secret-bearer-token",
        source: {
          provider: "codex",
          model: "provider-model",
          native_event_id: "native-tool-7",
          synthetic: false,
        },
        trace: { tool_call_id: "tool-call-7" },
        sensitive_paths: ["arguments.private_value"],
        inline_payload: {
          api_key: "sk-abcdefghijklmnopqrstuvwxyz",
          arguments: {
            private_value: "private",
            content: "x".repeat(40 * 1024),
          },
        },
      },
    });

    assert.equal(record.evidence_schema_version, 2);
    assert.equal(record.sequence, 7);
    assert.equal(record.source?.synthetic, false);
    assert.equal(record.trace?.tool_call_id, "tool-call-7");
    assert.equal(record.redaction_status, "redacted");
    assert.match(record.summary, /\[REDACTED\]/);
    assert.match(record.output_ref || "", /^workspace:\/\//);
    const inline = record.inline_payload as { externalized?: boolean; reference?: string };
    assert.equal(inline.externalized, true);
    const relativePath = String(inline.reference).replace("workspace://", "").split("/");
    const externalized = fs.readFileSync(path.join(tempRoot, ...relativePath), "utf-8");
    assert.doesNotMatch(externalized, /abcdefghijklmnopqrstuvwxyz|private"/);
    assert.match(externalized, /\[REDACTED\]/);
  } finally {
    if (previousWorkspace === undefined) delete process.env.MY_MATE_WORKSPACE;
    else process.env.MY_MATE_WORKSPACE = previousWorkspace;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
