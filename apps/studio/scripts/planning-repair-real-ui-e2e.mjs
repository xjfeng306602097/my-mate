import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { CdpWebSocket } from "./cdp-websocket.mjs";

const origin = process.env.MY_MATE_SMALL_E2E_STUDIO_URL;
const cdp = process.env.MY_MATE_SMALL_E2E_CDP_URL;
assert.ok(origin && cdp && process.env.MY_MATE_SMALL_E2E_ISOLATED_PROFILE, "Use the isolated real-provider launcher");
const output = path.resolve("output/planning-repair-real-ui-e2e", new Date().toISOString().replace(/[:.]/gu, "-"));
await mkdir(output, { recursive: true });
const evidence = { scope: "Actual source Electron Studio UI and real DeepSeek Flash; isolated data; planning only; no workflow approval or execution", cases: [], ok: false };
const target = (await (await fetch(`${cdp}/json/list`)).json()).find(item => item.type === "page" && item.url.startsWith(origin));
assert.ok(target, "The isolated Studio window must be available");
const socket = new CdpWebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
const pending = new Map();
let nextId = 0;
socket.on("message", raw => {
  const response = JSON.parse(String(raw));
  const entry = pending.get(response.id);
  if (!entry) return;
  pending.delete(response.id);
  clearTimeout(entry.timer);
  response.error ? entry.reject(new Error(response.error.message)) : entry.resolve(response.result);
});
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 15_000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
async function wait(read, label, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out: ${label}`);
}
async function click(selector) {
  const point = await wait(() => evaluate(`(() => {const element=[...document.querySelectorAll(${JSON.stringify(selector)})].find(item=>item.checkVisibility({checkVisibilityCSS:true})&&!item.disabled);if(!element)return null;element.scrollIntoView({block:'center'});const bounds=element.getBoundingClientRect(),x=bounds.left+bounds.width/2,y=bounds.top+bounds.height/2;return element.contains(document.elementFromPoint(x,y))?{x,y}:null;})()`), selector, 15_000);
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
}
async function typeAndSend(text, initial = false) {
  await click('textarea[data-field="planner.intent"]');
  await send("Input.insertText", { text });
  await wait(() => evaluate(`document.querySelector('textarea[data-field="planner.intent"]')?.value===${JSON.stringify(text)}`), "typed prompt", 10_000);
  await click(initial ? ".task-start-button" : '[data-action="orchestrator-send-message"]');
}
async function state(sessionId) {
  return evaluate(`(async()=>{
    const [detail,actions,proposals,messages]=await Promise.all([
      fetch('/api/sessions/${sessionId}').then(response=>response.json()),
      fetch('/api/sessions/${sessionId}/conversation-actions').then(response=>response.json()),
      fetch('/api/sessions/${sessionId}/dag-proposals').then(response=>response.json()),
      fetch('/api/sessions/${sessionId}/messages?limit=100').then(response=>response.json())]);
    const saved=await Promise.all((proposals.items||[]).map(item=>fetch('/api/sessions/${sessionId}/dag-proposals/'+item.proposal_id).then(response=>response.json()).then(result=>result.proposal)));
    return {session_id:detail.session.session_id,status:detail.session.status,checkpoint:detail.task_checkpoint,proposals:saved,dags:detail.agent_dags||[],
      messages:messages.items.filter(message=>message.role==='orchestrator'||message.role==='assistant').map(message=>({model:message.content.model,text:message.content.text,contract:message.content.completion_contract})),
      actions:actions.items.map(action=>({id:action.action_id,tool:action.tool_name,status:action.status,error_code:action.error_code,created_at:action.created_at,result:action.tool_name==='dag_propose'?action.result:undefined}))};
  })()`);
}
async function ready(sessionId, previousProposalId) {
  return wait(async () => {
    const current = await state(sessionId);
    if (current.status === "failed" || current.checkpoint?.status === "failed") throw new Error(`Actual Provider turn failed: ${current.messages.at(-1)?.text}`);
    const proposal = current.proposals.find(item => item.status === "review_ready" && item.proposal_id !== previousProposalId);
    return proposal && current.checkpoint?.status === "waiting_human" && current.checkpoint.reason === "waiting_approval" &&
      current.checkpoint.provider_state?.completion_contract.status === "satisfied" ? { ...current, proposal } : null;
  }, "real Provider saved a reviewable plan without interruption");
}
try {
  await send("Page.bringToFront");
  await wait(() => evaluate("!!document.querySelector('.task-start-button')"), "new task", 20_000);
  await click(".task-chat-model-picker > summary");
  await click('[data-action="select-conversation-model"][data-model="deepseek-flash"]');
  await typeAndSend("真实规划回归，不执行任务：请使用 dag_propose 保存一个恰好三个节点的可审批 DAG。frontend 节点用 deepseek-flash（当前 deepseek Connection），role=worker，负责列出三列任务看板的前端实现方案，不需要工具和文件；human_check 人工审批节点依赖 frontend，要求明确的 objective 和批准/拒绝决策；end 节点只在人工批准后完成。当前只是规划，不启动任何节点，不创建文件，不联网。保持简单，等我在 UI 审批。", true);
  const sessionId = await wait(() => evaluate("new URL(location.href).searchParams.get('session')"), "created task", 15_000);
  evidence.session_id = sessionId;
  const initial = await ready(sessionId);
  assert.equal(initial.dags.length, 0);
  assert.equal(initial.proposal.metadata.capability_gap_count, 0);
  assert.equal(initial.proposal.dag_definition.nodes.length, 3);
  evidence.cases.push({ name: "initial planning", proposal_id: initial.proposal.proposal_id, actions: initial.actions, checkpoint: initial.checkpoint.status });
  await typeAndSend("请修订当前提案：只给 frontend 节点追加“支持键盘操作和无障碍焦点管理”的要求，保留原节点 ID、依赖关系、模型与人工审批流程。用当前 Proposal 的 supersedes_proposal_id 和新的 idempotency_key 保存完整新版。不要运行工作流，不要审批。修订后告诉我改动了什么。");
  const revised = await ready(sessionId, initial.proposal.proposal_id);
  assert.equal(revised.proposal.supersedes_proposal_id, initial.proposal.proposal_id);
  assert.equal(revised.proposals.filter(item => item.status === "review_ready").length, 1);
  assert.equal(revised.proposals.find(item => item.proposal_id === initial.proposal.proposal_id).status, "superseded");
  assert.match(revised.proposal.dag_definition.nodes.find(node => node.node_id === "frontend").objective, /键盘|keyboard/iu);
  for (const node of revised.proposal.dag_definition.nodes) {
    const previous = initial.proposal.dag_definition.nodes.find(item => item.node_id === node.node_id);
    assert.ok(previous, "A targeted revision must retain the original nodes");
    assert.equal(node.kind, previous.kind);
    assert.deepEqual(node.depends_on, previous.depends_on);
  }
  for (const assignment of initial.proposal.assignments.filter(item => item.resolved_route)) {
    const replacement = revised.proposal.assignments.find(item => item.node_id === assignment.node_id);
    assert.equal(replacement?.resolved_route?.provider_connection_id, assignment.resolved_route.provider_connection_id);
    assert.equal(replacement?.resolved_route?.model, assignment.resolved_route.model);
    assert.equal(replacement?.model_requirement?.fallback, "forbid");
  }
  assert.equal(revised.dags.length, 0);
  assert.equal(await evaluate("/Model response interrupted|unresolved tool action failure|Response paused/.test(document.body.innerText)"), false);
  await send("Page.reload", { ignoreCache: true });
  await wait(() => evaluate(`document.querySelector('.task-conversation-scroll')?.innerText.includes('键盘') && !document.querySelector('[data-conversation-stream-id]')`), "reloaded revised plan", 20_000);
  assert.equal(await evaluate("/Model response interrupted|unresolved tool action failure|Response paused/.test(document.body.innerText)"), false);
  evidence.cases.push({ name: "revision and reload", proposal_id: revised.proposal.proposal_id, actions: revised.actions, checkpoint: revised.checkpoint.status });
  evidence.final_contract = revised.checkpoint.provider_state.completion_contract;
  evidence.ok = true;
} catch (error) {
  evidence.failure = error.stack || String(error);
  process.exitCode = 1;
  if (evidence.session_id) evidence.failure_state = await state(evidence.session_id).catch(() => null);
} finally {
  const shot = await send("Page.captureScreenshot", { format: "png", fromSurface: true }).catch(() => null);
  if (shot) await writeFile(path.join(output, "planning-repair.png"), Buffer.from(shot.data, "base64"));
  socket.close();
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ output, ok: evidence.ok, session_id: evidence.session_id, failure: evidence.failure, cases: evidence.cases.map(item => item.name) }, null, 2));
}
