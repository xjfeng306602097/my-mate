import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";

// Reuses the real Electron/profile/CDP fixture in desktop-dag-file-contract-e2e.
const receipt = "DELEGATED_FILE_RECEIPT_682";
const emptyReceipt = "EMPTY_CAPABILITY_RECEIPT_415";
const skillIds = ["repository-inspection", "code-review"];
const selected = { tools: ["workspace_read_text"], skills: skillIds, plugins: [{ plugin_id: "skills.core", tools: ["skill_load"] }] };
const empty = { tools: [], skills: [], plugins: [] };

export async function createAgents({ gateway, json, connectionId, model }) {
  await json(`${gateway}/api/agents`, { method: "POST", body: JSON.stringify({ agent_id: "default-agent", name: "Delegating Main", version: {
    role: "orchestrator", autonomy_ceiling: "assisted",
    model_policy: { deployment_id: null, provider_connection_id: connectionId, model, allow_runtime_override: false },
    tool_policy: { allowed_tools: ["agent_capabilities", "delegate_batch"], denied_tools: ["workspace_run_command"], max_tool_rounds: 6 },
    capability_policy: { allow_delegation: true, delegation_tools: ["workspace_read_text", "skill_load"], capability_tags: [], input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] },
    skill_policy: { locked_skills: [], denied_skills: [], dynamic_activation: true },
    memory_policy: { enabled: false, automatic_recall: false, write_mode: "disabled" },
    workspace_policy: { read: true, write: false, allowed_project_ids: [] },
  } }) });
}

export function reply({ tools, user, system, toolResults, child, reducer, call, evidence }) {
  let toolCall = null;
  let content = "Ready for the isolated capability selection check.";
  const results = toolResults.map((item) => String(item.content)).join("\n");
  if (reducer) return { toolCall, content: `CAPABILITY_SELECTION_COMPLETE: ${receipt}; ${emptyReceipt}. Both tasks finished.` };
  if (child) {
    const reader = user.includes("CAPABILITY_READER_NODE");
    const synthesis = user.includes("CAPABILITY_SYNTHESIS_NODE");
    evidence.capability_requests ||= [];
    evidence.capability_requests.push({ reader, synthesis, tools, has_repository_instructions: system.includes("Start from manifests, entrypoints, tests, and ownership documents."), has_review_instructions: system.includes("Prioritize bugs and risks over summaries.") });
    if (reader) {
      assert.ok(system.includes("Start from manifests, entrypoints, tests, and ownership documents."), "First selected Skill instructions must reach the model");
      assert.ok(system.includes("Prioritize bugs and risks over summaries."), "Second selected Skill instructions must reach the model");
      assert.ok(tools.includes("workspace_read_text"));
      assert.ok(tools.includes("skill_load"), "Explicit plugin tool must be callable");
      assert.ok(!tools.includes("skill_search") && !tools.includes("skill_resource_read"), "Selecting one plugin tool must not load all plugin tools");
      if (!results.includes(receipt)) toolCall = call("workspace_read_text", { path: "capability-source.txt" }, "capability-read");
      else if (!toolResults.some((item) => item.tool_call_id === "selected-skill-load")) toolCall = call("skill_load", { skill_id: "code-review" }, "selected-skill-load");
      else content = JSON.stringify({ text: `Read the authorized source successfully: ${receipt}. Both selected Skills were loaded.` });
    } else {
      assert.ok(!system.includes("Prioritize bugs and risks over summaries."));
      assert.ok(!system.includes("Start from manifests, entrypoints, tests, and ownership documents."));
      assert.ok(tools.every((name) => ["tool_result_read", "request_human_input", ...(synthesis ? ["agent_dependency_result_read"] : [])].includes(name)), "Explicit empty selection must expose only scoped system tools");
      if (synthesis) {
        assert.ok(user.includes(receipt) && user.includes(emptyReceipt), "Synthesis must receive both durable child results");
        content = JSON.stringify({ text: `CAPABILITY_SELECTION_COMPLETE: ${receipt}; ${emptyReceipt}.` });
      } else content = JSON.stringify({ text: `The supplied text-only note is ${emptyReceipt}.` });
    }
  } else if (user.includes("CAPABILITY_SELECTION_E2E") || user.includes("CAPABILITY_INVALID_PLUGIN_E2E")) {
    if (!toolResults.some((item) => item.tool_call_id === "capability-batch")) {
      assert.ok(tools.includes("agent_capabilities") && tools.includes("delegate_batch"), "Main Agent must retain its authorized orchestration tools until handoff");
    }
    assert.ok(!tools.includes("workspace_run_command") && !tools.includes("workspace_read_text") && !tools.includes("skill_load"), "Delegation authority must not expand the Main Agent's own tools");
    const invalid = user.includes("CAPABILITY_INVALID_PLUGIN_E2E");
    if (!toolResults.length) toolCall = call("agent_capabilities", { limit: 100 }, "capability-discovery");
    else if (!toolResults.some((item) => item.tool_call_id === "capability-batch")) {
      toolCall = call("delegate_batch", {
        name: "Selected capabilities", objective: "Combine an authorized source note and a supplied text-only note.", idempotency_key: invalid ? "invalid-plugin-selection" : "valid-capability-selection",
        tasks: [
          { name: "Selected reader", objective: "CAPABILITY_READER_NODE: read capability-source.txt, then return its exact receipt as text.", capabilities: invalid ? { ...selected, plugins: [{ plugin_id: "skills.core", tools: ["workspace_read_text"] }] } : selected },
          { name: "Text-only helper", objective: `CAPABILITY_EMPTY_NODE: return the supplied note ${emptyReceipt} as text.`, capabilities: empty },
        ],
        synthesis: { name: "Combined result", objective: "CAPABILITY_SYNTHESIS_NODE: combine the two received receipts in the final response.", capabilities: empty },
      }, "capability-batch");
    } else content = invalid ? "CAPABILITY_INVALID_REJECTED: selected plugin does not own that tool." : "Selected capability DAG is executing.";
  }
  return { toolCall, content };
}

export async function run({ gateway, json, newSession, type, click, wait, evaluate, capture, evidence, workspace }) {
  const pluginInventory = await evaluate('window.myMateDesktop.plugins.manage({ action: "list" })');
  assert.ok(pluginInventory.items.some((plugin) => plugin.plugin_id === "skills.core" && plugin.status === "ready"));
  evidence.steps.push({ name: "private_desktop_bridge_lists_installed_plugins", ok: true });
  await writeFile(path.join(workspace, "capability-source.txt"), `${receipt}\n`, "utf8");
  const agentsBefore = await json(`${gateway}/api/agents`);
  const agentIds = (result) => (result.items || result.agents || []).map((item) => item.agent_id).sort();
  assert.ok(agentIds(agentsBefore).includes("default-agent"));
  const rejectedId = await newSession();
  evidence.invalid_selection_session = rejectedId;
  await type('[aria-label="Message My Mate"]', "Use parallel specialist help on the supplied notes with selected capabilities. CAPABILITY_INVALID_PLUGIN_E2E");
  await click('[data-action="orchestrator-send-message"]');
  await wait(() => evaluate("document.body.innerText.includes('CAPABILITY_INVALID_REJECTED') && !document.querySelector('.orchestrator-message.streaming')"), "invalid plugin selection surfaced", 60_000);
  const rejected = await json(`${gateway}/api/sessions/${rejectedId}`);
  assert.ok(!rejected.agent_dag, "Invalid plugin selection must not leave a DAG");
  assert.equal(evidence.capability_requests?.length || 0, 0, "Batch validation must reject before any child executes");
  const failedCall = evidence.provider_calls.find((entry) => entry.tool_results.some((result) => String(result).includes("plugin") && /error|mismatch|denied|invalid/u.test(String(result))));
  assert.ok(failedCall, "Rejection must be a structured runtime error, not fixture text alone");
  evidence.steps.push({ name: "invalid_plugin_tool_rejected_before_batch_execution", ok: true });
  await capture("01-invalid-plugin-rejected");

  const sessionId = await newSession();
  evidence.capability_selection_session = sessionId;
  await type('[aria-label="Message My Mate"]', "Use parallel specialist help on the supplied notes with selected capabilities and combine the results. CAPABILITY_SELECTION_E2E");
  await click('[data-action="orchestrator-send-message"]');
  const complete = await wait(async () => {
    const detail = await json(`${gateway}/api/sessions/${sessionId}`);
    return detail.agent_dag?.status === "completed" ? detail : null;
  }, "selected tools, Skills, plugin tool and synthesis finish", 90_000);
  const detail = await json(`${gateway}/api/agent-dags/${complete.agent_dag.dag_id}`);
  assert.equal(detail.tasks.length, 3);
  assert.ok(detail.dag.nodes.every((node) => node.status === "completed"));
  const reader = detail.tasks.find((task) => task.title === "Selected reader");
  const textOnly = detail.tasks.find((task) => task.title === "Text-only helper");
  const selection = reader.binding_snapshot.capability_selection;
  assert.ok(selection, "Task must persist its exact capability selection");
  assert.deepEqual(selection.skills.map((skill) => skill.skill_id).sort(), [...skillIds].sort());
  assert.ok(selection.skills.every((skill) => skill.version && skill.package_digest), "Selected packages must be pinned by version and digest");
  assert.deepEqual([...reader.permission_ceiling.allowed_tools].sort(), ["skill_load", "workspace_read_text"]);
  assert.deepEqual(textOnly.permission_ceiling.allowed_tools, []);
  assert.deepEqual(textOnly.binding_snapshot.capability_selection.skills, []);
  assert.ok(evidence.capability_requests.some((entry) => entry.reader && entry.has_repository_instructions && entry.has_review_instructions));
  assert.ok(evidence.capability_requests.some((entry) => entry.synthesis && entry.tools.includes("agent_dependency_result_read")), "The empty-capability synthesis must retain the scoped dependency reader granted by its DAG");
  assert.deepEqual(agentIds(await json(`${gateway}/api/agents`)), agentIds(agentsBefore), "Temporary bindings must not create permanent Agent definitions");
  await wait(() => evaluate("document.body.innerText.includes('CAPABILITY_SELECTION_COMPLETE') && !document.querySelector('.orchestrator-message.streaming')"), "final synthesized response displayed", 45_000);
  await capture("02-selected-capabilities-complete");
  evidence.selection_result = { dag_id: detail.dag.dag_id, tasks: detail.tasks.map((task) => ({ task_id: task.task_id, title: task.title, status: task.status, agent_id: task.binding_snapshot.agent_id, role: task.binding_snapshot.agent_role, selection: task.binding_snapshot.capability_selection, allowed_tools: task.permission_ceiling.allowed_tools })) };
  evidence.steps.push({ name: "temporary_parallel_bindings_load_exact_tools_and_two_skills_without_registry_pollution", ok: true });
}
