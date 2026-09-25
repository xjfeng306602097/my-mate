import assert from "node:assert/strict";
import test from "node:test";
import {
  projectRuntimeWorkerEvidenceToConversation,
  projectRuntimeWorkerJobEvidenceToConversation,
} from "../src/runtime-worker-conversation-projector.js";
import type { RuntimeWorkerJob, WorkerEvidence } from "../src/runtime-protocol.js";
import { createSession } from "../src/session-store.js";
import { listConversationEvents } from "../src/conversation-event-store.js";
import { resetTestRoot } from "./helpers.js";

function evidence(overrides: Partial<WorkerEvidence> = {}): WorkerEvidence {
  return {
    evidence_schema_version: 2,
    evidence_id: "evidence-1",
    run_id: "run-1",
    node_run_id: "node-1",
    job_id: "job-1",
    worker_id: "worker-1",
    kind: "model_text",
    summary: "hello",
    source: {
      provider: "fixture",
      model: "fixture-model",
      native_event_id: null,
      synthetic: false,
    },
    trace: {
      trace_id: "trace-1",
      span_id: "span-1",
      parent_span_id: null,
      tool_call_id: null,
    },
    storage_uri: null,
    inline_payload: { text: "hello" },
    redaction_status: "not_required",
    created_at: "2026-09-05T00:00:00.000Z",
    ...overrides,
  };
}

test("manager projection resolves only the Session assigned to the durable job", () => {
  resetTestRoot();
  const session = createSession({ workspace_id: "worker-evidence-workspace", title: "Assigned Session" });
  const job = {
    job_id: "job-1", run_id: "run-1", node_run_id: "node-1", node_type: "conversation_turn",
    envelope: { workspace_id: session.workspace_id, input_payload: { conversation_session_id: session.session_id } },
  } as unknown as RuntimeWorkerJob;
  const projected = projectRuntimeWorkerJobEvidenceToConversation(job, evidence());
  assert.equal(projected?.event.session_id, session.session_id);
  assert.equal(projectRuntimeWorkerJobEvidenceToConversation(job, evidence())?.event.event_id, projected?.event.event_id);
  assert.throws(() => projectRuntimeWorkerJobEvidenceToConversation(job, evidence({ job_id: "unrelated-job" })), /assigned Session/);
  assert.throws(() => projectRuntimeWorkerJobEvidenceToConversation({ ...job, envelope: { ...job.envelope, workspace_id: "different-workspace" } }, evidence()), /assigned Session/);
  assert.equal(listConversationEvents({ workspaceId: session.workspace_id!, sessionId: session.session_id }).length, 1);
});

test("projects model text as a durable conversation delta", () => {
  resetTestRoot();
  const result = projectRuntimeWorkerEvidenceToConversation({
    workspaceId: "default",
    sessionId: "projector-text",
    evidence: evidence(),
  });

  assert.equal(result.channel, "text");
  assert.equal(result.event.type, "conversation.delta");
  assert.equal(result.event.payload.delta, "hello");
  assert.deepEqual(result.event.payload.source, {
    kind: "runtime_worker",
    worker_id: "worker-1",
    job_id: "job-1",
    run_id: "run-1",
    node_run_id: "node-1",
    evidence_id: "evidence-1",
    native_event_id: null,
  });
  assert.deepEqual(result.event.payload.delivery, {
    transport: "worker_evidence",
    projection: "conversation_event",
    durability: "committed",
  });
  assert.equal(listConversationEvents({ workspaceId: "default", sessionId: "projector-text" }).length, 1);
});

test("projects thinking and tool evidence into their dedicated channels", () => {
  resetTestRoot();
  const sessionId = "projector-channels";
  const reasoning = projectRuntimeWorkerEvidenceToConversation({
    workspaceId: "default",
    sessionId,
    evidence: evidence({ evidence_id: "thinking-1", kind: "thinking", summary: "considering", inline_payload: { text: "considering" } }),
  });
  const tool = projectRuntimeWorkerEvidenceToConversation({
    workspaceId: "default",
    sessionId,
    evidence: evidence({ evidence_id: "tool-1", kind: "tool_result", summary: "read complete", inline_payload: { id: "call-1", output: "ok" } }),
  });

  assert.equal(reasoning.channel, "reasoning");
  assert.equal(reasoning.event.type, "conversation.reasoning");
  assert.equal(reasoning.event.payload.progress, "considering");
  assert.equal("delta" in reasoning.event.payload, false);
  assert.deepEqual((reasoning.event.payload.worker_evidence as Record<string, unknown>).inline_payload, { progress: "considering" });
  assert.equal(tool.channel, "evidence");
  assert.equal(tool.event.type, "conversation.evidence");
  assert.equal(listConversationEvents({ workspaceId: "default", sessionId }).length, 2);
});

test("deduplicates a replayed native event but keeps native event kinds distinct", () => {
  resetTestRoot();
  const sessionId = "projector-idempotency";
  const first = projectRuntimeWorkerEvidenceToConversation({
    workspaceId: "default",
    sessionId,
    evidence: evidence({ evidence_id: "evidence-a", source: { provider: "fixture", model: "fixture-model", native_event_id: "native-1", synthetic: false } }),
  });
  const duplicate = projectRuntimeWorkerEvidenceToConversation({
    workspaceId: "default",
    sessionId,
    evidence: evidence({ evidence_id: "evidence-b", summary: "replayed", source: { provider: "fixture", model: "fixture-model", native_event_id: "native-1", synthetic: false } }),
  });
  const differentKind = projectRuntimeWorkerEvidenceToConversation({
    workspaceId: "default",
    sessionId,
    evidence: evidence({ evidence_id: "evidence-c", kind: "thinking", source: { provider: "fixture", model: "fixture-model", native_event_id: "native-1", synthetic: false } }),
  });

  assert.equal(duplicate.event.event_id, first.event.event_id);
  assert.equal(differentKind.event.event_id === first.event.event_id, false);
  assert.deepEqual(listConversationEvents({ workspaceId: "default", sessionId }).map((event) => event.sequence), [1, 2]);
});

test("redacts credentials from projected evidence payloads", () => {
  resetTestRoot();
  const result = projectRuntimeWorkerEvidenceToConversation({
    workspaceId: "default",
    sessionId: "projector-redaction",
    evidence: evidence({
      summary: "Authorization: Bearer super-secret-token",
      inline_payload: {
        api_key: "sk-12345678901234567890",
        nested: { password: "hunter2", text: "safe" },
      },
    }),
  });
  const serialized = JSON.stringify(result.event.payload);

  assert.equal(serialized.includes("super-secret-token"), false);
  assert.equal(serialized.includes("sk-12345678901234567890"), false);
  assert.equal(serialized.includes("hunter2"), false);
  assert.equal(result.event.payload.worker_evidence && typeof result.event.payload.worker_evidence === "object", true);
  const workerEvidence = result.event.payload.worker_evidence as Record<string, unknown>;
  assert.equal(workerEvidence.redaction_status, "redacted");
  assert.deepEqual((workerEvidence.inline_payload as Record<string, unknown>).nested, { password: "[REDACTED]", text: "safe" });
});

test("does not persist raw runtime thinking in the public conversation event", () => {
  resetTestRoot();
  const raw = "Inspecting the workspace. authorization: Bearer hidden-token https://private.example/internal";
  const result = projectRuntimeWorkerEvidenceToConversation({
    workspaceId: "default",
    sessionId: "projector-thinking-safe",
    evidence: evidence({ kind: "thinking", summary: raw, inline_payload: { text: raw } }),
  });
  const serialized = JSON.stringify(result.event.payload);
  assert.equal(serialized.includes("hidden-token"), false);
  assert.equal(serialized.includes("private.example"), false);
  assert.equal(serialized.includes(raw), false);
  assert.match(String(result.event.payload.progress), /Inspecting the workspace/);
});
