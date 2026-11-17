import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { CdpWebSocket } from "./cdp-websocket.mjs";

const sessionId = process.argv[2];
const verifySavedScan = process.argv.includes("--verify-saved-scan");
assert.match(sessionId || "", /^sess_[A-Za-z0-9_]+$/u);
const output = path.resolve("output/cleanup-blocker-ui-e2e", new Date().toISOString().replaceAll(":", "-"));
await mkdir(output, { recursive: true });
const pages = await (await fetch("http://127.0.0.1:9223/json/list")).json();
const page = pages.find((item) => item.title === "My Mate Studio");
assert.ok(page, "Real Desktop must be open");
const socket = new CdpWebSocket(page.webSocketDebuggerUrl);
const pending = new Map();
let sequence = 0;
socket.on("message", (raw) => {
  const message = JSON.parse(String(raw));
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  clearTimeout(entry.timer);
  if (message.error) entry.reject(new Error(message.error.message));
  else entry.resolve(message.result);
});
await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 30_000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
async function screenshot(name) {
  const capture = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(path.join(output, name), Buffer.from(capture.data, "base64"));
}
const evidence = { session_id: sessionId, output, scope: "Real Electron UI; physical rescan button click; no chat sent and no deletion authorization" };
try {
  assert.equal(await evaluate("!!document.querySelector('[data-conversation-stream-id]')"), false);
  assert.equal(await evaluate("document.querySelector('textarea[data-field=\"planner.intent\"]')?.value || ''"), "", "Preserve unrelated user drafts");
  if (process.argv.includes("--restart-services")) await evaluate("window.myMateDesktop.restartServices()");
  await send("Page.navigate", { url: `http://127.0.0.1:6374/?nav=orchestrator&session=${sessionId}` });
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await evaluate(verifySavedScan
      ? "!!document.querySelector('textarea[data-field=\"planner.intent\"]')"
      : "!!document.querySelector('[data-action=\"prepare-cleanup-rescan\"]')")) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const stateExpression = `fetch('/api/sessions/${sessionId}').then(response=>response.json()).then(data=>({status:data.session.status,checkpoint:data.task_checkpoint.status,checkpoint_id:data.task_checkpoint.checkpoint_id,source_user_message_id:data.task_checkpoint.source_user_message_id,action_ids:data.conversation_actions.map(action=>action.action_id)}))`;
  evidence.before = await evaluate(stateExpression);
  await screenshot(verifySavedScan ? "persisted-scan-before.png" : "actionable-blocker.png");
  await send("Page.bringToFront");
  if (verifySavedScan) {
    evidence.saved_scan = await evaluate(`fetch('/api/sessions/${sessionId}').then(response=>response.json()).then(data=>[...data.conversation_actions].reverse().find(action=>action.tool_name==='desktop_cleanup_scan'&&action.status==='succeeded'&&action.result?.desktop_attested===true&&action.result?.deletion_performed===false))`);
    assert.ok(evidence.saved_scan, "A real attested read-only scan must already exist");
    const point = await evaluate("(() => {const input=document.querySelector('textarea[data-field=\"planner.intent\"]');if(!input||input.disabled)return null;input.scrollIntoView({block:'center',behavior:'instant'});const rect=input.getBoundingClientRect();return {x:rect.left+rect.width/2,y:rect.top+rect.height/2};})()");
    assert.ok(point);
    await send("Input.synthesizeTapGesture", { ...point, gestureSourceType: "mouse" });
    await send("Input.insertText", { text: `本轮仅核验已经保存的只读扫描 action_id=${evidence.saved_scan.action_id}，plan_id=${evidence.saved_scan.result.plan_id}。简短说明候选数和扫描是否截断。需要时只读取该工具回执。不要重新扫描，不调用 desktop_cleanup_execute，不删除任何文件，不执行清理，也不要生成新文件；这是一次只读核验，不授权任何删除。完成核验后直接结束本轮。` });
  } else {
    const point = await evaluate("(() => { const button=[...document.querySelectorAll('[data-action=\"prepare-cleanup-rescan\"]')].find(item=>item.checkVisibility({checkVisibilityCSS:true})&&!item.disabled);if(!button)return null;button.scrollIntoView({block:'center',behavior:'instant'});const rect=button.getBoundingClientRect();return {x:rect.left+rect.width/2,y:rect.top+rect.height/2}; })()");
    assert.ok(point, "Recovery must have an actionable button");
    await send("Input.synthesizeTapGesture", { ...point, gestureSourceType: "mouse" });
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  evidence.prepared_request = await evaluate("document.querySelector('textarea[data-field=\"planner.intent\"]')?.value");
  assert.ok(evidence.prepared_request.includes(verifySavedScan ? "只读核验" : "desktop_cleanup_scan"));
  assert.ok(evidence.prepared_request.includes("不调用 desktop_cleanup_execute"));
  await screenshot("read-only-rescan-draft.png");
  evidence.after = await evaluate(stateExpression);
  assert.deepEqual(evidence.after, evidence.before, "Preparing recovery must not mutate actions or approve deletion");
  if (process.argv.includes("--send-rescan")) {
    const sendPoint = await evaluate("(() => {const button=document.querySelector('[data-action=\"orchestrator-send-message\"]');if(!button||button.disabled)return null;const rect=button.getBoundingClientRect();return {x:rect.left+rect.width/2,y:rect.top+rect.height/2};})()");
    assert.ok(sendPoint);
    await send("Input.synthesizeTapGesture", { ...sendPoint, gestureSourceType: "mouse" });
    let settled = false;
    for (let attempt = 0; attempt < 240; attempt += 1) {
      const current = await evaluate(stateExpression);
      if (current.checkpoint_id !== evidence.before.checkpoint_id &&
        current.source_user_message_id !== evidence.before.source_user_message_id &&
        (verifySavedScan || current.action_ids.length > evidence.before.action_ids.length) && current.checkpoint === "completed" &&
        await evaluate("!document.querySelector('[data-conversation-stream-id]')")) { settled = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    assert.ok(settled, "Read-only recovery must finish instead of inheriting the stale blocker");
    evidence.rescan = await evaluate(`fetch('/api/sessions/${sessionId}').then(response=>response.json()).then(data=>({status:data.session.status,checkpoint:data.task_checkpoint.status,pending_decision:data.session.metadata.pending_decision,contract:data.task_checkpoint.provider_state?.completion_contract,actions:data.conversation_actions.filter(action=>!${JSON.stringify(evidence.before.action_ids)}.includes(action.action_id)).map(action=>({id:action.action_id,tool:action.tool_name,status:action.status,result:action.result}))}))`);
    assert.equal(evidence.rescan.status, "completed");
    assert.equal(evidence.rescan.pending_decision, null);
    assert.equal(evidence.rescan.contract?.status, "satisfied");
    assert.deepEqual(evidence.rescan.contract.failed_action_ids, []);
    assert.equal(evidence.rescan.actions.some((action) => action.tool === "desktop_cleanup_execute"), false);
    if (verifySavedScan) assert.equal(evidence.rescan.actions.some((action) => action.tool === "desktop_cleanup_scan"), false);
    else assert.ok(evidence.rescan.actions.some((action) => action.tool === "desktop_cleanup_scan" && action.status === "succeeded" && action.result.desktop_attested === true && action.result.deletion_performed === false));
    evidence.scope = verifySavedScan
      ? "Real Electron UI; physical read-only follow-up and send; real Provider; persisted attested scan verification; no rescan or deletion authorization"
      : "Real Electron UI; physical recovery click and send; real Provider and attested host scan; no deletion authorization";
    await screenshot("rescan-completed.png");
    const completedState = await evaluate(stateExpression);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    await send("Page.navigate", { url: `http://127.0.0.1:6374/?nav=orchestrator&session=${sessionId}` });
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (await evaluate("!!document.querySelector('textarea[data-field=\"planner.intent\"]')")) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    evidence.after_reload = await evaluate(stateExpression);
    assert.deepEqual(evidence.after_reload, completedState, "Refresh must not replay the turn or resurrect a recovery blocker");
    assert.equal(await evaluate("!!document.querySelector('[data-action=\"resume-task-checkpoint\"], [data-action=\"prepare-cleanup-rescan\"]')"), false);
    await screenshot("completed-after-reload.png");
  }
  evidence.ok = true;
} catch (error) {
  evidence.ok = false;
  evidence.error = error.stack;
  await screenshot("failed.png").catch(() => {});
  process.exitCode = 1;
} finally {
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
  socket.close();
}
