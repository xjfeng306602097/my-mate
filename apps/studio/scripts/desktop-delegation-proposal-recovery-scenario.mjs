import assert from "node:assert/strict";

export const models = ["deepseek-v4-pro", "deepseek-flash"];
const cities = ["广州", "深圳", "上海", "北京"];
let providerConnectionId;

export async function createAgents({ gateway, json, connectionId }) {
  providerConnectionId = connectionId;
  for (const agent of [
    { id: "default-agent", role: "orchestrator", model: models[0], tools: ["delegate_batch", "dag_propose", "dag_status"] },
    { id: "city-researcher", role: "worker", model: models[1], tools: [] },
  ]) await json(`${gateway}/api/agents`, { method: "POST", body: JSON.stringify({ agent_id: agent.id, name: agent.id, version: {
    role: agent.role, autonomy_ceiling: "assisted",
    model_policy: { deployment_id: null, provider_connection_id: connectionId, model: agent.model, allow_runtime_override: false },
    tool_policy: { allowed_tools: agent.tools, denied_tools: [], max_tool_rounds: 6 },
    memory_policy: { enabled: false, automatic_recall: false, write_mode: "disabled" },
    workspace_policy: { read: false, write: false, allowed_project_ids: [] },
  } }) });
}

function batch() {
  return {
    name: "四城市90后婚育情况统计调研", objective: "分别调研广州、深圳、上海、北京90后婚育统计，再统筹汇总生成中文报告。", idempotency_key: "four-city-batch",
    tasks: cities.map((city) => ({ name: `调研${city}90后婚育统计`, objective: `分别调研${city}90后婚育情况，提供统计数据、口径和证据局限。`, agent_id: "city-researcher", agent_version: 1, role: "worker" })),
    synthesis: { name: "统筹汇总四城90后婚育统计", objective: "统筹汇总广州、深圳、上海、北京四城90后婚育统计，交叉核对口径并生成中文报告。", agent_id: "default-agent", agent_version: 1, role: "orchestrator" },
  };
}

function proposal() {
  const args = batch();
  const tasks = args.tasks.map((task, index) => ({ ...task, node_id: `city-${index}`, kind: "agent_task", depends_on: [],
    model_requirement: { mode: "exact", provider_connection_id: providerConnectionId, model: models[1], fallback: "forbid" } }));
  return { title: args.name, objective: args.objective, idempotency_key: "four-city-proposal", nodes: [...tasks,
    { ...args.synthesis, name: "统筹汇总并生成报告", node_id: "report", kind: "agent_task", depends_on: tasks.map((task) => task.node_id), join_policy: "all" }],
  };
}

export function reply({ tools, user, system, toolResults, child, reducer, call, evidence }) {
  assert.ok(!child && !reducer, "No research Agent may start before proposal confirmation");
  const results = toolResults.map((message) => String(message.content)).join("\n");
  let toolCall = null;
  let content = "Ready for the isolated proposal recovery check.";
  const variant = /PROPOSAL_(RECOVERY|DIRECT|UNRECOVERED)_E2E/u.exec(user)?.[1];
  if (!variant) return { toolCall, content };
  const policyAware = /This (?:Task|turn) requires one (?:reviewable durable DAG|durable DAG Proposal)/u.test(system) && !system.includes("use delegate_batch directly in this turn");
  evidence.route_policy = { policy_aware: policyAware, variant, tools };
  assert.ok(policyAware, "Prompt must agree with the server's durable routing policy");
  if (!toolResults.length && variant === "UNRECOVERED") toolCall = call("dag_propose", { ...proposal(), nodes: [] }, "invalid-proposal");
  else if (!toolResults.length && variant === "RECOVERY") toolCall = call("delegate_batch", batch(), "rejected-batch");
  else if (variant === "UNRECOVERED") content = "PROPOSAL_UNRECOVERED_E2E: 没有生成提案，调研尚未启动。";
  else if (!results.includes('"proposal_id"')) toolCall = call("dag_propose", proposal(), "recovery-proposal");
  else content = `PROPOSAL_${variant}_READY: 已生成四城并行调研和汇总提案，等待你确认。所有 Agent 尚未启动。`;
  return { toolCall, content };
}

export async function run({ gateway, json, newSession, type, click, wait, evaluate, capture, evidence }) {
  evidence.proposal_results = [];
  for (const variant of ["RECOVERY", "DIRECT", "UNRECOVERED"]) {
    const sessionId = await newSession();
    const marker = `PROPOSAL_${variant}_E2E`;
    await type('[aria-label="Message My Mate"]', `需要你做个调研，你安排多个deepseek flash的Agent，帮我分别调研广州、深圳、上海、北京关于90后的婚育情况统计，最后统筹汇总生成报告。${marker}`);
    await click('[data-action="orchestrator-send-message"]');
    const detail = await wait(async () => {
      const value = await json(`${gateway}/api/sessions/${sessionId}`);
      const contract = value.task_checkpoint?.provider_state?.completion_contract;
      const settled = variant === "UNRECOVERED" ? ["incomplete", "blocked"].includes(contract?.status) : contract?.status === "satisfied";
      return settled && value.messages.some((message) => message.role !== "user" && JSON.stringify(message.content).includes(`PROPOSAL_${variant}_`)) ? value : null;
    }, `${variant} turn settles with the correct completion contract`, 90_000);
    await wait(() => evaluate("!document.querySelector('.orchestrator-message.streaming')"), "desktop stream settled");
    const proposals = ((await json(`${gateway}/api/sessions/${sessionId}/dag-proposals`)).items || []).filter((item) => item.status === "review_ready");
    const contract = detail.task_checkpoint.provider_state.completion_contract;
    const actions = detail.conversation_actions;
    const routes = [];
    assert.ok(!detail.agent_dag, "A new review-ready proposal must not execute before confirmation");
    if (variant === "RECOVERY") assert.ok(evidence.provider_calls.some((entry) => entry.user_excerpt.includes(marker) && entry.tool_results.some((result) => /tool_not_allowed|durable_dag_proposal_required/u.test(String(result)))), "The wrong route must receive a real structured rejection before proposal recovery");
    const body = await evaluate("document.body.innerText");
    if (variant === "UNRECOVERED") {
      assert.equal(proposals.length, 0);
      assert.equal(contract.failed_action_ids.length, 1);
      assert.equal(actions.filter((action) => action.tool_name === "dag_propose" && action.status === "failed").length, 1);
      assert.ok(body.includes("Model response interrupted") || body.includes("Action required"), "An unrecovered rejection must still be visible");
    } else {
      assert.equal(proposals.length, 1, "Routing recovery must not create duplicate proposals");
      assert.deepEqual(contract.failed_action_ids, []);
      assert.ok(!body.includes("Model response interrupted") && !body.includes("unresolved tool action failure"), "Recovered proposal must not show a false interruption");
      const full = (await json(`${gateway}/api/sessions/${sessionId}/dag-proposals/${proposals[0].proposal_id}`)).proposal;
      assert.equal(full.status, "review_ready");
      assert.equal(full.compiled_agent_dag_id, null);
      assert.equal(full.dag_definition.nodes.length, 5);
      const workers = full.dag_definition.nodes.filter((node) => !node.depends_on.length);
      assert.equal(workers.length, 4);
      assert.ok(workers.every((node) => node.model_requirement.model === "deepseek-flash"));
      const workerAssignments = full.assignments.filter((assignment) => workers.some((node) => node.node_id === assignment.node_id));
      assert.equal(workerAssignments.length, 4);
      assert.ok(workerAssignments.every((assignment) => assignment.resolved_route?.model === "deepseek-flash"));
      routes.push(...workerAssignments.map((assignment) => ({ node_id: assignment.node_id, model: assignment.resolved_route.model, provider_connection_id: assignment.resolved_route.provider_connection_id })));
    }
    await capture(`0${evidence.proposal_results.length + 1}-${variant.toLowerCase()}`);
    evidence.proposal_results.push({ variant, session_id: sessionId, checkpoint_status: detail.task_checkpoint.status, completion_contract: contract, routes, proposals: proposals.map((item) => ({ proposal_id: item.proposal_id, status: item.status })), actions: actions.map((action) => ({ action_id: action.action_id, tool_name: action.tool_name, status: action.status, error_code: action.error_code })) });
    evidence.steps.push({ name: `four_city_${variant.toLowerCase()}_contract_and_ui`, ok: true });
  }
}
