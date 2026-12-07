import assert from "node:assert/strict";
import test from "node:test";
import { buildRuntimeWorkerJob } from "../src/runtime-protocol.js";
import type { DispatchEnvelope } from "../src/types.js";
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { activeTraceparent, withSessionLifecycleTrace } from "../src/lifecycle-tracing.js";
import { resetTestRoot, TEST_ROOT } from "./helpers.js";

test("Worker process exports execution spans under the dispatched W3C parent without task content", async () => {
  resetTestRoot();
  const bodies: string[] = [];
  const collector = http.createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += String(chunk); });
    req.on("end", () => { bodies.push(body); res.end("{}"); });
  });
  await new Promise<void>(resolve => collector.listen(0, "127.0.0.1", resolve));
  const address = collector.address();
  assert.ok(address && typeof address !== "string");
  try {
    const jobs: ReturnType<typeof buildRuntimeWorkerJob>[] = [];
    const parents: string[] = [];
    for (const sessionId of ["worker-trace-one", "worker-trace-two"]) {
      await withSessionLifecycleTrace({ workspace_id: "default", session_id: sessionId, metadata: {} }, "my_mate.dispatch_fixture", async () => {
        parents.push(activeTraceparent()!);
        jobs.push(buildRuntimeWorkerJob(buildEnvelope({ agent_runtime: "local", allowed_tools: [], allowed_skills: [],
          intent: "PRIVATE_WORKER_INTENT", input_payload: { node_config: { deterministic_output: "PRIVATE_WORKER_OUTPUT" } } })));
      });
    }
    assert.equal((jobs[0]!.trace_context as { traceparent?: string }).traceparent, parents[0], "dispatch must carry the active W3C parent into the actual Worker process");
    const workspace = path.join(TEST_ROOT, "trace-worker");
    fs.mkdirSync(workspace, { recursive: true });
    const script = `import { runRuntimeWorkerJob } from '../runtime-worker/src/worker-runtime.ts';
      import { shutdownRuntimeWorkerTracing } from '../runtime-worker/src/lifecycle-tracing.ts';
      import fs from 'node:fs'; import path from 'node:path';
      let input=''; for await(const chunk of process.stdin) input+=chunk;
      const jobs=JSON.parse(input); const traces=[];
      for(const job of jobs) traces.push((await runRuntimeWorkerJob(job)).evidence[0].trace);
      await runRuntimeWorkerJob({...jobs[0],job_id:'failure-job'}, {emitEvidence(){throw new Error('PRIVATE_WORKER_EXCEPTION')}}).catch(()=>{});
      const fixture=path.join(process.env.MY_MATE_WORKSPACE,'terminal.mjs');
      fs.writeFileSync(fixture,"process.stdout.write(JSON.stringify({type:'turn_complete',status:process.argv[2]})+String.fromCharCode(10))");
      for(const status of ['failed','cancelled']) {
        process.env.MY_MATE_KIMI_COMMAND='"'+process.execPath+'" "'+fixture+'" '+status;
        const result=await runRuntimeWorkerJob({...jobs[0],job_id:'reported-'+status,harness:{...jobs[0].harness,agent_runtime:'kimi'}});
        if(result.events.at(-1).kind!=='worker.'+status) throw new Error('wrong terminal fixture outcome');
      }
      const invalid={...jobs[0],trace_context:{...jobs[0].trace_context,traceparent:'00-'+ '0'.repeat(32)+'-'+ '0'.repeat(16)+'-01'}};
      traces.push((await runRuntimeWorkerJob(invalid)).evidence[0].trace);
      await shutdownRuntimeWorkerTracing(); process.stdout.write(JSON.stringify(traces));`;
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ["--experimental-sqlite", "--import", "tsx", "--input-type=module", "-e", script], {
        cwd: process.cwd(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, MY_MATE_WORKSPACE: workspace, OTEL_SERVICE_NAME: "", MY_MATE_TRACE_ENABLED: "1", OTEL_SDK_DISABLED: "false",
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${address.port}/v1/traces`, OTEL_EXPORTER_OTLP_ENDPOINT: "", OTEL_EXPORTER_OTLP_HEADERS: "", OTEL_EXPORTER_OTLP_TRACES_HEADERS: "" },
      });
      let stdout = "", stderr = "";
      const timer = setTimeout(() => { child.kill(); reject(new Error("Worker trace process timed out")); }, 30_000);
      child.stdout.on("data", chunk => { stdout += String(chunk); });
      child.stderr.on("data", chunk => { stderr += String(chunk); });
      child.on("error", reject);
      child.on("close", code => { clearTimeout(timer); code === 0 ? resolve(stdout) : reject(new Error(`Worker trace process failed (${code}): ${stderr}`)); });
      child.stdin.end(JSON.stringify(jobs));
    });
    const traces = JSON.parse(output) as Array<{ trace_id: string; span_id: string }>;
    const exported = bodies.map(body => JSON.parse(body)).flatMap(body => body.resourceSpans.flatMap((resource: { scopeSpans: Array<{ spans: Array<Record<string, unknown>> }> }) => resource.scopeSpans.flatMap(scope => scope.spans)));
    assert.equal(exported.length, 5, "two successful jobs, thrown failure and reported failure/cancellation export; invalid context never joins a trace");
    for (let index = 0; index < parents.length; index++) {
      const [, traceId, parentId] = parents[index]!.split("-");
      const span = exported.find((item: Record<string, unknown>) => item.spanId === traces[index]!.span_id);
      assert.ok(span);
      assert.equal(span.traceId, traceId);
      assert.equal(span.parentSpanId, parentId);
      assert.equal(span.name, "my_mate.worker.execute");
      assert.equal(traces[index]!.trace_id, traceId);
    }
    assert.notEqual(traces[0]!.trace_id, traces[1]!.trace_id);
    assert.ok(exported.some((span: Record<string, unknown>) => (span.status as { code?: number })?.code === 2));
    const terminalSpan = (jobId: string) => exported.find((span: Record<string, unknown>) => (span.attributes as Array<{ key: string; value: { stringValue?: string } }>).some(attribute => attribute.key === "my_mate.job_id" && attribute.value.stringValue === jobId));
    assert.equal((terminalSpan("reported-failed")!.status as { code?: number })?.code, 2, "a normally returned failed HarnessResult must export an error span");
    assert.ok((terminalSpan("reported-cancelled")!.attributes as Array<{ key: string; value: { stringValue?: string } }>).some(attribute => attribute.key === "my_mate.outcome" && attribute.value.stringValue === "cancelled"));
    for (const secret of ["PRIVATE_WORKER_INTENT", "PRIVATE_WORKER_OUTPUT", "PRIVATE_WORKER_EXCEPTION"]) assert.equal(bodies.join("").includes(secret), false);
  } finally {
    await new Promise<void>((resolve, reject) => collector.close(error => error ? reject(error) : resolve()));
  }
});

test("DSH Worker dispatch requires its published binding even for an explicitly requested executor", () => {
  const envelope = buildEnvelope({ agent_runtime: "deepseek-harness", allowed_tools: [], allowed_skills: [], input_payload: {} });
  assert.throws(() => buildRuntimeWorkerJob(envelope), { code: "agent_model_route_changed" });
});

function buildEnvelope(overrides: Partial<DispatchEnvelope> = {}): DispatchEnvelope {
  return {
    run_id: "run-runtime-001",
    node_run_id: "node-run-runtime-001",
    template_id: "template-runtime",
    template_version: 1,
    workspace_id: "workspace-runtime",
    requested_by: "tester",
    intent: "Verify runtime protocol",
    node_id: "node_runtime",
    node_name: "Runtime Node",
    node_type: "agent_task",
    agent_id: "runtime-agent",
    runtime_agent_ref: "runtime-ref-001",
    agent_runtime: "codex",
    harness_profile: "coding",
    allowed_skills: ["coding-agent"],
    allowed_tools: ["read", "write"],
    registry_provenance: {
      agent_id_requested: "runtime-agent",
      agent_id_resolved: "runtime-agent",
      agent_status: "active",
      agent_source: "registry",
      runtime_agent_ref_source: "registry",
      skill_bindings: [],
      tool_bindings: [],
    },
    timeout_seconds: 900,
    parallelism_budget: 1,
    retry_policy: {
      max_attempts: 2,
      attempt: 1,
    },
    input_payload: {
      project_slug: "my-mate",
      project_local_repo: "C:/project/my-mate",
      node_config: {
        worker_image: "my-mate-worker:latest",
        container_group: "runtime",
        required_capabilities: ["docker", "workspace"],
        worker_env: {
          FEATURE_FLAG: "enabled",
        },
        resource_limits: {
          cpus: 2,
          memory_mb: 1024,
          pids: 256,
        },
      },
    },
    output_contract: {},
    trace_context: {
      run_id: "run-runtime-001",
      node_run_id: "node-run-runtime-001",
      requested_by: "tester",
    },
    ...overrides,
  };
}

test("runtime worker job maps generic harness fields to docker worker provisioning", () => {
  const job = buildRuntimeWorkerJob(buildEnvelope(), {
    createdAt: "2026-07-09T00:00:00.000Z",
  });

  assert.equal(job.harness.agent_runtime, "codex");
  assert.equal(job.harness.runtime_agent_ref, "runtime-ref-001");
  assert.equal(job.harness.harness_profile, "coding");
  assert.equal(
    job.job_id,
    "run-runtime-001:node-run-runtime-001:attempt-1:dispatch-1",
  );
  assert.equal(job.dispatch_sequence, 1);
  assert.equal(job.provision.target_kind, "docker-worker");
  assert.equal(job.provision.required, true);
  assert.equal(job.provision.image, "my-mate-worker:latest");
  assert.equal(job.provision.container_group, "runtime");
  assert.deepEqual(job.provision.required_capabilities, ["docker", "workspace"]);
  assert.equal(job.provision.env.AGENT_BACKEND, "codex");
  assert.equal(job.provision.env.MY_MATE_RUNTIME_AGENT_REF, "runtime-ref-001");
  assert.equal(job.provision.env.FEATURE_FLAG, "enabled");
  assert.deepEqual(job.provision.resource_limits, {
    cpus: 2,
    memory_mb: 1024,
    pids: 256,
  });
  assert.equal(job.provision.workspace.mode, "shared");
  assert.equal(job.created_at, "2026-07-09T00:00:00.000Z");
});

test("runtime worker job freezes the Agent Workspace path scope", () => {
  const job = buildRuntimeWorkerJob(buildEnvelope({
    agent_binding_snapshot: {
      workspace_policy: {
        read: true,
        write: true,
        allowed_project_ids: [],
        read_globs: ["src/**", "test/**"],
        write_globs: ["test/**"],
        deny_globs: ["src/private/**"],
      },
    } as unknown as DispatchEnvelope["agent_binding_snapshot"],
  }));

  assert.deepEqual(job.provision.workspace.path_scope?.read_globs, ["src/**", "test/**"]);
  assert.deepEqual(job.provision.workspace.path_scope?.write_globs, ["test/**"]);
  assert.ok(job.provision.workspace.path_scope?.deny_globs.includes("src/private/**"));
  assert.ok(job.provision.workspace.path_scope?.deny_globs.includes("**/.env"));
});

test("runtime worker job carries an optional verified workspace context snapshot", () => {
  const workspaceContext = {
    schema_version: 1 as const,
    mode: "snapshot" as const,
    source_session_id: "session-runtime",
    created_at: "2026-07-13T10:00:00.000Z",
    manifest_sha256: "a".repeat(64),
    total_size_bytes: 4,
    files: [{
      attachment_id: "attachment-runtime",
      name: "brief.txt",
      relative_path: "brief.txt",
      mime_type: "text/plain",
      size_bytes: 4,
      content_sha256: "b".repeat(64),
      content: "test",
    }],
  };
  const job = buildRuntimeWorkerJob(buildEnvelope(), { workspaceContext });
  assert.equal(job.provision.workspace.context, workspaceContext);
  assert.equal(job.provision.workspace.context?.files[0]?.relative_path, "brief.txt");
});

for (const agentRuntime of ["codex", "claude-sdk", "glm", "kimi"] as const) {
  test(`runtime worker job targets docker worker for ${agentRuntime}`, () => {
    const job = buildRuntimeWorkerJob(
      buildEnvelope({
        agent_runtime: agentRuntime,
        runtime_agent_ref: `${agentRuntime}-runtime`,
      }),
    );

    assert.equal(job.harness.agent_runtime, agentRuntime);
    assert.equal(job.provision.target_kind, "docker-worker");
    assert.equal(job.provision.required, true);
  });
}

test("runtime worker job infers the Provider harness without changing Agent identity", () => {
  const job = buildRuntimeWorkerJob(
    buildEnvelope({
      agent_runtime: null,
      harness_profile: null,
      runtime_agent_ref: "research-agent",
      provider_connection: {
        connection_id: "glm-primary",
        agent_runtime: "glm",
        provider: "anthropic-compatible",
        protocol: "anthropic-messages",
        base_url: "https://glm.example.test/anthropic",
        model: "glm-5.2",
        credential_source: "environment",
        credential_env: "GLM_API_KEY",
      },
      input_payload: {
        node_config: {},
      },
    }),
  );

  assert.equal(job.harness.agent_runtime, "glm");
  assert.equal(job.harness.runtime_agent_ref, "research-agent");
  assert.equal(job.provision.target_kind, "docker-worker");
  assert.equal(job.provision.required, true);
  assert.equal(job.provision.env.AGENT_BACKEND, "glm");
});

test("runtime policy keeps low-risk deterministic work local", () => {
  const job = buildRuntimeWorkerJob(buildEnvelope({
    agent_runtime: "local",
    runtime_agent_ref: null,
    allowed_tools: ["read"],
    input_payload: { node_config: { worker_target_kind: "local" } },
  }));
  assert.equal(job.provision.target_kind, "local");
  assert.equal(job.provision.execution_policy.risk_level, "low");
  assert.equal(job.provision.execution_policy.requires_change_approval, false);
});

test("runtime policy overrides local placement for mutable project access", () => {
  const job = buildRuntimeWorkerJob(buildEnvelope({
    agent_runtime: "local",
    runtime_agent_ref: null,
    allowed_tools: ["read", "write", "shell"],
    input_payload: {
      project_local_repo: "C:/project/my-mate",
      node_config: { worker_target_kind: "local" },
    },
  }));
  assert.equal(job.provision.target_kind, "docker-worker");
  assert.equal(job.provision.execution_policy.risk_level, "high");
  assert.equal(job.provision.execution_policy.workspace_access, "sandbox-write");
  assert.equal(job.provision.execution_policy.requires_change_approval, true);
  assert.match(job.provision.execution_policy.reasons.join(" "), /overridden/u);
});

test("runtime policy stages declared read-only project paths instead of exposing them locally", () => {
  const job = buildRuntimeWorkerJob(buildEnvelope({
    agent_runtime: "local",
    runtime_agent_ref: null,
    allowed_tools: ["read"],
    input_payload: {
      project_local_repo: "C:/project/my-mate",
      node_config: { worker_target_kind: "local" },
    },
  }));
  assert.equal(job.provision.target_kind, "docker-worker");
  assert.equal(job.provision.execution_policy.risk_level, "elevated");
  assert.equal(job.provision.execution_policy.workspace_access, "sandbox-write");
  assert.equal(job.provision.execution_policy.requires_change_approval, true);
});
