import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CdpWebSocket } from "./cdp-websocket.mjs";

const root = path.resolve(import.meta.dirname, "../../..");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const output = path.join(root, "output/tool-discovery-browser-e2e", stamp);
const data = path.join(root, "tmp/tool-discovery-browser-e2e", stamp);
const backendPort = 4684, studioPort = 4685, cdpPort = 4686;
const backend = `http://127.0.0.1:${backendPort}`;
const studio = `http://127.0.0.1:${studioPort}`;
const children = [];
const evidence = { scope: "Real Edge UI and Control Plane with deterministic local Provider; no external model or production data writes", cases: [], runtime_errors: [] };
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
let client;
async function wait(read, label) {
  const deadline = Date.now() + 40_000;
  let lastError;
  while (Date.now() < deadline) {
    try { const value = await read(); if (value) return value; } catch (error) { lastError = error; }
    await delay(75);
  }
  throw new Error(`Timeout ${label}: ${lastError?.message || ""}`);
}
function launch(command, args, options = {}) {
  const child = spawn(command, args, { cwd: root, windowsHide: true, stdio: "pipe", ...options });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { void appendFile(path.join(output, `process-${child.pid}.log`), chunk); });
  child.on("error", error => evidence.runtime_errors.push(error.message));
  children.push(child);
  return child;
}
function connect(url) {
  const socket = new CdpWebSocket(url), pending = new Map();
  let nextId = 0;
  socket.on("message", raw => {
    const message = JSON.parse(String(raw));
    if (message.method === "Runtime.exceptionThrown") evidence.runtime_errors.push(message.params.exceptionDetails);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    message.error ? request.reject(new Error(message.error.message)) : request.resolve(message.result);
  });
  return { ready: new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); }), close: () => socket.close(),
    send(method, params = {}) { return new Promise((resolve, reject) => {
      const id = ++nextId, timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15_000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    }); } };
}
async function evaluate(expression) {
  const result = await client.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
async function click(selector) {
  const point = await wait(() => evaluate(`(() => {
    const element=[...document.querySelectorAll(${JSON.stringify(selector)})].find(item=>item.getBoundingClientRect().width&&!item.disabled);
    if(!element)return null; element.scrollIntoView({block:'center'});
    const bounds=element.getBoundingClientRect(),x=bounds.left+bounds.width/2,y=bounds.top+bounds.height/2;
    return element.contains(document.elementFromPoint(x,y))?{x,y}:null;
  })()`), selector);
  for (const type of ["mousePressed", "mouseReleased"]) await client.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
}
try {
  await mkdir(output, { recursive: true });
  for (const port of [backendPort, studioPort, cdpPort]) await new Promise((resolve, reject) => {
    const server = net.createServer(); server.once("error", reject); server.listen(port, "127.0.0.1", () => server.close(resolve));
  });
  const loader = pathToFileURL(path.join(root, "services/control-plane/node_modules/tsx/dist/loader.mjs")).href;
  launch(process.execPath, ["--experimental-sqlite", "--import", loader, "apps/studio/scripts/tool-discovery-browser-fixture.ts"], {
    env: { ...process.env, MY_MATE_TOOL_DISCOVERY_DATA_DIR: data, MY_MATE_TOOL_DISCOVERY_PORT: String(backendPort) },
  });
  await wait(async () => (await fetch(`${backend}/health`)).ok, "backend");
  launch(process.execPath, ["server.mjs"], { cwd: path.join(root, "apps/studio"), env: { ...process.env, PORT: String(studioPort), MY_MATE_API_GATEWAY_BASE_URL: backend } });
  await wait(async () => (await fetch(studio)).ok, "Studio");
  launch("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", ["--headless=new", "--disable-gpu", "--lang=en-US", "--accept-lang=en-US", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${path.join(data, "edge")}`, "about:blank"]);
  const target = await wait(async () => (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()).find(item => item.type === "page"), "Edge");
  client = connect(target.webSocketDebuggerUrl);
  await client.ready;
  await client.send("Page.enable");
  await client.send("Runtime.enable");
  await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
  const kanban = JSON.parse(await readFile(path.join(root, "services/control-plane/test/fixtures/kanban-stage-parallel.json"), "utf8"));
  for (const scenario of [
    { mode: "planning-repair", prompt: `PLANNING_REPAIR_E2E ${kanban.objective}`, marker: "PLANNING_REPAIR_OK" },
    { mode: "discovery", prompt: "DISCOVERY_ONLY_E2E 请用 tool_search 查找 +agent_list，limit 为 1。只检查工具，不创建工作流，不执行任务。", marker: "TOOL_DISCOVERY_OK" },
    { mode: "proposal", prompt: "TOOL_PROPOSAL_E2E 整个开发流程你需要结合DAG流程来做，为团队看板安排 UX 设计和后端架构设计两个并行节点。先创建可审核计划，等待我确认后才执行。", marker: "TOOL_PROPOSAL_OK" },
    { mode: "clarification", prompt: "1.所有注册用户共用一个看板\n2.接受", marker: "TOOL_PROPOSAL_OK" },
    { mode: "kanban", prompt: kanban.objective, marker: "TOOL_PROPOSAL_OK" },
    { mode: "handoff", execute: true, prompt: "HANDOFF_DAG_E2E 使用DAG安排两个顺序节点：架构节点创建工作区docs/architecture.md和docs/api-contract.md；完成后交给实现节点，读取架构文件并创建frontend/src/api.ts和frontend/.env.example。请创建计划，等我确认再执行。", marker: "TOOL_PROPOSAL_OK" },
    { mode: "recovery", execute: true, prompt: "RECOVERY_DAG_E2E 使用DAG安排两个顺序节点：架构节点创建工作区docs/architecture.md和docs/api-contract.md，先分配1轮工具预算；完成后交给实现节点，读取架构文件并创建frontend/src/api.ts和frontend/.env.example。请创建计划，等我确认再执行。", marker: "TOOL_PROPOSAL_OK" },
  ]) {
    const seeded = scenario.mode === "clarification" ? await (await fetch(`${studio}/api/__e2e/seed-clarification`, { method: "POST" })).json() : null;
    const previousTimeOrigin = await evaluate("performance.timeOrigin");
    await client.send("Page.navigate", { url: `${studio}/?nav=orchestrator${seeded ? `&session=${seeded.session_id}` : ""}` });
    const ready = seeded ? "document.body.innerText.includes('是否所有注册用户共用看板') && !!document.querySelector('[data-action=\"orchestrator-send-message\"]')"
      : "document.querySelector('.task-start-context')?.textContent.includes('discovery-model') && !!document.querySelector('.task-start-button')";
    await wait(() => evaluate(`performance.timeOrigin!==${previousTimeOrigin} && document.readyState==='complete' && (${ready})`), "task composer");
    await evaluate("document.fonts.ready.then(()=>true)");
    await delay(200);
    await click('textarea[data-field="planner.intent"]');
    await client.send("Input.insertText", { text: scenario.prompt });
    const send = seeded ? '[data-action="orchestrator-send-message"]' : ".task-start-button";
    await wait(() => evaluate(`document.querySelector('textarea[data-field="planner.intent"]')?.value===${JSON.stringify(scenario.prompt)} && !document.querySelector(${JSON.stringify(send)})?.disabled`), "typed task and enabled send button");
    await click(send);
    const sessionId = await wait(() => evaluate("new URL(location.href).searchParams.get('session')"), "created session");
    await wait(() => evaluate(`document.querySelector('.task-conversation-scroll')?.innerText.includes(${JSON.stringify(scenario.marker)}) && !document.querySelector('[data-conversation-stream-id]')`), scenario.marker);
    let state = await evaluate(`fetch(${JSON.stringify(`/api/__e2e/state/${sessionId}`)}).then(response=>response.json())`);
    if (scenario.mode === "planning-repair") {
      assert.equal(state.requests.filter(item => item.mode === scenario.mode).length, 3, "Schema correction must not trigger a second Provider turn");
      assert.equal(state.actions[0].error_code, "invalid_arguments");
      assert.equal(state.actions[1].status, "succeeded");
      assert.equal(state.checkpoint.status, "waiting_human");
      assert.equal(state.checkpoint.reason, "waiting_approval");
      assert.equal(state.checkpoint.provider_state.completion_contract.status, "satisfied");
      assert.deepEqual(state.checkpoint.provider_state.completion_contract.failed_action_ids, []);
      assert.equal(state.proposals.filter(proposal => proposal.status === "review_ready").length, 1);
      assert.equal(state.dags.length, 0);
      assert.equal(await evaluate("/Model response interrupted|unresolved tool action failure|Response paused/.test(document.body.innerText)"), false);
      await click('textarea[data-field="planner.intent"]');
      await client.send("Input.insertText", { text: "PLANNING_REPAIR_REVISION 请修订当前提案，明确人工驳回后的定向返工，并修复 Agent 绑定。不执行工作流。" });
      await click('[data-action="orchestrator-send-message"]');
      await wait(() => evaluate("document.querySelector('.task-conversation-scroll')?.innerText.includes('PLANNING_REVISION_OK') && !document.querySelector('[data-conversation-stream-id]')"), "same-turn draft repair completed");
      state = await evaluate(`fetch('/api/__e2e/state/${sessionId}').then(response=>response.json())`);
      const revisionRequests = state.requests.filter(item => item.mode === "planning-repair-revision");
      const usedDiscovery = state.actions.some((action, idx) => idx >= 2 && action.tool_name === "tool_search");
      assert.equal(revisionRequests.length, usedDiscovery ? 4 : 3);
      assert.deepEqual(state.actions.map(action => action.status), usedDiscovery ? ["failed", "succeeded", "succeeded", "succeeded", "succeeded"] : ["failed", "succeeded", "succeeded", "succeeded"]);
      const draftAction = state.actions[usedDiscovery ? 3 : 2];
      const revisedAction = state.actions[usedDiscovery ? 4 : 3];
      assert.equal(draftAction.result.reviewable, false);
      assert.equal(draftAction.result.proposal.status, "draft");
      assert.equal(revisedAction.result.revision_applied, true);
      assert.equal(state.proposals.length, 3);
      assert.equal(state.proposals.filter(proposal => proposal.status === "superseded").length, 2);
      const ready = state.proposals.find(proposal => proposal.status === "review_ready");
      for (const node of ready.dag_definition.nodes) assert.deepEqual(node.model_requirement,
        kanban.definition.nodes.find(original => original.node_id === node.node_id).model_requirement);
      assert.equal(state.checkpoint.status, "waiting_human");
      assert.equal(state.checkpoint.provider_state.completion_contract.status, "satisfied");
      assert.equal(state.dags.length, 0);
      assert.equal(await evaluate("/Model response interrupted|unresolved tool action failure|Response paused/.test(document.body.innerText)"), false);
      await client.send("Page.reload", { ignoreCache: true });
      await wait(() => evaluate("document.querySelector('.task-conversation-scroll')?.innerText.includes('PLANNING_REVISION_OK')"), "persisted planning repair after reload");
      assert.equal(await evaluate("/Model response interrupted|unresolved tool action failure|Response paused/.test(document.body.innerText)"), false);
      const screenshot = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true });
      await writeFile(path.join(output, "planning-repair.png"), Buffer.from(screenshot.data, "base64"));
      await writeFile(path.join(output, "planning-repair-state.json"), JSON.stringify(state, null, 2));
      evidence.cases.push({ mode: scenario.mode, session_id: sessionId, schema_failure_retained: true, same_turn_draft_repair: true,
        reload_verified: true, proposals: state.proposals.length, requests: 7, dags_started: 0 });
      continue;
    }
    assert.equal(state.actions[0].tool_name, scenario.mode === "discovery" ? "tool_search" : "dag_propose");
    if (scenario.mode === "discovery") assert.deepEqual(state.actions[0].result.matches.map(item => item.name), ["agent_list"]);
    assert.ok(state.actions.every(action => action.status === "succeeded"), JSON.stringify(state.actions));
    assert.equal(state.dags.length, 0, "Preview must not execute Agents");
    const requests = state.requests.filter(item => item.mode === scenario.mode);
    assert.equal(requests.length, 2);
    assert.equal(state.proposals.length, scenario.mode === "discovery" ? 0 : 1);
    if (scenario.mode !== "discovery") {
      assert.equal(state.proposals[0].status, "review_ready");
      assert.equal(state.proposals[0].compiled_agent_dag_id, null);
      const definition = state.proposals[0].dag_definition;
      assert.equal(definition.nodes.length, scenario.mode === "kanban" ? 7 : 2);
      if (scenario.mode === "kanban") {
        assert.equal(state.proposals[0].metadata.capability_gap_count, 0);
        assert.notEqual(state.proposals[0].metadata.intent_conformance.status, "failed");
        for (const node of definition.nodes) {
          const recorded = kanban.definition.nodes.find(item => item.node_id === node.node_id);
          assert.deepEqual(node.depends_on, recorded.depends_on);
          assert.deepEqual(node.rework, recorded.rework);
          assert.deepEqual(node.model_requirement, recorded.model_requirement);
        }
        assert.equal(definition.nodes.at(-1).output_contract.required_download_extension, undefined);
        assert.ok(!definition.nodes.at(-1).allowed_tools.includes("text_file_create"));
      }
      assert.equal(state.checkpoint.status, "waiting_human");
      if (scenario.execute) {
        const binding = await evaluate(`fetch('/api/__e2e/bind-workspace/${sessionId}',{method:'POST'}).then(response=>response.json())`);
        assert.equal(binding.ok, true);
        if (!await evaluate("[...document.querySelectorAll('[data-action=\"confirm-dag-proposal\"]')].some(element=>element.getBoundingClientRect().width&&!element.disabled)")) {
          await click('[data-action="review-task-plan"]');
        }
        await click('[data-action="confirm-dag-proposal"]');
        let originalCheckpoint;
        let originalChildSession;
        if (scenario.mode === "recovery") {
          const paused = await wait(async () => {
            const current = await evaluate(`fetch('/api/__e2e/state/${sessionId}').then(response=>response.json())`);
            return current.dags[0]?.status === "waiting_human" && current.gates.filter(gate => gate.status === "pending").length === 1 ? current : null;
          }, "recoverable tool-budget pause");
          assert.equal(paused.child_runs.length, 1, "A blocked dependency must not start its consumer");
          assert.deepEqual(paused.workspace_files, ["docs/architecture.md"]);
          originalChildSession = paused.child_runs[0].session_id;
          originalCheckpoint = paused.child_runs[0].checkpoints[0];
          assert.ok(["resumable", "completed"].includes(originalCheckpoint.status), `Expected recoverable checkpoint status, got ${originalCheckpoint.status}`);
          await writeFile(path.join(output, "recovery-paused-state.json"), JSON.stringify(paused, null, 2));
          await click('[data-action="resolve-task-agent-dag-gate"][data-decision="continue"]');
        }
        state = await wait(async () => {
          const current = await evaluate(`fetch('/api/__e2e/state/${sessionId}').then(response=>response.json())`);
          if (current.dags.some(dag => dag.status === "failed" || dag.status === "waiting_human")) {
            throw new Error(JSON.stringify(current.dags.map(dag => ({ id: dag.dag_id, status: dag.status,
              nodes: dag.nodes.map(node => ({ id: node.node_id, status: node.status, error: node.error })) }))));
          }
          if (current.aggregation.some(item => item.status === "failed")) throw new Error(JSON.stringify(current.aggregation));
          return current.dags.length === 1 && current.dags[0].status === "completed"
            && current.aggregation[0]?.status === "completed" ? current : null;
        }, "real DAG execution and dependent Agent handoff");
        if (scenario.mode !== "recovery") assert.equal(state.child_runs.length, 2);
        assert.equal(new Set(state.child_runs.map(run => run.session_id)).size, 2);
        const latestRuns = [...new Set(state.child_runs.map(run => run.session_id))].map(id => state.child_runs.find(run => run.session_id === id));
        assert.ok(latestRuns.every(run => run.status === "completed" && run.actions.every(action => action.status === "succeeded")));
        if (scenario.mode === "recovery") {
          const producer = latestRuns.find(run => run.session_id === originalChildSession);
          assert.equal(producer.checkpoints.length, 2);
          assert.ok(producer.checkpoints.some(checkpoint => checkpoint.status === "completed"));
          assert.ok(["completed", "superseded"].includes(producer.checkpoints.find(checkpoint => checkpoint.id === originalCheckpoint.id)?.status));
          assert.equal(state.gates.filter(gate => gate.status === "pending").length, 0);
        }
        assert.deepEqual(state.workspace_files, ["docs/architecture.md", "docs/api-contract.md", "frontend/src/api.ts", "frontend/.env.example"]);
        assert.equal(state.aggregation[0].attempt_count, 1);
        assert.equal(state.aggregation[0].delivery.status, "full");
        await wait(() => evaluate("document.querySelector('.task-conversation-scroll')?.innerText.includes('HANDOFF_COMPLETE') && !document.querySelector('[data-conversation-stream-id]')"), "one final user-facing reply");
        await wait(() => evaluate("document.querySelector('.task-workflow-view-count')?.textContent.trim()==='1' && !!document.querySelector('[data-action=\"open-task-workflow-progress\"]')"), "UI synchronization of the executed workflow");
        const prefix = scenario.mode;
        assert.deepEqual(state.requests.filter(request => request.mode.startsWith(`${prefix}-`) && request.mode !== `${prefix}-summary`).map(request => request.mode),
          [...Array(scenario.mode === "recovery" ? 4 : 2).fill(`${prefix}-architecture`), ...Array(3).fill(`${prefix}-implementation`)]);
      } else {
        await wait(() => evaluate("!!document.querySelector('[data-action=\"preview-proposal-workflow\"]')"), "Preview workflow entry");
        await click('[data-action="preview-proposal-workflow"]');
        await wait(() => evaluate("!!document.querySelector('.workflow-preview-panel')"), "workflow graph panel");
        if (scenario.mode === "kanban") {
          const previousProposal = state.proposals[0];
          const before = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true });
          await writeFile(path.join(output, "kanban-before-revision.png"), Buffer.from(before.data, "base64"));
          await click('[data-action="return-from-workflow-preview"]');
          await wait(() => evaluate("!!document.querySelector('textarea[data-field=\"planner.intent\"]')"), "conversation revision composer");
          await click('textarea[data-field="planner.intent"]');
          await client.send("Input.insertText", { text: "流程图的节点看起来不太对，正常应该是人工审核不过之后，返还给前端/后端开发来进行返工，然后再继续走review流程" });
          await click('[data-action="orchestrator-send-message"]');
          await wait(() => evaluate("document.querySelector('.task-conversation-scroll')?.innerText.includes('TOOL_REVISION_OK') && !document.querySelector('[data-conversation-stream-id]')"), "saved proposal revision reply");
          state = await evaluate(`fetch('/api/__e2e/state/${sessionId}').then(response=>response.json())`);
          assert.ok(state.actions.every(action => action.status === "succeeded"), JSON.stringify(state.actions.map(action => ({ tool: action.tool_name, status: action.status, error: action.error_code, message: action.result?.message }))));
          assert.equal(state.proposals.length, 2);
          const replacement = state.proposals.find(proposal => proposal.status === "review_ready");
          assert.equal(state.proposals.find(proposal => proposal.proposal_id === previousProposal.proposal_id)?.status, "superseded");
          assert.equal(replacement.supersedes_proposal_id, previousProposal.proposal_id);
          assert.equal(replacement.compiled_agent_dag_id, null);
          assert.equal(state.dags.length, 0);
          const human = replacement.dag_definition.nodes.find(node => node.node_id === "human_acceptance");
          assert.deepEqual(human.rework.allowed_target_node_ids, ["frontend_implementation", "backend_implementation"]);
          assert.equal(human.rework.return_to_node_id, "review");
          for (const node of replacement.dag_definition.nodes) assert.deepEqual(node.model_requirement,
            previousProposal.dag_definition.nodes.find(before => before.node_id === node.node_id).model_requirement);
          assert.equal(state.actions.at(-1).result.revision_applied, true);
          assert.equal(state.checkpoint.status, "waiting_human");
          await wait(() => evaluate(`!!document.querySelector('[data-action="preview-proposal-workflow"][data-proposal-id="${replacement.proposal_id}"]')`), "conversation preview entry updated to the new revision");
          await click(`[data-action="preview-proposal-workflow"][data-proposal-id="${replacement.proposal_id}"]`);
          await wait(() => evaluate(`new URL(location.href).searchParams.get('proposal')===${JSON.stringify(replacement.proposal_id)} && !!document.querySelector('.workflow-preview-panel')`), "new revision graph selected");
          await wait(() => evaluate("(() => {const text=document.querySelector('[data-proposal-rework-source=\"human_acceptance\"]')?.textContent || '';return text.includes('前端实现')&&text.includes('后端实现')&&text.includes('Review');})()"), "human rejection branch shown in revised workflow");
          evidence.cases.push({ mode: "kanban-revision", session_id: sessionId, previous_proposal_id: previousProposal.proposal_id,
            proposal_id: replacement.proposal_id, status: replacement.status, revision_applied: true, dags_started: 0,
            human_rework: human.rework, requests: state.requests.filter(item => item.mode === "kanban-revision") });
          const revisionScreenshot = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true });
          await writeFile(path.join(output, "kanban-revision.png"), Buffer.from(revisionScreenshot.data, "base64"));
          await click('[data-action="return-from-workflow-preview"]');
          await click('textarea[data-field="planner.intent"]');
          await client.send("Input.insertText", { text: "Change the frontend task to also cover keyboard dragging." });
          await click('[data-action="orchestrator-send-message"]');
          await wait(() => evaluate("document.querySelector('.task-conversation-scroll')?.innerText.includes('TOOL_PLAIN_EDIT_OK') && !document.querySelector('[data-conversation-stream-id]')"), "plain-language follow-up saved");
          state = await evaluate(`fetch('/api/__e2e/state/${sessionId}').then(response=>response.json())`);
          const latest = state.proposals.find(proposal => proposal.status === "review_ready");
          assert.equal(state.proposals.length, 3);
          assert.equal(latest.supersedes_proposal_id, replacement.proposal_id);
          assert.equal(state.proposals.filter(proposal => proposal.status === "superseded").length, 2);
          assert.ok(state.actions.every(action => action.status === "succeeded"));
          assert.equal(state.dags.length, 0);
          assert.equal(state.checkpoint.status, "waiting_human");
          assert.ok(latest.dag_definition.nodes.find(node => node.node_id === "frontend_implementation").objective.includes("补充键盘拖拽"));
          for (const node of latest.dag_definition.nodes) assert.deepEqual(node.model_requirement,
            replacement.dag_definition.nodes.find(before => before.node_id === node.node_id).model_requirement);
          assert.equal(state.requests.filter(item => item.mode === "kanban-plain-edit").length, 3);
          await wait(() => evaluate(`!!document.querySelector('[data-action="preview-proposal-workflow"][data-proposal-id="${latest.proposal_id}"]')`), "latest follow-up graph entry");
          await click(`[data-action="preview-proposal-workflow"][data-proposal-id="${latest.proposal_id}"]`);
          await wait(() => evaluate(`document.querySelector('.workflow-preview-panel')?.dataset.workflowProposalId===${JSON.stringify(latest.proposal_id)}`), "plain-language revision preview");
          evidence.cases.push({ mode: "plain-language-revision", session_id: sessionId, proposal_id: latest.proposal_id,
            supersedes_proposal_id: replacement.proposal_id, dags_started: 0, requests: state.requests.filter(item => item.mode === "kanban-plain-edit") });
        }
      }
    }
    const screenshot = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true });
    await writeFile(path.join(output, `${scenario.mode}.png`), Buffer.from(screenshot.data, "base64"));
    await writeFile(path.join(output, `${scenario.mode}-state.json`), JSON.stringify(state, null, 2));
    evidence.cases.push({ mode: scenario.mode, session_id: sessionId, requests, actions: state.actions.map(item => ({ tool: item.tool_name, status: item.status })), proposals: state.proposals.length, dags_started: state.dags.length, checkpoint_status: state.checkpoint.status,
      ...(scenario.execute ? { child_runs: state.child_runs, workspace_files: state.workspace_files, aggregation: state.aggregation } : {}) });
  }
  assert.deepEqual(evidence.runtime_errors, []);
  evidence.ok = true;
} catch (error) {
  evidence.ok = false; evidence.failure = error.stack || String(error); evidence.cause = String(error.cause || ""); process.exitCode = 1;
  if (client) evidence.body = await evaluate("document.body.innerText").catch(() => "");
  if (client) {
    const state = await evaluate("fetch('/api/__e2e/state/'+new URL(location.href).searchParams.get('session')).then(response=>response.json())").catch(() => null);
    if (state) await writeFile(path.join(output, "failed-state.json"), JSON.stringify(state, null, 2));
  }
} finally {
  client?.close();
  evidence.cleanup = [];
  for (const child of children.reverse()) {
    if (child.exitCode !== null) continue;
    await new Promise(resolve => execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 }, error => { evidence.cleanup.push({ pid: child.pid, ok: !error }); resolve(); }));
  }
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ output, ...evidence }, null, 2));
}
