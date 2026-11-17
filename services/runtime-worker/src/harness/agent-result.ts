import fs from "node:fs";
import path from "node:path";
import type {
  ExecutionArtifactRecord,
  HarnessResult,
  NodeHandoff,
  NormalizedExecutionReport,
  RuntimeWorkerJob,
  TerminalOutcome,
} from "../types.js";

function nowIso(): string {
  return new Date().toISOString();
}

function safePathSegment(value: string): string {
  return encodeURIComponent(value).replaceAll("%", "_");
}

export function buildAgentHarnessResult(input: {
  job: RuntimeWorkerJob;
  output: string;
  backend: string;
  terminalOutcome?: TerminalOutcome;
  terminalMessage?: string;
}): HarnessResult {
  const workspace = process.env.MY_MATE_WORKSPACE || "/workspace";
  const artifactDir = path.join(
    workspace,
    "artifacts",
    safePathSegment(input.job.run_id),
    safePathSegment(input.job.node_run_id),
  );
  fs.mkdirSync(artifactDir, { recursive: true });
  const artifactPath = path.join(artifactDir, "agent-output.txt");
  fs.writeFileSync(artifactPath, `${input.output}\n`, "utf-8");
  const artifact: ExecutionArtifactRecord = {
    artifact_id: `artifact_${input.job.node_run_id}_${input.job.dispatch_sequence}`,
    type: "agent_output",
    name: `${input.job.node_name}.agent-output.txt`,
    storage_uri: `workspace://artifacts/${safePathSegment(input.job.run_id)}/${safePathSegment(input.job.node_run_id)}/agent-output.txt`,
    mime_type: "text/plain",
    size_bytes: Buffer.byteLength(`${input.output}\n`, "utf-8"),
  };
  const timestamp = nowIso();
  const terminalOutcome = input.terminalOutcome || "completed";
  // The legacy report status has no `incomplete` state. Preserve that richer
  // outcome while projecting it to failed so Worker event routing remains
  // terminal and conservative.
  const reportStatus = terminalOutcome === "incomplete" ? "failed" : terminalOutcome;
  const rawRef = {
    job_id: input.job.job_id,
    worker_id: process.env.MY_MATE_WORKER_ID || null,
    lease_id: process.env.MY_MATE_WORKER_LEASE_ID || null,
    target_kind: input.job.provision.target_kind,
    dispatch_id: `${input.backend}:${input.job.job_id}`,
    provider_refs: {
      runtime: input.job.harness.agent_runtime,
      harness: input.backend,
      terminal_outcome: terminalOutcome,
      completion_contract: terminalOutcome === "completed" ? "satisfied" : "unsatisfied",
    },
  };
  const reports: NormalizedExecutionReport[] = [
    {
      run_id: input.job.run_id,
      node_run_id: input.job.node_run_id,
      status: "accepted",
      progress: { percent: 0, message: `${input.backend} accepted the job` },
      artifacts: [],
      error: null,
      raw_ref: rawRef,
      created_at: timestamp,
    },
    {
      run_id: input.job.run_id,
      node_run_id: input.job.node_run_id,
      status: "running",
      progress: { percent: 50, message: `Running ${input.backend}` },
      artifacts: [],
      error: null,
      raw_ref: rawRef,
      created_at: timestamp,
    },
    {
      run_id: input.job.run_id,
      node_run_id: input.job.node_run_id,
      status: reportStatus,
      progress: { percent: 100, message: input.output.slice(0, 500) },
      artifacts: [artifact],
      error: terminalOutcome === "completed"
        ? null
        : {
            code: `agent_terminal_${terminalOutcome}`,
            message: input.terminalMessage || `Agent harness terminal outcome: ${terminalOutcome}.`,
          },
      raw_ref: rawRef,
      terminal_outcome: terminalOutcome,
      created_at: timestamp,
    },
  ];
  if (terminalOutcome !== "completed") return { reports };
  const handoff: NodeHandoff = {
    type: "node_handoff",
    handoff_id: `handoff:${input.job.job_id}:success`,
    job_id: input.job.job_id,
    run_id: input.job.run_id,
    node_run_id: input.job.node_run_id,
    node_id: input.job.node_id,
    port: "success",
    content: { output: input.output, summary: input.output.slice(0, 2000), artifacts: [artifact] },
    content_ref: artifact.storage_uri,
    summary: `${input.job.node_name} completed through ${input.backend}.`,
    created_at: timestamp,
  };
  return { reports, handoffs: [handoff] };
}
