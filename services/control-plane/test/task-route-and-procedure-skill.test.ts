import assert from "node:assert/strict";
import test from "node:test";
import { getSkillHost } from "../src/skill-host.js";
import { getSkill } from "../src/registry-store.js";
import { getSession, saveSession } from "../src/session-store.js";
import { taskExecutionRouteLocked } from "../src/task-execution-route.js";
import { beginTaskCheckpoint, transitionTaskCheckpoint } from "../src/task-checkpoint-store.js";
import {
  cleanupTestArtifacts,
  getJson,
  postJson,
  putJson,
  resetTestRoot,
  seedTemplate,
  startTestServer,
} from "./helpers.js";

test("Task execution route persists explicit Direct and published Workflow choices", async () => {
  resetTestRoot();
  seedTemplate();
  const server = await startTestServer();
  let sessionId = "";
  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      title: "Route test",
      execution_route: { mode: "template", template_id: "mobile-test-template", source: "user" },
    });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;
    const detail = await getJson(`${server.baseUrl}/api/sessions/${sessionId}`);
    assert.equal(detail.body.session.metadata.task_execution_route.mode, "template");
    assert.equal(detail.body.session.metadata.mission_route_state.selected_template_id, "mobile-test-template");

    const updated = await putJson(`${server.baseUrl}/api/sessions/${sessionId}/execution-route`, {
      mode: "direct",
      source: "command",
      reason: "Keep this Task in the Main Agent.",
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.execution_route.mode, "direct");
    assert.equal(updated.body.session.metadata.execution_shape_selected, "direct");
    assert.equal(updated.body.session.metadata.mission_route_state.selected_template_id, null);

    // docs/146 U-04: the user can ask for a reviewable Workflow plan directly.
    const workflow = await putJson(`${server.baseUrl}/api/sessions/${sessionId}/execution-route`, {
      mode: "workflow",
      source: "user",
      reason: "Plan this Task as a Workflow.",
    });
    assert.equal(workflow.status, 200, JSON.stringify(workflow.body));
    assert.equal(workflow.body.execution_route.mode, "workflow");
    assert.equal(workflow.body.execution_route.template_id, null);
    assert.equal((getSession(sessionId)?.metadata?.task_execution_route as { mode?: string } | undefined)?.mode, "workflow");
  } finally {
    await server.close();
    cleanupTestArtifacts({ sessionId, templateId: "mobile-test-template" });
  }
});

test("ordinary direct turn completion allows switching the execution route for the next turn", async () => {
  resetTestRoot();
  const server = await startTestServer();
  let sessionId = "";
  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, { title: "Completed direct task" });
    assert.equal(created.status, 201);
    sessionId = created.body.session.session_id;

    // An ordinary direct conversation turn settles as completed with no durable
    // orchestration (no confirmed proposal, run, or active run). Switching the
    // execution route for the next request must not be locked by that status.
    const settled = getSession(sessionId);
    settled!.status = "completed";
    saveSession(settled!);

    const updated = await putJson(`${server.baseUrl}/api/sessions/${sessionId}/execution-route`, {
      mode: "auto",
      source: "user",
      reason: "Switch for the next request.",
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.execution_route.mode, "auto");
  } finally {
    await server.close();
    cleanupTestArtifacts({ sessionId });
  }
});

test("completed Workflow history does not pin the next turn's execution strategy", async () => {
  resetTestRoot();
  const server = await startTestServer();
  let sessionId = "";
  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, { title: "Completed Workflow" });
    sessionId = created.body.session.session_id;
    const session = getSession(sessionId)!;
    session.status = "completed";
    session.confirmed_proposal_id = "historical-proposal";
    session.latest_run_id = "historical-run";
    saveSession(session);
    const updated = await putJson(`${server.baseUrl}/api/sessions/${sessionId}/execution-route`, {
      mode: "direct", source: "user",
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    const persisted = getSession(sessionId)!;
    assert.equal(persisted.confirmed_proposal_id, "historical-proposal");
    assert.equal(persisted.latest_run_id, "historical-run");
    const checkpoint = beginTaskCheckpoint({ session: persisted, sourceUserMessageId: "new-followup" });
    transitionTaskCheckpoint(checkpoint, { status: "resumable", reason: "manual_interrupt" });
    const blocked = await putJson(`${server.baseUrl}/api/sessions/${sessionId}/execution-route`, {
      mode: "workflow", source: "user",
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, "execution_route_locked");
    assert.equal((getSession(sessionId)!.metadata.task_execution_route as { mode: string }).mode, "direct");
    for (const status of ["running", "waiting_human", "failed", "cancelled"] as const) {
      persisted.status = status;
      assert.equal(taskExecutionRouteLocked(persisted), true, status);
    }
    persisted.status = "completed";
    for (const dagStatus of ["running", "waiting_human", "paused", "failed", "cancelled"] as const) {
      assert.equal(taskExecutionRouteLocked(persisted, { dagStatus }), true, dagStatus);
    }
    for (const checkpointStatus of ["in_progress", "resumable", "waiting_human", "failed"] as const) {
      assert.equal(taskExecutionRouteLocked(persisted, { checkpointStatus }), true, checkpointStatus);
    }
    persisted.active_run_ids = ["still-active-run"];
    assert.equal(taskExecutionRouteLocked(persisted), true);
  } finally {
    await server.close();
    cleanupTestArtifacts({ sessionId });
  }
});

test("Procedure Skill authoring creates a versioned executable package and Registry binding", async () => {
  resetTestRoot();
  const server = await startTestServer();
  try {
    const created = await postJson(`${server.baseUrl}/api/skill-host/procedures`, {
      id: "release-notes-procedure",
      name: "Release Notes Procedure",
      description: "Prepare release notes from verified changes.",
      instructions: "# Release Notes\n\nUse only verified Task changes. Group changes by user impact and list validation evidence.",
      activation_policy: "explicit_only",
      activation_keywords: ["release notes"],
      input_schema: { type: "object", properties: { changes: { type: "array" } }, required: ["changes"] },
      output_contract: { required_sections: ["Summary", "Validation"] },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.item.status, "ready");
    assert.equal(created.body.item.version, "1.0.0");
    assert.equal(created.body.item.activation_policy, "explicit_only");
    assert.equal(getSkill("release-notes-procedure")?.metadata.procedure_skill, true);
    const loaded = getSkillHost().getPackage("default", "release-notes-procedure");
    assert.match(loaded?.instructions || "", /verified Task changes/u);

    const upgraded = await postJson(`${server.baseUrl}/api/skill-host/procedures`, {
      id: "release-notes-procedure",
      name: "Release Notes Procedure",
      description: "Prepare release notes from verified changes.",
      instructions: "# Release Notes\n\nUse verified changes, validation evidence, and artifact references.",
    });
    assert.equal(upgraded.status, 201);
    assert.equal(upgraded.body.item.version, "1.0.1");
  } finally {
    await server.close();
    cleanupTestArtifacts({ skillId: "release-notes-procedure" });
  }
});
