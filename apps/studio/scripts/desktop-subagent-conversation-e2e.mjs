import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const origin = "http://127.0.0.1:6374/";
const parent = "sess_20261007T125858727Z_000_nx5pvj";
const children = [
  "sess_20261007T132036081Z_000_gqfh0n", "sess_20261007T132036910Z_000_togujr",
  "sess_20261007T132037710Z_000_doaqf7", "sess_20261007T132153818Z_000_swyo4c",
  "sess_20261007T132314663Z_000_w9tmhw",
];
const targets = await (await fetch("http://127.0.0.1:9223/json/list")).json();
const target = targets.find(item => item.type === "page" && item.url.startsWith(origin));
assert.ok(target, "The existing Electron Studio window is required");
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});
let nextId = 0;
const pending = new Map();
socket.addEventListener("message", event => {
  const response = JSON.parse(event.data);
  const entry = pending.get(response.id);
  if (!entry) return;
  pending.delete(response.id);
  clearTimeout(entry.timer);
  response.error ? entry.reject(new Error(response.error.message)) : entry.resolve(response.result);
});
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 90_000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const response = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.text);
  return response.result?.value;
}
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function waitFor(expression, description) {
  const deadline = Date.now() + 60_000;
  while (!await evaluate(expression)) {
    assert.ok(Date.now() < deadline, `Timeout: ${description}`);
    await delay(250);
  }
}
async function navigate(sessionId, selector) {
  const previous = await evaluate("performance.timeOrigin");
  await send("Page.navigate", { url: `${origin}?nav=orchestrator&session=${sessionId}` });
  await waitFor(`performance.timeOrigin !== ${previous} && document.readyState === 'complete' && !!document.querySelector(${JSON.stringify(selector)})`, sessionId);
}
async function click(selector) {
  const bounds = await evaluate(`(() => {const element=[...document.querySelectorAll(${JSON.stringify(selector)})].find(item=>{
    const rect=item.getBoundingClientRect();const style=getComputedStyle(item);return rect.width&&rect.height&&style.visibility!=='hidden'&&!item.disabled;
  }); if(!element)return null;element.scrollIntoView({block:'center'});const rect=element.getBoundingClientRect();return {x:rect.left+rect.width/2,y:rect.top+rect.height/2};})()`);
  assert.ok(bounds, `Missing control: ${selector}`);
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...bounds, button: "left", clickCount: 1 });
}
async function records() {
  return evaluate(`Promise.all(${JSON.stringify(children)}.map(async id=>{
    const detail=await(await fetch('/api/sessions/'+id)).json();
    const messages=await(await fetch('/api/sessions/'+id+'/messages?limit=500')).json();
    const checkpoint=detail.task_checkpoint;
    return {id,status:detail.session?.status,objective:detail.session?.current_goal,
      checkpoint:checkpoint?{status:checkpoint.status,reason:checkpoint.reason,next_action:checkpoint.next_action,
        contract:checkpoint.provider_state?.completion_contract?.status}:null,
      replies:messages.items.filter(item=>item.role==='orchestrator'&&item.kind==='text').map(item=>({id:item.message_id,text:item.content.text}))};
  }))`);
}
if (process.argv.includes("--inspect")) {
  const action = process.argv.find(value=>value.startsWith("--click="))?.slice(8);
  if (action) await click(`[data-action="${action}"]`);
  console.log(JSON.stringify(await evaluate(`({url:location.href,text:(document.querySelector('.orchestrator-chat-feed')?.innerText||document.body.innerText).slice(-4500),
    controls:[...document.querySelectorAll('[data-action]')].filter(item=>item.getBoundingClientRect().width>0&&!['select-session','open-task-context-menu'].includes(item.dataset.action)).map(item=>({action:item.dataset.action,text:item.innerText,node:item.dataset.nodeId,model:item.dataset.model,
      rect:{x:item.getBoundingClientRect().x,y:item.getBoundingClientRect().y,width:item.getBoundingClientRect().width,height:item.getBoundingClientRect().height}}))})`), null, 2));
  socket.close();
  process.exit(0);
}
const output = path.resolve("output/desktop-subagent-conversation", new Date().toISOString().replaceAll(":", "-"));
await mkdir(output, { recursive: true });
const evidence = { scope: "Real existing Electron UI, original five child Sessions; no report rerun", parent, output };
try {
  assert.equal(await evaluate("!!document.querySelector('[data-conversation-stream-id]')"), false, "Do not interrupt an active turn");
  assert.equal(await evaluate("[...document.querySelectorAll('textarea')].some(item=>item.value.trim())"), false, "Do not discard a user draft");
  evidence.before = await records();
  if (process.argv.includes("--restart")) {
    const active = await evaluate("fetch('/api/sessions?projection=compact').then(r=>r.json()).then(data=>data.items.filter(item=>item.status==='running').map(item=>item.session_id))");
    assert.deepEqual(active, [], "Do not restart services while user work is running");
    await evaluate("window.myMateDesktop.restartServices()");
  }
  evidence.after = await records();
  evidence.screens = [];
  for (const child of evidence.after) {
    assert.equal(child.status, "completed");
    assert.equal(child.checkpoint?.status, "completed");
    assert.equal(child.checkpoint?.contract, "satisfied");
    assert.equal(child.checkpoint?.next_action, null);
    const original = evidence.before.find(item => item.id === child.id);
    assert.deepEqual(child.replies, original.replies, "Recovery must not rerun or replace the original reply");
    await navigate(child.id, ".subagent-task-feed .agent-conversation-entry.agent");
    const presentation = await evaluate(`(() => {const feed=document.querySelector('.subagent-task-feed');return {
      text:feed.innerText, assignment:feed.querySelector('.assignment')?.innerText,
      replies:feed.querySelectorAll('.agent-conversation-entry.agent').length,
      structured:feed.querySelectorAll('.agent-readable-fields').length,
      duplicated_result:!!feed.querySelector('.agent-readable-result'),
      paused:document.body.innerText.includes('Response paused'),live:!!document.querySelector('[data-conversation-stream-id]')};})()`);
    assert.ok(presentation.assignment.includes(child.objective));
    assert.equal(presentation.replies, child.replies.length);
    assert.ok(presentation.structured > 0);
    assert.equal(presentation.duplicated_result, false);
    assert.equal(presentation.paused, false);
    assert.equal(presentation.live, false);
    assert.ok(!presentation.text.includes('Return a JSON object matching') && !presentation.text.includes('Node-local execution contract'));
    await evaluate("document.querySelector('.subagent-task-feed .agent-conversation-entry.agent')?.scrollIntoView({block:'start'})");
    const screenshot = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(path.join(output, `${child.id}.png`), Buffer.from(screenshot.data, "base64"));
    evidence.screens.push({ id: child.id, ...presentation });
  }
  await navigate(parent, '[data-action="open-agent-delegation-conversation"]');
  await click('[data-action="open-task-rail-tab"]');
  await waitFor("!!document.querySelector('.task-workflow-node[data-node-id=\"node_e63db8f9-b73a-48f9-bf7b-bbf75b37b4fe\"]')", "Steps workflow");
  const workflowSummary = await evaluate("(() => {const node=document.querySelector('.task-workflow-node');const details=node?.closest('details');if(!details||details.open)return null;details.querySelector('summary').setAttribute('data-e2e-workflow-summary','true');return '[data-e2e-workflow-summary]';})()");
  if (workflowSummary) await click(workflowSummary);
  await click('.task-workflow-node[data-node-id="node_e63db8f9-b73a-48f9-bf7b-bbf75b37b4fe"]');
  await waitFor("!!document.querySelector('[data-agent-conversation-transcript] .agent-readable-fields')", "readable historical child in drawer");
  evidence.drawer = await evaluate("(() => {const panel=document.querySelector('[data-agent-conversation-transcript]');return {text:panel.innerText,replies:panel.querySelectorAll('.agent-conversation-entry.agent').length};})()");
  assert.ok(evidence.drawer.text.includes("Final reply"));
  const screenshot = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(path.join(output, "child-conversation-drawer.png"), Buffer.from(screenshot.data, "base64"));
  await click('[data-action="open-agent-delegation-task"]');
  await waitFor("location.search.includes('sess_20261007T132036910Z_000_togujr') && !!document.querySelector('.subagent-task-feed')", "Open full task follows the real child Session");
  evidence.ok = true;
} catch (error) {
  evidence.ok = false;
  evidence.error = error.stack || String(error);
  process.exitCode = 1;
} finally {
  socket.close();
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ output, ok: evidence.ok, error: evidence.error,
    children: evidence.after?.map(item => ({ id: item.id, status: item.status, checkpoint: item.checkpoint })) }, null, 2));
}
