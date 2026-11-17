import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const origin = "http://127.0.0.1:6374/";
const sessionId = "sess_20261007T215806907Z_000_1ahonw";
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
async function snapshot() {
  return evaluate(`fetch('/api/sessions/${sessionId}').then(r=>r.json()).then(d=>({
    status:d.session.status,wait:d.wait_state,dag:{id:d.agent_dag.dag_id,status:d.agent_dag.status,
      budget:d.agent_dag.budget_usage,limit:d.agent_dag.policy.max_total_tokens,nodes:d.agent_dag.nodes.map(n=>({id:n.node_id,status:n.status}))},
    checkpoint:{id:d.task_checkpoint.checkpoint_id,status:d.task_checkpoint.status,next_action:d.task_checkpoint.next_action}}))`);
}
const output = path.resolve("output/desktop-dag-budget-pause-e2e", new Date().toISOString().replaceAll(":", "-"));
await mkdir(output, { recursive: true });
const evidence = { session_id: sessionId, scope: "Read-only verification in the actual Electron window; no budget increase or task replay", output };
try {
  assert.equal(await evaluate("!!document.querySelector('[data-conversation-stream-id]')"), false);
  assert.equal(await evaluate("[...document.querySelectorAll('textarea')].some(item=>item.value.trim())"), false);
  evidence.before = await snapshot();
  if (process.argv.includes("--restart")) {
    const active = await evaluate("fetch('/api/sessions?projection=compact').then(r=>r.json()).then(async d=>{const active=[];for(const s of d.items.filter(s=>s.status==='running')){const detail=await(await fetch('/api/sessions/'+s.session_id)).json();if(detail.session?.status==='running')active.push(s.session_id);}return active;})");
    assert.deepEqual(active, [], "Do not restart while user work is running");
    evidence.restart = await evaluate("window.myMateDesktop.restartServices()");
  }
  await send("Page.navigate", { url: `${origin}?nav=orchestrator&session=${sessionId}` });
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (await evaluate("document.readyState==='complete' && !!document.querySelector('textarea[data-field=\"planner.intent\"]') && document.body.innerText.includes('Workflow budget reached')")) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  evidence.after = await snapshot();
  evidence.ui = await evaluate("({notice:document.querySelector('.task-checkpoint-notice')?.innerText,live:!!document.querySelector('[data-conversation-stream-id]'),text:document.body.innerText.slice(-3000)})");
  assert.equal(evidence.after.wait.reason, "budget_exhausted");
  assert.equal(evidence.after.wait.source, "execution");
  assert.equal(evidence.after.wait.category, "loop_limit");
  assert.deepEqual(evidence.after.dag, evidence.before.dag, "Original results and budget must remain unchanged");
  assert.match(evidence.ui.notice, /Workflow budget reached/);
  assert.doesNotMatch(evidence.ui.notice, /approve the plan/i);
  assert.equal(evidence.ui.live, false);
  evidence.ok = true;
} catch (error) {
  evidence.ok = false;
  evidence.error = error.stack || String(error);
  process.exitCode = 1;
} finally {
  const screenshot = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(path.join(output, "budget-pause.png"), Buffer.from(screenshot.data, "base64"));
  socket.close();
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ output, ok: evidence.ok, error: evidence.error }, null, 2));
}
