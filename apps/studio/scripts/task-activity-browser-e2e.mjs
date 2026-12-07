import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const option = (name, fallback = "") => process.argv.find(argument => argument.startsWith(name + "="))?.slice(name.length + 1) || fallback;
const session = option("--session");
assert.ok(session, "--session must name an existing session; this test never starts tasks");
const origin = option("--origin", "http://127.0.0.1:6374");
const port = Number(option("--port", "9236"));
const output = path.resolve("output/task-activity-ui", new Date().toISOString().replaceAll(":", "-"));
await mkdir(output, { recursive: true });
const evidence = { scope: "Production Web UI, existing session, read-only browser interactions; no model execution", session, output, errors: [], blockedWrites: [], historyRequests: [] };
const browser = spawn(option("--browser", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"), ["--headless=new", "--disable-gpu", "--lang=en-US", "--accept-lang=en-US", "--remote-debugging-port=" + port, "--window-size=1540,1000", "--user-data-dir=" + path.join(output, "edge"), "about:blank"], { stdio: "ignore", windowsHide: true });
const pending = new Map();
let socket;
let nextId = 0;
let holdHistoryReads = true;
const pausedHistoryReads = [];
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function wait(read, label) {
  const deadline = Date.now() + 35_000;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(120);
  }
  throw Error("Timeout: " + label);
}
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(Error(method + " timeout")); }, 15_000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
async function click(selector) {
  await wait(() => evaluate(`(() => {const element=[...document.querySelectorAll(${JSON.stringify(selector)})].find(item=>item.checkVisibility()&&!item.disabled);if(!element)return false;element.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});return true;})()`), selector);
  await evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
  const point = await wait(() => evaluate(`(() => {const element=[...document.querySelectorAll(${JSON.stringify(selector)})].find(item=>item.checkVisibility()&&!item.disabled);if(!element)return null;const bounds=element.getBoundingClientRect();const point={x:bounds.left+bounds.width/2,y:bounds.top+bounds.height/2};return element.contains(document.elementFromPoint(point.x,point.y))?point:null;})()`), selector);
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
}
async function screenshot(name, selector = "") {
  await evaluate("Promise.all(document.getAnimations().filter(animation=>animation.effect?.getTiming().iterations!==Infinity).map(animation=>animation.finished.catch(()=>{}))).then(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))");
  const clip = selector ? await evaluate(`(() => {const element=document.querySelector(${JSON.stringify(selector)}),bounds=element.getBoundingClientRect(),content=element.querySelector('.task-workspace-rail-stack').getBoundingClientRect();return {x:bounds.left,y:bounds.top,width:bounds.width,height:Math.min(bounds.height,content.bottom-bounds.top+20),scale:1};})()`) : null;
  const result = await send("Page.captureScreenshot", { format: "png", ...(clip ? { clip } : {}) });
  await writeFile(path.join(output, name + ".png"), Buffer.from(result.data, "base64"));
}
async function conversationGeometry() {
  return evaluate("(() => {const feed=document.querySelector('.task-conversation-center .orchestrator-chat-feed').getBoundingClientRect(),composer=document.querySelector('.task-chat-composer').getBoundingClientRect(),input=document.querySelector('[data-field=\"planner.intent\"]').getBoundingClientRect();return {feed:{x:feed.x,width:feed.width},composer:{x:composer.x,y:composer.y,width:composer.width},input:{x:input.x,y:input.y,width:input.width}};})()");
}
try {
  const target = await wait(async () => {
    try { return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(item => item.type === "page" && item.url === "about:blank"); } catch { return null; }
  }, "Edge page");
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener("open", resolve, { once: true }); socket.addEventListener("error", reject, { once: true }); });
  socket.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    if (message.method === "Runtime.exceptionThrown") evidence.errors.push(message.params.exceptionDetails.text);
    if (message.method === "Fetch.requestPaused") {
      const { requestId, request } = message.params;
      const write = !["GET", "HEAD", "OPTIONS"].includes(request.method);
      if (write) evidence.blockedWrites.push({ method: request.method, url: request.url });
      if (!write && /\/(messages|conversation-actions)\?[^#]*\bbefore=/.test(request.url)) {
        evidence.historyRequests.push(request.url);
        if (holdHistoryReads) { pausedHistoryReads.push(requestId); return; }
      }
      send(write ? "Fetch.failRequest" : "Fetch.continueRequest", write ? { requestId, errorReason: "Aborted" } : { requestId }).catch(error => evidence.errors.push(error.message));
    }
    const item = pending.get(message.id);
    if (!item) return;
    clearTimeout(item.timer);
    pending.delete(message.id);
    message.error ? item.reject(Error(message.error.message)) : item.resolve(message.result);
  });
  await send("Runtime.enable");
  await send("Fetch.enable", { patterns: [{ urlPattern: origin + "/api/*", requestStage: "Request" }] });
  await send("Page.navigate", { url: `${origin}/?nav=orchestrator&session=${encodeURIComponent(session)}` });
  await wait(() => evaluate("!!document.querySelector('.task-execution-center-trigger')"), "Task activity entry");
  const planSnapshot = `fetch('/api/sessions/${encodeURIComponent(session)}/dag-proposals').then(response=>response.json()).then(result=>result.items.map(plan=>({id:plan.proposal_id,status:plan.status,compiledDagId:plan.compiled_agent_dag_id??null})))`;
  evidence.plansBefore = await evaluate(planSnapshot);
  const plan = evidence.plansBefore.find(item => item.status === "review_ready");
  if (plan) await wait(() => evaluate(`!!document.querySelector('.topbar [data-proposal-id="${plan.id}"]')`), "pending plan hydration");
  evidence.conversationScrollbar = await evaluate("(() => {const scroller=document.querySelector('[data-task-conversation-scroll]');return {width:getComputedStyle(scroller).scrollbarWidth,overflow:getComputedStyle(scroller).overflowY,webkit:getComputedStyle(scroller,'::-webkit-scrollbar').display};})()");
  assert.equal(evidence.conversationScrollbar.width, "none");
  assert.equal(evidence.conversationScrollbar.overflow, "auto");
  assert.equal(evidence.conversationScrollbar.webkit, "none");
  await wait(() => evaluate("!!document.querySelector('.orchestrator-chat-feed > article')"), "conversation messages loaded");
  if (await evaluate("!!document.querySelector('[data-action=load-earlier-conversation-messages]')")) {
    const beforeCount = await evaluate("document.querySelectorAll('.orchestrator-chat-feed > article').length");
    const wheelPoint = await evaluate("(() => {const bounds=document.querySelector('[data-task-conversation-scroll]').getBoundingClientRect();return {x:bounds.left+100,y:bounds.top+Math.min(bounds.height/2,200)};})()");
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", ...wheelPoint, deltaX: 0, deltaY: -100000 });
    await wait(() => pausedHistoryReads.length > 0, "mouse wheel requests earlier records without clicking Load earlier");
    await evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
    const anchor = await evaluate("(() => {const scroller=document.querySelector('[data-task-conversation-scroll]'),article=scroller.querySelector('.orchestrator-chat-feed > article');return {text:article.innerText,offset:article.getBoundingClientRect().top-scroller.getBoundingClientRect().top};})()");
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", ...wheelPoint, deltaX: 0, deltaY: -40 });
    await delay(250);
    const pendingCount = pausedHistoryReads.length;
    assert.equal(new Set(evidence.historyRequests).size, evidence.historyRequests.length, "Rapid scrolling does not repeat a pending history request");
    holdHistoryReads = false;
    for (const requestId of pausedHistoryReads.splice(0)) await send("Fetch.continueRequest", { requestId });
    await wait(() => evaluate(`document.querySelectorAll('.orchestrator-chat-feed > article').length>${beforeCount}&&!document.querySelector('[data-action=load-earlier-conversation-messages]:disabled')`), "earlier real messages are prepended");
    await screenshot("conversation-history-scroll");
    const afterAnchor = await evaluate(`(() => {const scroller=document.querySelector('[data-task-conversation-scroll]'),article=[...scroller.querySelectorAll('.orchestrator-chat-feed > article')].find(item=>item.innerText===${JSON.stringify(anchor.text)});return article?{offset:article.getBoundingClientRect().top-scroller.getBoundingClientRect().top,scrollTop:scroller.scrollTop,count:scroller.querySelectorAll('.orchestrator-chat-feed > article').length}:null;})()`);
    evidence.historyAnchor = { before: anchor.offset, after: afterAnchor?.offset };
    assert.ok(afterAnchor, "The previous reading anchor remains present");
    assert.ok(Math.abs(afterAnchor.offset-anchor.offset)<=1, "Prepending keeps the previous reading anchor in place");
    evidence.historyScroll = { beforeCount, afterCount: afterAnchor.count, pendingRequests: pendingCount, anchorShift: afterAnchor.offset-anchor.offset, scrollTop: afterAnchor.scrollTop };
    for (let page = 0; page < 12 && await evaluate("!!document.querySelector('[data-action=load-earlier-conversation-messages]')"); page += 1) {
      const requestCount = evidence.historyRequests.length;
      await send("Input.dispatchMouseEvent", { type: "mouseWheel", ...wheelPoint, deltaX: 0, deltaY: -100000 });
      await wait(async () => evidence.historyRequests.length > requestCount && await evaluate("!document.querySelector('[data-action=load-earlier-conversation-messages]:disabled')"), "each upward scroll loads the next history page");
    }
    assert.equal(await evaluate("!!document.querySelector('[data-action=load-earlier-conversation-messages]')"), false);
    const completedRequests = evidence.historyRequests.length;
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", ...wheelPoint, deltaX: 0, deltaY: -100000 });
    await delay(250);
    assert.equal(evidence.historyRequests.length, completedRequests, "Reaching the beginning stops history requests");
    assert.equal(new Set(evidence.historyRequests).size, completedRequests);
  } else holdHistoryReads = false;
  evidence.conversationClosed = await conversationGeometry();
  await click('.task-execution-center-trigger');
  await wait(() => evaluate("!!document.querySelector('.task-workspace-rail')"), "Task activity panel");
  if (plan) {
    await wait(() => evaluate("!!document.querySelector('.task-workflow-proposal-review')"), "plan review stays available");
    await wait(() => evaluate("document.querySelectorAll('.task-workflow-proposal-review .proposal-workflow-node').length>0"), "plan steps loaded");
    evidence.planReview = await evaluate("({nodes:document.querySelectorAll('.task-workflow-proposal-review .proposal-workflow-node').length,approval:!!document.querySelector('.task-workflow-proposal-review [data-action=confirm-dag-proposal]'),lifecycle:!!document.querySelector('.task-workspace-rail .task-lifecycle'),signals:!!document.querySelector('.task-workspace-rail .task-guidance-signals')})");
    assert.equal(evidence.planReview.approval, true);
    assert.equal(evidence.planReview.lifecycle, false);
    assert.equal(evidence.planReview.signals, false);
    assert.equal(await evaluate("!!document.querySelector('.task-workspace-rail [role=progressbar]')"), false);
    assert.equal(await evaluate("document.querySelector('.task-workspace-rail').dataset.taskActivityExpanded"), "true");
    await screenshot("plan-review");
    if (await evaluate("document.querySelector('.task-workflow-details').open")) await click('.task-workflow-details > summary');
  }
  if (await evaluate("document.querySelector('.task-workspace-rail').dataset.taskActivityExpanded==='true'")) await click('[data-action=expand-task-activity]');
  await screenshot("task-activity");
  await screenshot("task-activity-panel", ".task-workspace-rail");
  evidence.panel = await evaluate("({text:document.querySelector('.task-workspace-rail').innerText,tabs:[...document.querySelectorAll('.task-workspace-rail-tabs [role=tab]')].map(item=>item.textContent),width:document.querySelector('.task-workspace-rail').getBoundingClientRect().width})");
  assert.ok(evidence.panel.tabs.includes("Overview"));
  assert.equal(evidence.panel.width, 420);
  assert.notEqual(await evaluate("getComputedStyle(document.querySelector('.task-workspace-rail [data-action=toggle-task-rail] svg')).stroke"), "none");
  evidence.conversationOpen = await conversationGeometry();
  assert.deepEqual(evidence.conversationOpen, evidence.conversationClosed, "Opening activity never changes the conversation or composer geometry");
  assert.ok(await evaluate("document.querySelector('.task-workspace-rail').getBoundingClientRect().bottom<=document.querySelector('.task-chat-composer').getBoundingClientRect().top-10"));
  assert.equal(await evaluate("!!document.querySelector('.task-workspace-rail .task-workspace-rail-header small')"), false);
  const centerPadding = await evaluate("getComputedStyle(document.querySelector('.task-workspace-grid > .desktop-center')).paddingRight");
  await click('[data-action=expand-task-activity]');
  evidence.reading = await evaluate("({width:document.querySelector('.task-workspace-rail').getBoundingClientRect().width,pressed:document.querySelector('[data-action=expand-task-activity]').getAttribute('aria-pressed'),focused:document.activeElement?.dataset.action,centerPadding:getComputedStyle(document.querySelector('.task-workspace-grid > .desktop-center')).paddingRight})");
  assert.ok(evidence.reading.width > evidence.panel.width);
  assert.equal(evidence.reading.width, 760);
  assert.equal(evidence.reading.centerPadding, centerPadding);
  assert.equal(evidence.reading.pressed, "true");
  assert.equal(evidence.reading.focused, "expand-task-activity");
  assert.deepEqual(await conversationGeometry(), evidence.conversationClosed, "Reading view also leaves conversation layout unchanged");
  await screenshot("task-activity-reading");
  await click('[data-action=expand-task-activity]');
  assert.equal(await evaluate("document.querySelector('.task-workspace-rail').getBoundingClientRect().width"), evidence.panel.width);
  await click('.task-activity-heading');
  await wait(() => evaluate("document.querySelector('.task-activity-panel').open"), "activity log expands");
  evidence.recent = await evaluate("({count:document.querySelectorAll('.task-activity-item').length,total:Number(document.querySelector('.task-activity-count').textContent)})");
  assert.equal(evidence.recent.count, Math.min(6, evidence.recent.total));
  if (evidence.recent.total > 6) {
    await click('[data-action=toggle-task-timeline]');
    assert.equal(await evaluate("document.querySelectorAll('.task-activity-item').length"), evidence.recent.total);
    assert.equal(await evaluate("document.querySelector('.task-activity-panel').open"), true);
    assert.equal(await evaluate("document.activeElement?.dataset.action"), "toggle-task-timeline");
    await screenshot("all-activity");
    await click('[data-action=toggle-task-timeline]');
    assert.equal(await evaluate("document.querySelectorAll('.task-activity-item').length"), 6);
    assert.equal(await evaluate("document.querySelector('.task-activity-panel').open"), true);
    evidence.historyToggle = true;
  }
  await evaluate("document.querySelector('[data-field=\"taskActivity.filter\"]').focus()");
  for (const key of ["Home", "ArrowDown", "ArrowDown", "Enter"]) for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: { Home: 36, ArrowDown: 40, Enter: 13 }[key] });
  await wait(() => evaluate("document.querySelector('[data-field=\"taskActivity.filter\"]').value==='workflows'"), "native workflow filter selection");
  await wait(() => evaluate("document.activeElement?.dataset.field==='taskActivity.filter'"), "keyboard focus retained after filter render");
  await screenshot("activity-log");
  await screenshot("activity-log-panel", ".task-workspace-rail");
  await click('.task-workspace-rail .task-activity-item[data-dag-id]');
  await wait(() => evaluate("!!document.querySelector('.task-workflow-inspection-drawer .task-workflow-step [data-action=\"open-agent-delegation-conversation\"]')"), "historical workflow details");
  evidence.history = await evaluate("({dagId:document.querySelector('.task-workflow-inspection-drawer').dataset.dagId,steps:document.querySelectorAll('.task-workflow-inspection-drawer .task-workflow-step').length})");
  await click('.task-workflow-inspection-drawer .task-workflow-step [data-action="open-agent-delegation-conversation"]');
  await wait(() => evaluate("document.querySelector('[data-agent-conversation-transcript]')?.textContent.trim().length>0"), "complete child Agent transcript loads");
  await screenshot("agent-transcript");
  await click('[data-agent-delegation-drawer] [data-action="close-agent-delegation-conversation"]');
  await click('[data-task-workflow-inspection-drawer] [data-action="close-task-workflow-detail"]');
  await click('.task-workspace-rail-tabs [data-tab=outputs]');
  await wait(() => evaluate("!!document.querySelector('.task-output-rail')"), "Outputs tab");
  assert.equal(await evaluate("document.querySelector('#task-activity-content').getAttribute('aria-labelledby')"), "task-activity-tab-outputs");
  await screenshot("outputs");
  for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "Home", code: "Home", windowsVirtualKeyCode: 36 });
  await wait(() => evaluate("document.activeElement?.id==='task-activity-tab-task'&&document.activeElement.getAttribute('aria-selected')==='true'"), "keyboard selects Overview and retains focus");
  for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
  await wait(() => evaluate("document.activeElement?.id==='task-activity-tab-outputs'&&!!document.querySelector('.task-output-rail')"), "keyboard selects Outputs");
  evidence.tabKeyboard = true;
  await click('.task-workspace-rail-tabs [data-tab=task]');
  await click('.task-workspace-rail [data-action=toggle-task-rail]');
  await wait(() => evaluate("!document.querySelector('.task-workspace-rail')"), "panel closes");
  assert.deepEqual(await conversationGeometry(), evidence.conversationClosed);
  assert.equal(await evaluate("document.activeElement?.classList.contains('task-execution-center-trigger')"), true);
  await click('.task-execution-center-trigger');
  await wait(() => evaluate("!!document.querySelector('.task-workspace-rail')"), "panel reopens");
  evidence.disclosureRetained = await evaluate("document.querySelector('.task-activity-panel').open");
  assert.equal(evidence.disclosureRetained, true);
  await click('[data-field="planner.intent"]');
  await send("Input.insertText", { text: "UI regression draft — do not send" });
  for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await wait(() => evaluate("!document.querySelector('.task-workspace-rail')"), "Escape minimizes while typing");
  assert.equal(await evaluate("document.activeElement?.dataset.field"), "planner.intent");
  assert.equal(await evaluate("document.activeElement.value"), "UI regression draft — do not send");
  assert.equal(await evaluate("document.activeElement.selectionStart"), "UI regression draft — do not send".length);
  await screenshot("conversation-unobstructed");
  await click('.task-execution-center-trigger');
  await wait(() => evaluate("!!document.querySelector('.task-workspace-rail')"), "panel reopens without losing draft");
  assert.equal(await evaluate("document.querySelector('[data-field=\"planner.intent\"]').value"), "UI regression draft — do not send");
  evidence.draftAndFocusPreserved = true;
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await screenshot("task-activity-mobile");
  evidence.narrow = await evaluate("(() => {const rail=document.querySelector('.task-workspace-rail'),close=rail.querySelector('[data-action=toggle-task-rail]').getBoundingClientRect();return {width:innerWidth,scrollWidth:document.documentElement.scrollWidth,panelWidth:rail.getBoundingClientRect().width,bodyWidth:rail.querySelector('.task-workspace-rail-body').clientWidth,bodyScrollWidth:rail.querySelector('.task-workspace-rail-body').scrollWidth,closeVisible:close.left>=0&&close.right<=innerWidth};})()");
  evidence.narrow.appearance = await evaluate("(() => {const element=document.querySelector('.task-workspace-rail'),style=getComputedStyle(element);return {background:style.backgroundColor,opacity:style.opacity,ancestors:[...document.querySelectorAll('.task-workspace-grid,.workspace,.task-shell-active')].map(item=>({class:item.className,opacity:getComputedStyle(item).opacity}))};})()");
  assert.ok(evidence.narrow.scrollWidth <= evidence.narrow.width);
  assert.ok(evidence.narrow.bodyScrollWidth <= evidence.narrow.bodyWidth + 1);
  assert.equal(evidence.narrow.closeVisible, true);
  assert.equal(await evaluate("document.querySelector('[data-action=expand-task-activity]').checkVisibility()"), false);
  assert.ok(await evaluate("document.querySelector('.task-workspace-rail').getBoundingClientRect().bottom<=Math.min(innerHeight,document.querySelector('.task-chat-composer').getBoundingClientRect().top)-8"));
  const mobileGeometry = await conversationGeometry();
  await click('[data-field="planner.intent"]');
  await wait(() => evaluate("document.querySelector('.task-workspace-rail').getBoundingClientRect().bottom<=document.querySelector('.task-chat-composer').getBoundingClientRect().top-10"), "narrow panel follows scrolling and leaves the input reachable");
  assert.equal(await evaluate("document.activeElement?.dataset.field"), "planner.intent");
  evidence.narrow.inputReachable = true;
  assert.equal((await conversationGeometry()).feed.width, mobileGeometry.feed.width);
  await screenshot("task-activity-mobile-input");
  await click('.task-activity-heading');
  await evaluate("document.querySelector('.task-activity-heading').focus()");
  for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: " ", code: "Space", windowsVirtualKeyCode: 32 });
  await wait(() => evaluate("document.querySelector('.task-activity-panel').open"), "keyboard opens Activity log");
  evidence.keyboard = true;
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
  await wait(() => evaluate("document.querySelector('.task-workspace-rail').getBoundingClientRect().bottom<=document.querySelector('.task-chat-composer').getBoundingClientRect().top-10"), "compact desktop avoids the composer");
  evidence.compactDesktopTransition = { geometry: await conversationGeometry(), scrollY: await evaluate("scrollY") };
  await screenshot("task-activity-compact-desktop");
  evidence.compactDesktopOpen = await conversationGeometry();
  evidence.compactDesktopScrollBefore = await evaluate("scrollY");
  await click('.task-workspace-rail [data-action=toggle-task-rail]');
  evidence.compactDesktopClosed = await conversationGeometry();
  evidence.compactDesktopScrollAfter = await evaluate("scrollY");
  assert.deepEqual(await conversationGeometry(), evidence.compactDesktopOpen);
  evidence.plansAfter = await evaluate(planSnapshot);
  assert.deepEqual(evidence.plansAfter, evidence.plansBefore, "UI inspection must not approve or start a real workflow");
  assert.deepEqual(evidence.errors, []);
  assert.deepEqual(evidence.blockedWrites, []);
  evidence.ok = true;
} catch (error) {
  evidence.ok = false;
  evidence.error = error.stack;
  process.exitCode = 1;
  if (socket?.readyState === 1) await screenshot("failed").catch(() => {});
} finally {
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
  if (socket?.readyState === 1) { await send("Browser.close").catch(() => {}); socket.close(); }
  for (const item of pending.values()) clearTimeout(item.timer);
  browser.kill();
}
