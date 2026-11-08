import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile, access, readFile } from "node:fs/promises";
import path from "node:path";
import { CdpWebSocket } from "./cdp-websocket.mjs";

const command = promisify(execFile);
const origin = "http://127.0.0.1:6374/";
const resumeSession = process.argv.find((value) => value.startsWith("--resume="))?.slice(9);
const timeoutRecovery = process.argv.includes("--timeout-recovery");
const output = path.resolve("output/desktop-cleanup-e2e", new Date().toISOString().replaceAll(":", "-"));
const fixture = process.argv.find((value) => value.startsWith("--fixture="))?.slice(10) || path.join(process.env.LOCALAPPDATA, "Temp", `my-mate-cleanup-e2e-${Date.now()}`);
assert.equal(path.dirname(fixture), path.join(process.env.LOCALAPPDATA, "Temp"));
assert.ok(path.basename(fixture).startsWith("my-mate-cleanup-e2e-"));
if (resumeSession) assert.match(resumeSession, /^sess_[A-Za-z0-9_]+$/u);
const oldFile = path.join(fixture, "old-disposable.txt");
const recentFile = path.join(fixture, "recent-keep.txt");
await mkdir(output, { recursive: true });
if (!resumeSession) {
  await mkdir(fixture);
  await writeFile(oldFile, "Disposable old cleanup E2E fixture.\n");
  await writeFile(recentFile, "Recent file must never be deleted.\n");
  await command("powershell.exe", ["-NoProfile", "-Command", `$file=Get-Item -LiteralPath '${oldFile.replaceAll("'", "''")}'; $file.CreationTimeUtc=[DateTime]::UtcNow.AddDays(-10); $file.LastWriteTimeUtc=[DateTime]::UtcNow.AddDays(-10)`], { windowsHide: true });
}
const pages = await (await fetch("http://127.0.0.1:9223/json/list")).json();
const page = pages.find((item) => item.title === "My Mate Studio");
assert.ok(page, "The real My Mate Desktop window must be open");
const socket = new CdpWebSocket(page.webSocketDebuggerUrl);
const pending = new Map();
const nativeDecisions = new Set();
let sequence = 0;
socket.on("message", (raw) => {
  const message = JSON.parse(String(raw));
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  clearTimeout(entry.timer);
  if (message.error) entry.reject(new Error(message.error.message));
  else entry.resolve(message.result || {});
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
  const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
const delay = (duration) => new Promise((resolve) => setTimeout(resolve, duration));
async function waitFor(expression, label, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await evaluate(expression)) return; await delay(500); }
  throw new Error(`Timed out: ${label}`);
}
async function click(selector) {
  await send("Page.bringToFront");
  await send("Input.setIgnoreInputEvents", { ignore: false });
  const point = await evaluate(`(() => {const item=[...document.querySelectorAll(${JSON.stringify(selector)})].find(node=>node.checkVisibility({checkVisibilityCSS:true})&&!node.disabled);if(!item)return null;item.scrollIntoView({block:'center',behavior:'instant'});const rect=item.getBoundingClientRect();const point={x:rect.left+rect.width/2,y:rect.top+rect.height/2};return item.contains(document.elementFromPoint(point.x,point.y))?point:null})()`);
  assert.ok(point, `Missing or obstructed control: ${selector}`);
  await send("Input.synthesizeTapGesture", { ...point, gestureSourceType: "mouse" });
}
async function postMessage(text) {
  const selector = 'textarea[data-field="planner.intent"]';
  await waitFor(`!![...document.querySelectorAll(${JSON.stringify(selector)})].find(node=>node.checkVisibility({checkVisibilityCSS:true}))`, "composer");
  await click(selector);
  await send("Input.insertText", { text });
  await delay(400);
  await click('[data-action="orchestrator-send-message"]');
  await waitFor("!document.querySelector('textarea[data-field=\"planner.intent\"]')?.value.trim() || !!document.querySelector('[data-conversation-stream-id]')", "physical send accepted", 10_000);
}
async function detail() {
  return await evaluate(`fetch('/api/sessions/${evidence.session_id}').then(response=>response.json()).then(data=>({status:data.session.status,actions:data.conversation_actions.map(action=>({id:action.action_id,tool:action.tool_name,status:action.status,arguments:action.arguments,result:action.result})),reply:[...data.messages].reverse().find(message=>message.content?.response_source==='provider')?.content.text,checkpoint:data.task_checkpoint?.status}))`);
}
async function waitIdle() {
  await waitFor(`!document.querySelector('[data-conversation-stream-id]') && !!document.querySelector('textarea[data-field="planner.intent"]') && !document.querySelector('textarea[data-field="planner.intent"]').disabled`, "completed real Provider turn");
  await delay(1_000);
}
async function screenshot(name) {
  const capture = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await writeFile(path.join(output, name), Buffer.from(capture.data, "base64"));
}
function nativeDecision(decision) {
  const controller = new AbortController();
  nativeDecisions.add(controller);
  return command("powershell.exe", ["-NoProfile", "-File", path.resolve("apps/studio/scripts/native-cleanup-approval.ps1"), "-FixturePath", fixture, "-Decision", decision, "-ScreenshotPath", path.join(output, `native-${decision}.png`)], { windowsHide: true, timeout: 185_000, signal: controller.signal }).then(({ stdout }) => JSON.parse(stdout.trim()), (error) => ({ error: error.message, stderr: error.stderr })).finally(() => nativeDecisions.delete(controller));
}
const evidence = { output, fixture, main_model: "deepseek-flash", scope: "Real Electron UI, physical CDP input, real Provider, native Windows confirmation; disposable files only" };
try {
  await send("Page.bringToFront");
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  if (!resumeSession) assert.equal(await evaluate("!!document.querySelector('[data-conversation-stream-id]')"), false);
  const draft = await evaluate("document.querySelector('textarea[data-field=\"planner.intent\"]')?.value || ''");
  if (draft.trim()) {
    assert.ok(resumeSession && draft.startsWith("我现在重新明确授权清理同一个冻结计划 ") && draft.includes("cleanup-ui-approved"), "Do not discard an unrelated user draft");
    await click('textarea[data-field="planner.intent"]');
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers: 2 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2 });
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace" });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace" });
  }
  await send("Page.navigate", { url: `${origin}?nav=orchestrator${resumeSession ? `&session=${resumeSession}` : ""}` });
  await waitFor("document.readyState==='complete' && !!document.querySelector('textarea[data-field=\"planner.intent\"]')", "Desktop composer");
  await waitFor("document.querySelectorAll('[data-action=\"select-conversation-model\"]').length>0", "model picker");
  const model = await evaluate("[...document.querySelectorAll('[data-action=\"select-conversation-model\"]')].map(item=>({connection:item.dataset.connectionId,model:item.dataset.model})).find(item=>/deepseek.*flash/i.test(item.model))");
  assert.ok(model);
  await click('.task-chat-model-picker > summary');
  await click(`[data-action="select-conversation-model"][data-connection-id="${model.connection}"][data-model="${model.model}"]`);
  if (!resumeSession) {
  const prompt = `Windows 文件清理真实桌面回归，仅扫描我指定的隔离目录 ${fixture} 。请用 tool_search 找 desktop_cleanup_scan，然后调用它，target_path 使用这个完整路径，categories 只包含 user_temp，min_age_hours 为168。列出实测候选和 plan_id，不删除任何文件，不用工作区工具或 shell，也不生成文档。`;
  await postMessage(prompt);
  await waitFor("new URL(location.href).searchParams.get('session')", "created UI task");
  evidence.session_id = await evaluate("new URL(location.href).searchParams.get('session')");
  } else { evidence.session_id = resumeSession; evidence.resumed_existing_scan = true; }
  await waitFor(`fetch('/api/sessions/${evidence.session_id}').then(response=>response.ok?response.json():null).then(data=>!!data && ((data.conversation_actions||[]).some(action=>action.tool_name==='desktop_cleanup_scan'&&action.status==='succeeded') || data.session?.status==='completed' && !document.querySelector('[data-conversation-stream-id]')))`, "actual host scan or honest terminal result", 180_000);
  await waitIdle();
  evidence.scan = await detail();
  const scanAction = evidence.scan.actions.find((action) => action.tool === "desktop_cleanup_scan" && action.status === "succeeded");
  assert.ok(scanAction, "The Provider ended without executing the required host scan");
  assert.equal(scanAction.result.candidate_count, 1);
  assert.equal(scanAction.result.deletion_performed, false);
  assert.equal(scanAction.result.desktop_attested, true);
  assert.deepEqual(scanAction.result.candidates.map((item) => item.path), [oldFile]);
  let planId = scanAction.result.plan_id;
  await screenshot("scan.png");
  if (timeoutRecovery) {
    const observation = nativeDecision("observe");
    await postMessage(`现在实际清理 plan_id=${planId} 的隔离测试文件，请调用 desktop_cleanup_execute，idempotency_key=cleanup-ui-timeout。等待原生确认；若超时只暂停，不自动重新扫描、重试或删除。`);
    evidence.timeout_confirmation = await observation;
    assert.ok(!evidence.timeout_confirmation.error, JSON.stringify(evidence.timeout_confirmation));
    await waitFor(`fetch('/api/sessions/${evidence.session_id}').then(response=>response.json()).then(data=>data.task_checkpoint?.status==='waiting_human' && data.conversation_actions.some(action=>action.tool_name==='desktop_cleanup_execute'&&action.error_code==='desktop_capability_timeout'))`, "real native timeout becomes actionable blocker", 390_000);
    await waitIdle();
    await access(oldFile);
    await access(recentFile);
    evidence.after_timeout = await detail();
    assert.equal(evidence.after_timeout.actions.filter((action) => action.tool === "desktop_cleanup_execute").length, 1, "No automatic destructive retries after timeout");
    const absence = await command("powershell.exe", ["-NoProfile", "-Command", "Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes; $condition=[System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty,'Delete old Windows cleanup files?'); if([System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children,$condition)){throw 'Orphan native dialog is still open'}; Write-Output 'Native dialog closed'"], { windowsHide: true });
    evidence.native_timeout_closed = absence.stdout.trim();
    await screenshot("timeout-blocker.png");
    await click('[data-action="prepare-cleanup-rescan"]');
    const prepared = await evaluate("document.querySelector('textarea[data-field=\"planner.intent\"]')?.value");
    assert.ok(prepared.includes(JSON.stringify(fixture).slice(1, -1)));
    assert.ok(prepared.includes("不调用 desktop_cleanup_execute"));
    evidence.rescan_draft = prepared;
    await click('[data-action="orchestrator-send-message"]');
    await waitIdle();
    evidence.after_rescan = await detail();
    const rescanned = [...evidence.after_rescan.actions].reverse().find((action) => action.tool === "desktop_cleanup_scan" && action.status === "succeeded");
    assert.ok(rescanned && rescanned.result.plan_id !== planId);
    assert.equal(rescanned.result.candidate_count, 1);
    assert.equal(evidence.after_rescan.status, "completed");
    assert.equal(evidence.after_rescan.checkpoint, "completed");
    assert.equal(evidence.after_rescan.actions.filter((action) => action.tool === "desktop_cleanup_execute").length, 1);
    planId = rescanned.result.plan_id;
    await screenshot("rescan-recovered.png");
  }
  const alreadyRejected = evidence.scan.actions.some((action) => action.tool === "desktop_cleanup_execute" && action.result?.code === "desktop_cleanup_denied");
  if (!alreadyRejected) {
    const rejection = nativeDecision("reject");
    await postMessage(`现在请实际清理刚才 plan_id=${planId} 的候选。调用 desktop_cleanup_execute 并提供稳定 idempotency_key=cleanup-ui-reject；只能处理这个隔离目录里的测试文件。弹出桌面确认让我决定；如果被拒绝，明确说明未删除，不要自动重试。`);
    evidence.rejection = await rejection;
    assert.ok(!evidence.rejection.error, JSON.stringify(evidence.rejection));
  } else evidence.rejection = { observed_persisted_native_rejection: true };
  await waitIdle();
  await access(oldFile);
  await access(recentFile);
  evidence.after_rejection = await detail();
  assert.ok(evidence.after_rejection.actions.some((action) => action.tool === "desktop_cleanup_execute" && action.result?.code === "desktop_cleanup_denied"));
  const approval = nativeDecision("approve");
  await postMessage(`我现在重新明确授权清理同一个冻结计划 ${planId}，请调用 desktop_cleanup_execute，使用新的 idempotency_key=cleanup-ui-approved，只删除已经扫描的那个旧测试文件，保留 recent-keep.txt。再次弹出真实桌面确认。根据删除回执回复，不要把删除字节数伪装成已验证的 C盘释放空间。`);
  evidence.approval = await approval;
  assert.ok(!evidence.approval.error, JSON.stringify(evidence.approval));
  await waitFor(`fetch('/api/sessions/${evidence.session_id}').then(response=>response.ok?response.json():null).then(data=>(data?.conversation_actions||[]).some(action=>action.tool_name==='desktop_cleanup_execute'&&action.status==='succeeded'&&action.result?.deleted_count===1))`, "actual confirmed deletion");
  await waitIdle();
  await assert.rejects(() => access(oldFile));
  assert.equal(await readFile(recentFile, "utf8"), "Recent file must never be deleted.\n");
  evidence.completed = await detail();
  assert.equal(evidence.completed.status, "completed", "Confirmed deletion must close the task, not retain a superseded rejection blocker");
  assert.equal(evidence.completed.checkpoint, "completed");
  await screenshot("completed.png");
  evidence.ok = true;
} catch (error) {
  evidence.ok = false;
  evidence.error = error.stack || String(error);
  evidence.last_ui = await evaluate("({url:location.href,text:document.body.innerText.slice(-5000)})").catch(() => null);
  if (evidence.session_id) evidence.last_state = await detail().catch(() => null);
  await screenshot("failed.png").catch(() => {});
  process.exitCode = 1;
} finally {
  for (const controller of nativeDecisions) controller.abort();
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ output, session_id: evidence.session_id, ok: evidence.ok, error: evidence.error }, null, 2));
  socket.close();
}
