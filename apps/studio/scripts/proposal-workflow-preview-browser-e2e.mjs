import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const option = (name, fallback = "") => process.argv.find(argument => argument.startsWith(name + "="))?.slice(name.length + 1) || fallback;
const session = option("--session");
assert.ok(session, "--session is required; this test only opens an existing plan");
const origin = option("--origin", "http://127.0.0.1:6374");
const port = Number(option("--port", "9223"));
const output = path.resolve("output/proposal-workflow-preview", new Date().toISOString().replaceAll(":", "-"));
await mkdir(output, { recursive: true });
const browser = spawn("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", [
  "--lang=en-US", "--accept-lang=en-US", "--remote-debugging-port=" + port, "--headless=new", "--disable-gpu", "--window-size=1540,1000",
  "--user-data-dir=" + path.join(output, "edge"), "about:blank",
], { stdio: "ignore", windowsHide: true });
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const pending = new Map();
let socket;
let nextId = 0;
async function wait(read, label) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    try { const result = await read(); if (result) return result; } catch {}
    await delay(150);
  }
  throw new Error("Timeout: " + label);
}
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + " timeout")); }, 15_000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
async function click(selector) {
  await wait(() => evaluate("(() => {const element=[...document.querySelectorAll(" + JSON.stringify(selector) + ")].find(item=>item.checkVisibility()&&!item.disabled);if(!element)return false;element.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});return true;})()"), selector);
  await evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
  const expression = "(() => { const element = [...document.querySelectorAll(" + JSON.stringify(selector) + ")].find(item => item.checkVisibility() && !item.disabled); if (!element) return null; element.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'}); const bounds = element.getBoundingClientRect(); const point = {x:bounds.left+bounds.width/2,y:bounds.top+bounds.height/2}; return element.contains(document.elementFromPoint(point.x,point.y)) ? point : null; })()";
  const point = await wait(() => evaluate(expression), selector);
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
}
async function screenshot(name) {
  await evaluate("Promise.all(document.getAnimations().filter(animation=>animation.effect?.getTiming().iterations!==Infinity).map(animation=>animation.finished.catch(()=>{}))).then(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))");
  const result = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(path.join(output, name + ".png"), Buffer.from(result.data, "base64"));
}
const evidence = { session, scope: "Real headless Edge and persisted Web session; UI review only, no model calls or approval", errors: [], blockedWrites: [] };
try {
  const target = await wait(async () => (await (await fetch("http://127.0.0.1:" + port + "/json/list")).json()).find(item => item.type === "page" && item.url === "about:blank"), "browser page");
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener("open", resolve, { once: true }); socket.addEventListener("error", reject, { once: true }); });
  socket.addEventListener("message", event => {
    const response = JSON.parse(event.data);
    if (response.method === "Runtime.exceptionThrown") evidence.errors.push(response.params.exceptionDetails.text);
    if (response.method === "Fetch.requestPaused") {
      const { requestId, request: incoming } = response.params;
      const write = !["GET", "HEAD", "OPTIONS"].includes(incoming.method);
      if (write) evidence.blockedWrites.push({ method: incoming.method, url: incoming.url });
      send(write ? "Fetch.failRequest" : "Fetch.continueRequest", write ? { requestId, errorReason: "Aborted" } : { requestId }).catch(error => evidence.errors.push(error.message));
    }
    const request = pending.get(response.id);
    if (!request) return;
    pending.delete(response.id);
    clearTimeout(request.timer);
    response.error ? request.reject(new Error(response.error.message)) : request.resolve(response.result);
  });
  await send("Runtime.enable");
  await send("Fetch.enable", { patterns: [{ urlPattern: origin + "/api/*", requestStage: "Request" }] });
  await send("Page.navigate", { url: origin + "/?nav=orchestrator&session=" + encodeURIComponent(session) });
  if (process.argv.includes("--rework-map")) {
    const proposalId = option("--proposal");
    assert.ok(proposalId, "--proposal is required for rework-map verification");
    const readPlan = () => evaluate(`fetch('/api/sessions/${session}/dag-proposals/${proposalId}').then(response=>response.json()).then(result=>({status:result.proposal.status,compiledDagId:result.proposal.compiled_agent_dag_id,definition:result.proposal.dag_definition}))`);
    await wait(() => evaluate(`location.origin===${JSON.stringify(origin)}&&!!document.querySelector('.topbar')`), "conversation loaded");
    evidence.before = await readPlan();
    assert.equal(evidence.before.status, "review_ready");
    assert.equal(evidence.before.compiledDagId, null);
    await click(`.topbar [data-action="preview-proposal-workflow"][data-proposal-id="${proposalId}"]`);
    await wait(() => evaluate(`document.querySelector('[data-workflow-proposal-id]')?.dataset.workflowProposalId===${JSON.stringify(proposalId)}&&document.querySelectorAll('[data-workflow-rework-from]').length===4`), "effective Human Loop rework paths rendered");
    const inspect = () => evaluate(`(() => {
      const panel=document.querySelector('[data-workflow-proposal-id]');
      const canvas=panel.querySelector('.route-compare-graph-canvas');
      const svg=canvas.querySelector('svg');
      const view=svg.viewBox.baseVal;
      return {proposalId:panel.dataset.workflowProposalId,nodes:panel.querySelectorAll('[data-proposal-node-id]').length,
        dependencies:panel.querySelectorAll('[data-proposal-edge-from]').length,
        routes:[...panel.querySelectorAll('[data-workflow-rework-from]')].map(edge=>{
          const bounds=edge.getBBox();
          const path=edge.querySelector('.workflow-rework-track');
          return {from:edge.dataset.workflowReworkFrom,to:edge.dataset.workflowReworkTo,
            dashed:getComputedStyle(path).strokeDasharray!=='none',label:edge.querySelector('text').textContent,
            inBounds:bounds.x>=0&&bounds.y>=0&&bounds.x+bounds.width<=view.width&&bounds.y+bounds.height<=view.height};
        }),overflow:document.documentElement.scrollWidth>innerWidth,
        legend:panel.querySelector('.workflow-rework-legend').innerText,
        canvasWidth:canvas.clientWidth,canvasHeight:canvas.clientHeight};
    })()`);
    evidence.map = await inspect();
    assert.equal(evidence.map.nodes, 7);
    assert.equal(evidence.map.dependencies, 6);
    assert.deepEqual(evidence.map.routes.map(edge=>[edge.from,edge.to]), [["review","frontend"],["review","backend"],["human_acceptance","frontend"],["human_acceptance","backend"]]);
    assert.ok(evidence.map.routes.every(edge=>edge.dashed&&edge.inBounds));
    assert.equal(evidence.map.overflow, false);
    assert.match(evidence.map.legend, /未选中结果保留/);
    assert.match(evidence.map.legend, /直接分派选中的开发节点/);
    await screenshot("rework-map-start");
    await evaluate("document.querySelector('.route-compare-graph-surface').scrollLeft=10000");
    await screenshot("rework-map-acceptance");
    const capture = await evaluate("(() => { const element=document.querySelector('.route-compare-graph-canvas'); const bounds=element.getBoundingClientRect(); return {x:bounds.x+scrollX,y:bounds.y+scrollY,width:bounds.width,height:bounds.height,scale:1};})()");
    if (capture.x >= 0 && capture.y >= 0) {
      const png = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: capture });
      await writeFile(path.join(output, "rework-map-canvas.png"), Buffer.from(png.data, "base64"));
    }
    await send("Page.reload", { ignoreCache: true });
    await wait(() => evaluate("document.querySelectorAll('[data-workflow-rework-from]').length===4"), "direct return arrows survive refresh");
    evidence.reloadedMap = await inspect();
    assert.deepEqual(evidence.reloadedMap.routes, evidence.map.routes);
    await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    evidence.narrowMap = await inspect();
    assert.equal(evidence.narrowMap.overflow, false);
    assert.ok(evidence.narrowMap.routes.every(edge=>edge.inBounds));
    await screenshot("rework-map-narrow");
    await send("Emulation.clearDeviceMetricsOverride");
    await click('[data-action="return-from-workflow-preview"]');
    await wait(() => evaluate("!!document.querySelector('[data-field=\"planner.intent\"]')"), "return to original conversation");
    evidence.after = await readPlan();
    assert.deepEqual(evidence.after, evidence.before);
    evidence.verified = "Actual persisted user session: direct human-to-frontend/backend rework, four real SVG return paths, reload, narrow viewport; no approval or model calls";
    delete evidence.before.definition;
    delete evidence.after.definition;
  } else {
  if (process.argv.includes("--conversation-workflows")) {
    await wait(() => evaluate(`location.origin===${JSON.stringify(origin)}&&!!document.querySelector('.topbar')`), "conversation page loaded");
    const records = await evaluate(`Promise.all([fetch('/api/sessions/${session}/workflow-runs?limit=20').then(response=>response.json()),fetch('/api/sessions/${session}/dag-proposals').then(response=>response.json())]).then(([runs,plans])=>({run:runs.items.find(run=>run.status==='completed'),plan:plans.items.find(plan=>plan.status==='review_ready')}))`);
    assert.ok(records.run && records.plan, "This read-only scenario needs an existing completed workflow and unstarted plan");
    evidence.planBeforeTabSwitching = { status: records.plan.status, compiledDagId: records.plan.compiled_agent_dag_id ?? null };
    const runSelector = `.conversation-workflow-picker [data-conversation-workflow-id="${records.run.workflow_run_id}"]`;
    const planSelector = `.conversation-workflow-picker [data-conversation-plan-id="${records.plan.proposal_id}"]`;
    await wait(() => evaluate(`!!document.querySelector('.topbar [data-proposal-id="${records.plan.proposal_id}"]')&&!!document.querySelector('#conversation-workflow-tab-workflows')`), "conversation hydrates compact view navigation and pending plan");
    evidence.conversationWorkflows = await evaluate("({url:location.href,entries:document.querySelector('.task-conversation-workflows').innerText,tabs:document.querySelectorAll('.task-conversation-workflows [role=tab]').length})");
    assert.equal(evidence.conversationWorkflows.tabs, 2);
    assert.ok(!evidence.conversationWorkflows.entries.includes(records.run.title));
    assert.equal(await evaluate("document.querySelector('.task-conversation-workflows [aria-selected=true]')?.textContent.trim()"), "Conversation");
    await screenshot("conversation-workflow-shortcuts");
    await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    const narrow = await evaluate("({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,links:[...document.querySelectorAll('.task-conversation-workflow-link')].map(element=>({width:element.getBoundingClientRect().width,visible:element.checkVisibility()}))})");
    assert.ok(narrow.scrollWidth <= narrow.width, "Workflow links do not overflow the narrow conversation");
    assert.ok(narrow.links.every(link => link.visible && link.width > 0 && link.width <= 390));
    evidence.conversationWorkflows.narrow = narrow;
    await screenshot("conversation-workflow-shortcuts-narrow");
    await send("Emulation.clearDeviceMetricsOverride");
    await click('#conversation-workflow-tab-workflows');
    await wait(() => evaluate(`document.querySelector('[data-workflow-progress-dag-id]')?.dataset.workflowProgressDagId===${JSON.stringify(records.run.workflow_run_id)}`), "historical DAG opened directly from the conversation");
    evidence.conversationWorkflows.openedHistoricalRun = await evaluate("({url:location.href,dagId:document.querySelector('[data-workflow-progress-dag-id]').dataset.workflowProgressDagId,title:document.querySelector('.conversation-workflow-picker summary strong').textContent,status:document.querySelector('[data-workflow-progress-status]').textContent,selectedTab:document.querySelector('.task-conversation-workflows [aria-selected=true]')?.id,panels:document.querySelectorAll('#conversation-workflow-panel[role=tabpanel]').length,conversationVisible:!!document.querySelector('.task-conversation-scroll')})");
    assert.equal(evidence.conversationWorkflows.openedHistoricalRun.status, "Completed");
    assert.equal(new URL(evidence.conversationWorkflows.openedHistoricalRun.url).searchParams.get("nav"), "orchestrator");
    assert.equal(evidence.conversationWorkflows.openedHistoricalRun.selectedTab, "conversation-workflow-tab-workflows");
    assert.equal(evidence.conversationWorkflows.openedHistoricalRun.panels, 1);
    assert.equal(evidence.conversationWorkflows.openedHistoricalRun.conversationVisible, false);
    await screenshot("conversation-opened-weather-workflow");
    await click('.workflow-progress-inspector > summary');
    await click('.workflow-progress-inspector [data-action="open-agent-delegation-conversation"]');
    await wait(() => evaluate("document.querySelector('[data-agent-conversation-transcript]')?.textContent.trim().length>0&&!!document.querySelector('[data-agent-delegation-drawer] [data-action=\"open-agent-delegation-task\"]')"), "historical node conversation loads inside the embedded workflow");
    evidence.conversationWorkflows.childConversation = await evaluate("({dagId:document.querySelector('[data-agent-delegation-drawer]').dataset.dagId,childSession:document.querySelector('[data-agent-delegation-drawer] [data-action=\"open-agent-delegation-task\"]').dataset.sessionId})");
    assert.equal(evidence.conversationWorkflows.childConversation.dagId, records.run.workflow_run_id);
    assert.notEqual(evidence.conversationWorkflows.childConversation.childSession, session);
    await screenshot("conversation-workflow-node-conversation");
    await click('[data-agent-delegation-drawer] [data-action="close-agent-delegation-conversation"]');
    await click('.conversation-workflow-picker > summary');
    await wait(() => evaluate(`document.querySelector(${JSON.stringify(planSelector)})?.checkVisibility()`), "title dropdown lists the pending plan");
    evidence.conversationWorkflows.picker = await evaluate(`({workflowTitle:document.querySelector(${JSON.stringify(runSelector)}).textContent,planTitle:document.querySelector(${JSON.stringify(planSelector)}).textContent})`);
    assert.ok(evidence.conversationWorkflows.picker.workflowTitle.includes(records.run.title));
    assert.ok(evidence.conversationWorkflows.picker.planTitle.includes(records.plan.title));
    await screenshot("conversation-workflow-picker");
    await click(planSelector);
    await wait(() => evaluate(`document.querySelector('[data-workflow-proposal-id]')?.dataset.workflowProposalId===${JSON.stringify(records.plan.proposal_id)}`), "unstarted plan opened independently from the same conversation");
    await screenshot("conversation-opened-unstarted-plan");
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(planSelector)}).getAttribute('aria-pressed')`), "true");
    await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    await wait(() => evaluate("!!document.querySelector('.proposal-workflow-graph')"), "narrow selected-plan panel");
    await click('.conversation-workflow-picker > summary');
    await evaluate("globalThis.workflowPickerBeforeRefresh=document.querySelector('.conversation-workflow-picker')");
    await wait(() => evaluate("globalThis.workflowPickerBeforeRefresh?.isConnected===false"), "pending plan receives a real background refresh");
    assert.equal(await evaluate("document.querySelector('.conversation-workflow-picker')?.open"), true);
    assert.equal(await evaluate("document.activeElement===document.querySelector('.conversation-workflow-picker > summary')"), true);
    await evaluate("delete globalThis.workflowPickerBeforeRefresh");
    evidence.conversationWorkflows.pickerSurvivesBackgroundRefresh = true;
    await screenshot("conversation-workflow-picker-narrow");
    const narrowMenu = await evaluate("(() => {const rect=document.querySelector('.conversation-workflow-menu').getBoundingClientRect();return {left:rect.left,right:rect.right,width:innerWidth};})()");
    assert.ok(narrowMenu.left >= 0 && narrowMenu.right <= narrowMenu.width);
    await click('.conversation-workflow-picker > summary');
    const narrowPanel = await evaluate("(() => {const strip=document.querySelector('.task-conversation-workflows').getBoundingClientRect(),tab=document.querySelector('.task-conversation-workflows [aria-selected=true]').getBoundingClientRect();return {width:innerWidth,scrollWidth:document.documentElement.scrollWidth,selectedVisible:tab.left>=strip.left-1&&tab.right<=strip.right+1};})()");
    assert.ok(narrowPanel.scrollWidth <= narrowPanel.width);
    assert.equal(narrowPanel.selectedVisible, true);
    evidence.conversationWorkflows.narrowPanel = narrowPanel;
    await screenshot("conversation-workflow-selected-tab-narrow");
    await send("Emulation.clearDeviceMetricsOverride");
    await click('.task-conversation-workflows [data-action="open-session-workflow-history"]');
    await wait(() => evaluate("!!document.querySelector('.session-workflow-history [data-session-workflow-run-id]')"), "history loads in its own conversation panel");
    assert.equal(await evaluate("document.querySelector('.task-conversation-workflows [aria-selected=true]')?.id"), "conversation-workflow-tab-workflows");
    await screenshot("conversation-workflow-history-tab");
    await click(`.session-workflow-history [data-dag-id="${records.run.workflow_run_id}"]`);
    await wait(() => evaluate(`document.querySelector('[data-workflow-progress-dag-id]')?.dataset.workflowProgressDagId===${JSON.stringify(records.run.workflow_run_id)}`), "history selects the matching named tab without leaving the conversation");
    await send("Page.reload", { ignoreCache: true });
    await wait(() => evaluate(`document.querySelector('[data-workflow-progress-dag-id]')?.dataset.workflowProgressDagId===${JSON.stringify(records.run.workflow_run_id)}&&document.querySelector('#conversation-workflow-tab-workflows')?.getAttribute('aria-selected')==='true'`), "reload keeps the selected completed workflow");
    await click('#conversation-workflow-tab-workflows');
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
    await wait(() => evaluate("document.querySelector('#conversation-workflow-tab-conversation')?.getAttribute('aria-selected')==='true'&&!!document.querySelector('[data-field=\"planner.intent\"]')"), "keyboard returns to the conversation");
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
    await wait(() => evaluate(`document.querySelector('[data-workflow-progress-dag-id]')?.dataset.workflowProgressDagId===${JSON.stringify(records.run.workflow_run_id)}`), "keyboard restores the previously selected execution");
    await click('.conversation-workflow-picker > summary');
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    assert.equal(await evaluate("document.activeElement?.dataset.conversationWorkflowId"), records.run.workflow_run_id);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    assert.equal(await evaluate("document.activeElement?.dataset.conversationPlanId"), records.plan.proposal_id);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r" });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await wait(() => evaluate(`document.querySelector('[data-workflow-proposal-id]')?.dataset.workflowProposalId===${JSON.stringify(records.plan.proposal_id)}`), "keyboard selects a plan from the title dropdown");
    evidence.conversationWorkflows.tabSwitching = { history: true, reload: true, keyboard: true, staysInConversation: true };
    await click('[data-action="return-from-workflow-preview"]');
  }
  await click('[data-action="review-task-plan"]');
  await wait(() => evaluate("document.querySelectorAll('.proposal-workflow-node').length > 0"), "proposal graph");
  evidence.graph = await evaluate("(() => { const graph = [...document.querySelectorAll('.proposal-workflow-graph')].find(element => element.checkVisibility()); if (!graph) return null; return {proposalId:graph.querySelector('[data-action=preview-proposal-workflow]').dataset.proposalId,nodes:graph.querySelectorAll('[data-proposal-node-id]').length,edges:graph.querySelectorAll('[data-proposal-edge-from]').length,ids:[...graph.querySelectorAll('[data-proposal-node-id]')].map(element=>element.dataset.proposalNodeId),assignmentCards:graph.closest('.orchestrator-dag-panel').querySelectorAll('.proposal-step-card').length,caption:graph.innerText,scrollWidth:graph.querySelector('.route-compare-graph-surface').scrollWidth,clientWidth:graph.querySelector('.route-compare-graph-surface').clientWidth}; })()");
  assert.ok(evidence.graph);
  assert.equal(evidence.graph.nodes, Number(option("--nodes", "10")));
  assert.equal(evidence.graph.edges, Number(option("--edges", "9")));
  assert.equal(evidence.graph.assignmentCards, evidence.graph.nodes);
  evidence.before = await evaluate("fetch('/api/sessions/' + " + JSON.stringify(session) + " + '/dag-proposals/' + " + JSON.stringify(evidence.graph.proposalId) + " ).then(response=>response.json()).then(result=>({status:result.proposal.status,compiledDagId:result.proposal.compiled_agent_dag_id}))");
  await screenshot("proposal-review");
  await click('[data-action="preview-proposal-workflow"]');
  await wait(() => evaluate("!!document.querySelector('[data-workflow-proposal-id]')"), "workflow panel");
  evidence.panel = await evaluate("(() => { const panel = document.querySelector('[data-workflow-proposal-id]'); return {url:location.href,proposalId:panel.dataset.workflowProposalId,sessionId:panel.dataset.workflowSessionId,nodes:panel.querySelectorAll('[data-proposal-node-id]').length,edges:panel.querySelectorAll('[data-proposal-edge-from]').length,ids:[...panel.querySelectorAll('[data-proposal-node-id]')].map(element=>element.dataset.proposalNodeId),width:panel.getBoundingClientRect().width,editorControls:document.querySelectorAll('.desktop-center [data-field],.topbar [data-action=save-draft],.topbar [data-action=confirm-dag-proposal]').length,dialog:!!document.querySelector('dialog[open]')}; })()");
  assert.equal(evidence.panel.nodes, evidence.graph.nodes);
  assert.equal(evidence.panel.edges, evidence.graph.edges);
  assert.deepEqual(evidence.panel.ids, evidence.graph.ids);
  assert.equal(evidence.panel.proposalId, evidence.graph.proposalId);
  assert.equal(evidence.panel.sessionId, session);
  assert.equal(new URL(evidence.panel.url).searchParams.get("nav"), "orchestrator");
  assert.equal(new URL(evidence.panel.url).searchParams.get("proposal"), evidence.graph.proposalId);
  assert.ok(evidence.panel.width > evidence.graph.clientWidth);
  assert.equal(evidence.panel.editorControls, 0);
  assert.equal(evidence.panel.dialog, false);
  await screenshot("workflow-panel");
  const surface = 'document.querySelector(".proposal-workflow-graph .route-compare-graph-surface")';
  await evaluate(surface + ".focus()");
  for (let index = 0; index < 4; index++) {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
  }
  await delay(400);
  evidence.keyboardScroll = await evaluate(surface + ".scrollLeft");
  assert.ok(evidence.keyboardScroll > 0);
  await evaluate(surface + ".scrollLeft=" + surface + ".scrollWidth");
  await delay(200);
  await screenshot("workflow-panel-end");
  await send("Page.reload", { ignoreCache: true });
  await wait(() => evaluate("document.querySelector('[data-workflow-proposal-id]')?.dataset.workflowProposalId === " + JSON.stringify(evidence.graph.proposalId)), "preview reload identity");
  evidence.reloaded = await evaluate("({url:location.href,ids:[...document.querySelectorAll('[data-proposal-node-id]')].map(element=>element.dataset.proposalNodeId)})");
  assert.deepEqual(evidence.reloaded.ids, evidence.graph.ids);
  await screenshot("workflow-panel-reloaded");
  await click('[data-action="return-from-workflow-preview"]');
  await wait(() => evaluate("new URLSearchParams(location.search).get('nav') === 'orchestrator' && !!document.querySelector('[data-field=\"planner.intent\"]')"), "return to conversation");
  evidence.returned = await evaluate("({url:location.href,previewPanels:document.querySelectorAll('[data-workflow-proposal-id]').length,previewButtons:[...document.querySelectorAll('.topbar > .actions [data-action=preview-proposal-workflow]')].filter(element=>element.checkVisibility()).length})");
  assert.equal(new URL(evidence.returned.url).searchParams.get("session"), session);
  assert.equal(new URL(evidence.returned.url).searchParams.has("proposal"), false);
  assert.equal(evidence.returned.previewPanels, 0);
  assert.equal(evidence.returned.previewButtons, 1);
  await click('[data-field="planner.intent"]');
  const unsentDraft = "Workflow preview navigation regression — do not send";
  await send("Input.insertText", { text: unsentDraft });
  await click('.topbar > .actions [data-action="preview-proposal-workflow"]');
  await wait(() => evaluate("document.querySelector('[data-workflow-proposal-id]')?.dataset.workflowProposalId === " + JSON.stringify(evidence.graph.proposalId)), "header preview navigation");
  await click('[data-action="return-from-workflow-preview"]');
  evidence.unsentDraftPreserved = await evaluate("document.querySelector('[data-field=\"planner.intent\"]')?.value === " + JSON.stringify(unsentDraft));
  assert.equal(evidence.unsentDraftPreserved, true);
  await click('[data-field="planner.intent"]');
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 });
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  evidence.after = await evaluate("fetch('/api/sessions/' + " + JSON.stringify(session) + " + '/dag-proposals/' + " + JSON.stringify(evidence.graph.proposalId) + " ).then(response=>response.json()).then(result=>({status:result.proposal.status,compiledDagId:result.proposal.compiled_agent_dag_id}))");
  assert.deepEqual(evidence.after, evidence.before);
  if (evidence.planBeforeTabSwitching) assert.deepEqual(evidence.after, evidence.planBeforeTabSwitching);
  await screenshot("back-to-conversation");
  }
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
  console.log(JSON.stringify({ output, ...evidence }, null, 2));
  if (socket?.readyState === 1) { await send("Browser.close").catch(() => {}); socket.close(); }
  for (const request of pending.values()) clearTimeout(request.timer);
  browser.kill();
}
