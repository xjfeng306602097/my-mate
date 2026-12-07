import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSteeringContextPayload,
  isSteerableDelegation,
  unfinishedSteerableDelegations,
} from "../src/subagent-steering-client.js";
import {
  renderDrawerSteeringPanel,
  renderMainComposerSteeringBar,
} from "../src/subagent-steering-view.js";
import { createSubagentSteeringController } from "../src/subagent-steering-controller.js";

test("buildSteeringContextPayload validates URLs, rejects parent traversal paths, and strips empty fields", () => {
  assert.equal(buildSteeringContextPayload({}), null);
  assert.deepEqual(
    buildSteeringContextPayload({
      focusOverride: "  Focus on 2024 census  ",
      notesText: "Line 1\n\nLine 2\nLine 1",
      urlsText: "https://example.com/a\njavascript:alert(1)\nhttp://stats.gov/b",
      workspacePaths: ["docs/report.md", "../secret.env", "/data/table.csv"],
    }),
    {
      focus_override: "Focus on 2024 census",
      notes: ["Line 1", "Line 2"],
      reference_urls: ["https://example.com/a", "http://stats.gov/b"],
      workspace_paths: ["docs/report.md", "data/table.csv"],
    },
  );
});

test("isSteerableDelegation and unfinishedSteerableDelegations include unfinished nodes and exclude completed or gated nodes", () => {
  const detail = {
    agent_dag: {
      dag_id: "dag-1",
      status: "running",
      nodes: [
        { node_id: "n-running", kind: "agent_task" },
        { node_id: "n-queued", kind: "agent_task" },
        { node_id: "n-done", kind: "agent_task" },
        { node_id: "n-gated", kind: "agent_task" },
        { node_id: "n-join", kind: "join" },
      ],
    },
    agent_dag_gates: [
      { dag_id: "dag-1", node_id: "n-gated", status: "pending" },
    ],
    agent_delegations: [
      { dag_id: "dag-1", node_id: "n-running", task_id: "t-running", node_name: "广州调研", status: "running" },
      { dag_id: "dag-1", node_id: "n-queued", task_id: "t-queued", node_name: "PDF汇总", status: "queued" },
      { dag_id: "dag-1", node_id: "n-done", task_id: "t-done", node_name: "北京调研", status: "completed" },
      { dag_id: "dag-1", node_id: "n-gated", task_id: "t-gated", node_name: "待审核节点", status: "blocked" },
      { dag_id: "dag-1", node_id: "n-join", task_id: "t-join", node_name: "Join", status: "queued" },
    ],
  };

  assert.equal(isSteerableDelegation(detail.agent_delegations[0], detail), true);
  assert.equal(isSteerableDelegation(detail.agent_delegations[1], detail), true);
  assert.equal(isSteerableDelegation(detail.agent_delegations[2], detail), false);
  assert.equal(isSteerableDelegation(detail.agent_delegations[3], detail), false);
  assert.equal(isSteerableDelegation(detail.agent_delegations[4], detail), false);

  const steerable = unfinishedSteerableDelegations(detail);
  assert.deepEqual(steerable.map((item) => item.task_id), ["t-running", "t-queued"]);
});

test("renderDrawerSteeringPanel renders interactive steering for unfinished nodes and read-only history for completed nodes", () => {
  const detail = { agent_dag: { dag_id: "dag-1", status: "running", nodes: [] }, agent_dag_gates: [] };
  const runningItem = {
    dag_id: "dag-1",
    node_id: "n-1",
    task_id: "t-1",
    node_name: "广州调研",
    status: "running",
    steering: {
      can_steer: true,
      can_interrupt: true,
      can_pause: true,
      can_resume: false,
      blocked_reason: null,
      pending_count: 1,
      applied_count: 1,
      pending: [{ idempotency_key: "k1", instruction: "补充 2024 数据", mode: "next_round", received_at: "2026-12-03T00:00:00Z", has_context: true }],
      recent_applied: [{ idempotency_key: "k0", instruction: "改用常住人口口径", mode: "interrupt_now", received_at: "2026-12-03T00:00:00Z", consumed_at: "2026-12-03T00:01:00Z", has_context: false }],
    },
  };
  const runningHtml = renderDrawerSteeringPanel(runningItem, detail, { instruction: "继续细化区级对比" });
  assert.match(runningHtml, /data-subagent-steering-state="active"/u);
  assert.match(runningHtml, /继续细化区级对比/u);
  assert.match(runningHtml, /立即打断并重引导/u);
  assert.match(runningHtml, /暂停此子 Agent/u);
  assert.match(runningHtml, /补充 2024 数据/u);
  assert.match(runningHtml, /排队中 · 下一轮生效/u);
  assert.match(runningHtml, /已生效/u);

  const completedItem = {
    ...runningItem,
    status: "completed",
    steering: { ...runningItem.steering, can_steer: false, can_interrupt: false, can_pause: false, blocked_reason: "terminal", pending_count: 0, pending: [] },
  };
  const completedHtml = renderDrawerSteeringPanel(completedItem, detail, {});
  assert.match(completedHtml, /data-subagent-steering-state="terminal"/u);
  assert.doesNotMatch(completedHtml, /data-action="submit-subagent-steer"/u);
  assert.match(completedHtml, /改用常住人口口径/u);
});

test("renderMainComposerSteeringBar and controller support targeting and steering unfinished subagents from Main Task page", async () => {
  const calls = [];
  const state = {
    planner: { intent: "请改查官方统计局 2024 公报", error: null },
    notice: "",
  };
  const detail = {
    agent_dag: { dag_id: "dag-1", status: "running", nodes: [{ node_id: "n-1", kind: "agent_task" }] },
    agent_dag_gates: [],
    agent_delegations: [
      {
        dag_id: "dag-1",
        node_id: "n-1",
        task_id: "t-1",
        node_name: "深圳人口调研",
        status: "running",
        steering: { can_steer: true, can_interrupt: true, can_pause: true, can_resume: false, blocked_reason: null, pending_count: 0, applied_count: 0, pending: [], recent_applied: [] },
      },
    ],
  };
  let refreshed = 0;
  let mentionsCleared = 0;
  const loading = new Set();
  const controller = createSubagentSteeringController({
    request: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, accepted: true, interrupted: true };
    },
    getState: () => state,
    getWorkspaceDetail: () => detail,
    refreshWorkspace: async () => { refreshed += 1; },
    render: () => {},
    renderTaskWorkspaceSurface: () => {},
    isActionLoading: (kind, id) => loading.has(`${kind}:${id}`),
    setActionLoading: (kind, id, active) => { if (active) loading.add(`${kind}:${id}`); else loading.delete(`${kind}:${id}`); },
    workspaceMentionFiles: () => ["docs/shenzhen.md"],
    clearWorkspaceMentions: () => { mentionsCleared += 1; },
    saveTaskComposerContinuity: () => {},
    documentRef: null,
  });

  controller.selectMainTarget({ dagId: "dag-1", taskId: "t-1" });
  controller.setMainMode("interrupt_now");
  controller.toggleMainContext();
  controller.captureInput({ dataset: { mainSteerField: "focusOverride" }, value: "聚焦南山区与福田区" });
  controller.captureInput({ dataset: { mainSteerField: "notesText" }, value: "以常住人口为准" });
  controller.captureInput({ dataset: { mainSteerField: "urlsText" }, value: "https://tjj.sz.gov.cn/2024" });

  const barHtml = renderMainComposerSteeringBar(detail, controller.getMainState());
  assert.match(barHtml, /is-targeting-subagent/u);
  assert.match(barHtml, /深圳人口调研/u);
  assert.match(barHtml, /立即打断并重引导/u);
  assert.match(barHtml, /聚焦南山区与福田区/u);

  const handled = await controller.submitFromMainComposer(state.planner.intent);
  assert.equal(handled, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/agent-dags/dag-1/tasks/t-1/steer");
  assert.deepEqual(calls[0].body, {
    instruction: "请改查官方统计局 2024 公报",
    mode: "interrupt_now",
    context: {
      focus_override: "聚焦南山区与福田区",
      notes: ["以常住人口为准"],
      reference_urls: ["https://tjj.sz.gov.cn/2024"],
      workspace_paths: ["docs/shenzhen.md"],
    },
  });
  assert.equal(state.planner.intent, "");
  assert.equal(mentionsCleared, 1);
  assert.equal(refreshed, 1);
  assert.match(state.notice, /已打断「深圳人口调研」/u);
});
