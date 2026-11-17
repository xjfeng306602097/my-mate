// docs/146 U-23: a DAG whose research steps all stopped at once. The plan
// approval must keep each step's inherited Agent tools, several stopped steps
// share one decision, the float counts them, and stopped Agents' raw output
// stays out of the conversation's way.
import assert from "node:assert/strict";
import test from "node:test";

import { createAppRenderHarness, createStudioState, readAppSource, readSource } from "./helpers/app-render-harness.mjs";
import { agentActivityStopNote, recoveryGateGroups, renderRecoveryGateGroupMarkup } from "../src/task-recovery-view.js";
import { buildTaskProgressFloatModel, renderTaskProgressFloat } from "../src/task-progress-float.js";
import { proposalStepObjective } from "../src/proposal-presentation-model.js";

const escape = (value) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");

function approvalHarness(proposal) {
  const state = createStudioState({ planner: { activeProposal: null, proposalOverrides: {}, dagDraft: null, candidatePlan: null } });
  const { fns } = createAppRenderHarness({
    functions: ["applyDurableProposalToPlanner", "buildDurableProposalAssignments", "updateProposalOverride"],
    exclude: ["flushProposalOverridesFromDom", "render"],
    globals: { flushProposalOverridesFromDom: () => {}, render: () => {}, proposalStepObjective },
    state,
  });
  fns.applyDurableProposalToPlanner(proposal);
  return { fns, state };
}

const researchNode = (id, extra = {}) => ({
  node_id: id,
  name: `${id} research`,
  kind: "agent_task",
  agent_selector: { agent_id: "web-research", role: "specialist" },
  allowed_tools: [],
  allowed_skills: [],
  input_contract: {},
  output_contract: {},
  metadata: { allowed_tools_explicit: false, evidence_mode: "live_verified" },
  ...extra,
});

test("approving a plan keeps a step's inherited Agent tools unless the user edited them", () => {
  // As the Control Plane creates it: the planner left the tools out, so each
  // assignment carries [] with no explicit flag.
  const proposal = {
    proposal_id: "p1",
    status: "review_ready",
    dag_definition: { nodes: [researchNode("guangzhou"), researchNode("shenzhen"), researchNode("beijing", { allowed_tools: ["web_fetch"], metadata: { allowed_tools_explicit: true } })] },
    assignments: [
      { node_id: "guangzhou", agent_id: "web-research", allowed_tools: [], allowed_skills: [], metadata: { node_kind: "agent_task" } },
      { node_id: "shenzhen", agent_id: "web-research", allowed_tools: [], allowed_skills: [], metadata: { node_kind: "agent_task" } },
      { node_id: "beijing", agent_id: "web-research", allowed_tools: ["web_fetch"], allowed_skills: [], metadata: { node_kind: "agent_task" } },
    ],
  };
  const { fns } = approvalHarness(proposal);
  fns.updateProposalOverride("shenzhen", { toolsText: "web_search" });
  const byNode = Object.fromEntries(JSON.parse(JSON.stringify(fns.buildDurableProposalAssignments())).map((item) => [item.node_id, item]));
  assert.deepEqual([byNode.guangzhou.allowed_tools, byNode.guangzhou.metadata.allowed_tools_explicit], [[], false]);
  assert.deepEqual([byNode.shenzhen.allowed_tools, byNode.shenzhen.metadata.allowed_tools_explicit], [["web_search"], true]);
  assert.deepEqual([byNode.beijing.allowed_tools, byNode.beijing.metadata.allowed_tools_explicit], [["web_fetch"], true]);
});

const stoppedStep = (id, title) => ({
  step_id: id,
  title,
  dag_id: "dag-1",
  status: "waiting_human",
  gate_id: `gate-${id}`,
  gate_prompt: "This step still has unfinished work after 6 attempts. Retry it, keep what it has produced so far, or stop here.",
  gate_choices: [
    { decision: "continue", label: "Retry", tone: "primary" },
    { decision: "accept_partial", label: "Use what's done", tone: "secondary" },
    { decision: "stop", label: "Stop", tone: "danger" },
  ],
});

test("several stopped steps share one decision that resolves all of their gates", () => {
  const steps = [stoppedStep("gz", "Guangzhou"), stoppedStep("sz", "Shenzhen"), stoppedStep("sh", "Shanghai"), stoppedStep("bj", "Beijing"), { step_id: "sum", status: "queued" }];
  const groups = recoveryGateGroups(steps);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].map((step) => step.step_id), ["gz", "sz", "sh", "bj"]);
  const html = renderRecoveryGateGroupMarkup(groups[0], "dag-1", escape);
  assert.match(html, /<strong>4 steps need your decision<\/strong><small>Each of these steps still has unfinished work after 6 attempts\./u);
  assert.match(html, /<li>Guangzhou<\/li><li>Shenzhen<\/li><li>Shanghai<\/li><li>Beijing<\/li>/u);
  assert.match(html, /data-gate-id="gate-gz,gate-sz,gate-sh,gate-bj" data-decision="continue">Retry all<\/button>/u);
  assert.match(html, /data-decision="accept_partial">Use what&#39;s done|data-decision="accept_partial">Use what's done/u);
  assert.match(html, /data-decision="stop">Stop all<\/button>/u);
  assert.match(html, /data-task-gate-response="gate-gz,gate-sz,gate-sh,gate-bj"/u);
  assert.match(html, /Add new sources, missing evidence, or corrected input/u);
  // One stopped step keeps its own box.
  assert.deepEqual(recoveryGateGroups([stoppedStep("gz", "Guangzhou")]), []);
  // Steps with different choices are not merged.
  const outage = { ...stoppedStep("sz", "Shenzhen"), gate_choices: [{ decision: "continue", label: "Retry" }, { decision: "stop", label: "Stop" }] };
  assert.deepEqual(recoveryGateGroups([stoppedStep("gz", "Guangzhou"), outage]), []);
});

test("the Task panel renders the shared box and no per-step box for grouped steps; one click resolves each gate", () => {
  const source = readAppSource();
  assert.match(source, /const recoveryGroups = recoveryGateGroups\(visibleSteps\);/u);
  assert.match(source, /const pendingGate = groupedGateIds\.has\(step\.gate_id\) \? "" : renderRecoveryGateMarkup\(/u);
  assert.match(source, /\$\{recoveryGroups\.map\(\(group\) => renderRecoveryGateGroupMarkup\(group, /u);
  assert.match(source, /const gateIds = String\(gateIdList \|\| ""\)\.split\(","\)\.filter\(Boolean\);/u);
  assert.match(source, /for \(const \[index, id\] of gateIds\.entries\(\)\) \{[\s\S]{0,1200}\/gates\/\$\{encodeURIComponent\(id\)\}\/resolve/u);
  const css = readSource("src/styles/task-clarity.css");
  assert.match(css, /\.task-guide-gate-actions\.is-recovery > div > button \{[\s\S]*?flex: 1 1 auto;[\s\S]*?white-space: nowrap;/u);
  assert.match(css, /\.task-guide-gate-actions\.is-recovery \{\s*grid-template-columns: minmax\(0, 1fr\);/u);
});

test("the float names the first stopped step and counts the others", () => {
  const detail = {
    session: { session_id: "t", status: "waiting_human" },
    agent_dag: {
      dag_id: "dag-1",
      status: "waiting_human",
      nodes: ["广州", "深圳", "上海", "北京"].map((city, index) => ({ node_id: `n${index}`, name: `${city} · 调研`, kind: "agent_task", status: "blocked" }))
        .concat([{ node_id: "sum", name: "汇总", kind: "agent_task", status: "queued", depends_on: ["n0", "n1", "n2", "n3"] }]),
    },
  };
  const guidance = { phase: "decision", tone: "warn", statusLabel: "Needs your decision", title: "A step needs your decision", primaryAction: "review-task-gate", primaryLabel: "Review decision" };
  const model = buildTaskProgressFloatModel({ detail, guidance, needsAction: true, expanded: false });
  assert.equal(model.pillText, "广州 · 调研 +3");
  // "+3" sits outside the part that is cut short when the title is long.
  const pill = renderTaskProgressFloat(model, escape);
  assert.match(pill, /title="广州 · 调研 \+3">广州 · 调研<\/span><span class="task-progress-float-more">\+3<\/span>/u);
});

test("a stopped Agent's card reads as its reason and keeps its own output for later", () => {
  const detail = { agent_dag: { dag_id: "dag-1" }, agent_dag_gates: [{ gate_id: "g", dag_id: "dag-1", node_id: "n1", status: "pending", prompt: "This step has to search the web, but it was started without web tools." }] };
  const note = agentActivityStopNote(detail, { node_id: "n1", agent_dag_id: "dag-1", summary: "```json {\"findings\": {}}```" });
  assert.equal(note.summary, "This step has to search the web, but it was started without web tools.");
  assert.equal(note.output, "```json {\"findings\": {}}```");
  assert.equal(agentActivityStopNote(detail, { node_id: "other", summary: "x" }), null);
  const css = readSource("src/styles/task-clarity.css");
  assert.match(css, /\.conversation-activity-output \{[\s\S]*?max-height: 240px;/u);
});

test("the Task ID can be copied from the conversation tools again", () => {
  const source = readAppSource();
  assert.match(source, /data-action="open-conversation-search"[^`]*<\/button>\$\{currentSessionId \? `<button class="icon-button task-session-id-copy" type="button" data-action="copy-session-id" data-session-id="\$\{escapeHtml\(currentSessionId\)\}" title="Copy Task ID: /u);
});
