import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const origin = "http://127.0.0.1:6374/";
const sessionId = process.argv.find(value => value.startsWith("--session="))?.slice(10)
  || "sess_20261007T125858727Z_000_nx5pvj";
assert.match(sessionId, /^sess_[A-Za-z0-9_]+$/u);
const targets = await (await fetch("http://127.0.0.1:9223/json/list")).json();
const target = targets.find(item => item.type === "page" && item.url.startsWith(origin));
assert.ok(target, "An existing Electron Studio window is required");
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});
let sequence = 0;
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
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 120_000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result?.value;
}
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function waitFor(expression, label, timeout = 90_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return;
    await delay(250);
  }
  throw new Error(`Timed out: ${label}`);
}
async function click(selector) {
  const point = await evaluate(`(() => { const element=[...document.querySelectorAll(${JSON.stringify(selector)})].find(item=>{
    const rect=item.getBoundingClientRect();return rect.width&&rect.height&&!item.disabled;
  });if(!element)return null;element.scrollIntoView({block:'center'});const rect=element.getBoundingClientRect();return {x:rect.left+rect.width/2,y:rect.top+rect.height/2}; })()`);
  assert.ok(point, `Missing control: ${selector}`);
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
}
async function records() {
  return evaluate(`(async () => {
    const detail=await(await fetch('/api/sessions/${sessionId}')).json();
    const messages=await(await fetch('/api/sessions/${sessionId}/messages?limit=500')).json();
    const proposals=await(await fetch('/api/sessions/${sessionId}/dag-proposals')).json();
    return {status:detail.session?.status,route:detail.session?.metadata?.task_execution_route,
      decision:detail.session?.metadata?.orchestration_decision,
      checkpoint:detail.task_checkpoint?{id:detail.task_checkpoint.checkpoint_id,status:detail.task_checkpoint.status,
        next_action:detail.task_checkpoint.next_action,source_user:detail.task_checkpoint.source_user_message_id,
        contract:detail.task_checkpoint.provider_state?.completion_contract?.status}:null,
      dag:detail.agent_dag?{id:detail.agent_dag.dag_id,status:detail.agent_dag.status}:null,
      proposals:(proposals.items||[]).map(item=>({id:item.proposal_id,status:item.status,dag:item.compiled_agent_dag_id})),
      actions:(detail.conversation_actions||[]).map(item=>({id:item.action_id,tool:item.tool_name,status:item.status})),
      messages:messages.items.filter(item=>['user','orchestrator'].includes(item.role)&&item.kind==='text')
        .map(item=>({id:item.message_id,role:item.role,created_at:item.created_at,text:item.content.text,
          source:item.content.response_source,model:item.content.model,contract:item.content.completion_contract?.status,
          profile:item.content.capability_projection?.profile,latency:item.content.latency,
          rounds:item.content.provider_round_timings,continuations:item.content.continuation_rounds}))};
  })()`);
}
const output = path.resolve("output/desktop-completed-dag-followup-e2e", new Date().toISOString().replaceAll(":", "-"));
await mkdir(output, { recursive: true });
const evidence = { session_id: sessionId, output, scope: "Existing Electron window; physical CDP clicks and text; real configured Provider; no fixture", turns: [] };
try {
  assert.equal(await evaluate("!!document.querySelector('[data-conversation-stream-id]')"), false, "Do not interrupt active user work");
  assert.equal(await evaluate("[...document.querySelectorAll('textarea')].some(item=>item.value.trim())"), false, "Do not discard a user draft");
  if (process.argv.includes("--restart")) {
    const active = await evaluate("fetch('/api/sessions?projection=compact').then(r=>r.json()).then(data=>data.items.filter(item=>item.status==='running').map(item=>item.session_id))");
    assert.deepEqual(active, [], "Do not restart while user work is running");
    evidence.restart = await evaluate("window.myMateDesktop.restartServices()");
  }
  await send("Page.navigate", { url: `${origin}?nav=orchestrator&session=${sessionId}` });
  await waitFor("document.readyState==='complete' && !!document.querySelector('textarea[data-field=\"planner.intent\"]')", "incident composer");
  evidence.before = await records();
  assert.equal(evidence.before.route.mode, "auto", "Do not replace the user's execution route");
  assert.equal(evidence.before.dag.status, "completed");
  if (process.argv.includes("--verify-repair")) {
    assert.equal(sessionId, "sess_20261007T125858727Z_000_nx5pvj");
    assert.equal(evidence.before.proposals.find(item => item.id === "prop_20261007T153221156Z_000_h1z792")?.status, "rejected");
    assert.equal(evidence.before.status, "completed");
    assert.equal(evidence.before.checkpoint.status, "completed");
    assert.equal(evidence.before.checkpoint.next_action, null);
    await waitFor("!!document.querySelector('[data-task-title-status].success') && !document.querySelector('[data-action=\"review-task-plan\"], [data-conversation-stream-id], [data-action=\"interrupt-conversation\"]')", "repaired incident UI");
    evidence.repair = await evaluate("({title:document.querySelector('.task-header-title-row')?.innerText,progress:document.querySelector('[data-task-progress-float]')?.innerText,live:!!document.querySelector('[data-conversation-stream-id]')})");
    const screenshot = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(path.join(output, "repaired-incident.png"), Buffer.from(screenshot.data, "base64"));
  } else for (const request of ["今天是几号？", "今天广州天气如何", "为什么天空是蓝色的？"]) {
    const before = await records();
    await click('textarea[data-field="planner.intent"]');
    await send("Input.insertText", { text: request });
    await waitFor("!document.querySelector('[data-action=\"orchestrator-send-message\"]').disabled", "Send enabled");
    await evaluate("globalThis.__followupSamples=[];globalThis.__followupObserver=new MutationObserver(()=>{const stream=document.querySelector('[data-conversation-stream-text]');globalThis.__followupSamples.push({at:Date.now(),live:!!document.querySelector('[data-conversation-stream-id]'),text:stream?.innerText||''});});globalThis.__followupObserver.observe(document.body,{subtree:true,childList:true,characterData:true});");
    const started = Date.now();
    await click('[data-action="orchestrator-send-message"]');
    let after;
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      after = await records();
      const replies = after.messages.filter(item => item.role === "orchestrator" && !before.messages.some(prior => prior.id === item.id));
      const user = after.messages.find(item => item.role === "user" && !before.messages.some(prior => prior.id === item.id));
      if (replies.length && after.checkpoint?.source_user === user?.id && after.checkpoint?.status === "completed" &&
        !await evaluate("!!document.querySelector('[data-conversation-stream-id]')")) break;
      await delay(500);
    }
    const samples = await evaluate("globalThis.__followupObserver.disconnect();globalThis.__followupSamples");
    const replies = after.messages.filter(item => item.role === "orchestrator" && !before.messages.some(prior => prior.id === item.id));
    const users = after.messages.filter(item => item.role === "user" && !before.messages.some(prior => prior.id === item.id));
    const actions = after.actions.filter(item => !before.actions.some(prior => prior.id === item.id));
    const turn = { request, elapsed_ms: Date.now() - started, replies, users, actions, checkpoint: after.checkpoint,
      decision: after.decision, samples, proposals: after.proposals };
    evidence.turns.push(turn);
    console.log(JSON.stringify({request,elapsed_ms:turn.elapsed_ms,replies:replies.length,checkpoint:turn.checkpoint,actions,profile:replies[0]?.profile}));
    assert.equal(users.length, 1);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].contract, "satisfied");
    assert.equal(after.checkpoint.status, "completed");
    assert.equal(after.checkpoint.next_action, null);
    assert.equal(after.decision.requires_dag, false);
    assert.deepEqual(after.dag, before.dag, "An ordinary follow-up must preserve the completed DAG");
    assert.deepEqual(after.proposals, before.proposals, "An ordinary follow-up must not create another Proposal");
    assert.ok(actions.every(item => !["dag_propose", "delegate_task", "delegate_batch"].includes(item.tool)));
    assert.doesNotMatch(replies[0].text, /Action required|dag_propose|DAG Proposal/);
    if (request.includes("几号")) assert.equal(replies[0].profile, "clock_lookup");
    if (request.includes("天气")) {
      assert.equal(replies[0].profile, "web_lookup");
      assert.ok(actions.some(item => ["web_search", "web_fetch"].includes(item.tool) && item.status === "succeeded"));
      assert.equal(replies[0].source, "provider");
    }
    await delay(3_000);
    const stable = await records();
    assert.deepEqual(stable.proposals, after.proposals);
    assert.equal(stable.messages.length, after.messages.length, "No delayed second response");
    assert.equal(await evaluate("!!document.querySelector('[data-conversation-stream-id], [data-action=\"interrupt-conversation\"]')"), false);
    const screenshot = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(path.join(output, `turn-${evidence.turns.length}.png`), Buffer.from(screenshot.data, "base64"));
  }
  evidence.ok = true;
} catch (error) {
  evidence.ok = false;
  evidence.error = error.stack || String(error);
  process.exitCode = 1;
} finally {
  socket.close();
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({output,ok:evidence.ok,error:evidence.error}, null, 2));
}
