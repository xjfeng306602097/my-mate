import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CdpWebSocket as WebSocket } from "./cdp-websocket.mjs";

const root = path.resolve(import.meta.dirname, "..", "..", "..");
const headed = process.argv.includes("--headed");
const businessLoopOnly = process.argv.includes("--business-loop-only");
const workflowProgress = process.argv.includes("--workflow-progress");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const output = path.join(root, "output", "studio-browser-real-e2e", stamp);
const data = path.join(root, "tmp", "studio-browser-real-e2e", stamp);
const fixturePort = 4630, studioPort = 4610, cdpPort = 4673;
const fixture = `http://127.0.0.1:${fixturePort}`, studio = `http://127.0.0.1:${studioPort}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function json(url, options = {}) { const r = await fetch(url, { ...options, headers: { "content-type": "application/json", ...(options.headers || {}) }, signal: AbortSignal.timeout(15_000) }); if (!r.ok) throw new Error(`${url}: ${r.status} ${await r.text()}`); return r.json(); }
async function wait(read, label) { const end = Date.now() + 30_000; let last; while (Date.now() < end) { try { const value = await read(); if (value) return value; } catch (e) { last = e; } await delay(150); } throw new Error(`Timeout ${label}: ${last?.message || ""}`); }
function cdp(url) { const ws = new WebSocket(url), pending = new Map(); let n = 0; const ready = new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error("CDP connect timeout")), 10_000); ws.once("open", () => { clearTimeout(timer); resolve(); }); ws.once("error", reject); }); ws.on("message", (raw) => { const m = JSON.parse(String(raw)), entry = pending.get(m.id); if (!entry) return; pending.delete(m.id); clearTimeout(entry.timer); m.error ? entry.reject(new Error(m.error.message)) : entry.resolve(m.result || {}); }); return { ready, close: () => ws.close(), send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++n, timer = setTimeout(() => reject(new Error(`CDP ${method} timeout`)), 30_000); pending.set(id, { resolve, reject, timer }); ws.send(JSON.stringify({ id, method, params })); }); } }; }
async function evalPage(client, expression) { const r = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text); return r.result?.value; }
async function click(client, selector) { const p = await wait(() => evalPage(client, `(() => { const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(x=>{const r=x.getBoundingClientRect(),s=getComputedStyle(x);return r.width&&r.height&&s.display!=='none'&&s.visibility!=='hidden'});if(!e)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,h=document.elementFromPoint(x,y);return {x,y,disabled:e.matches(':disabled'),hit:!!h&&e.contains(h),blocker:h?{tag:h.tagName,cls:h.className,id:h.id,rect:h.getBoundingClientRect()}:null,targetRect:r};})()`), selector); assert.equal(p.disabled, false); assert.equal(p.hit, true, `${selector} obstructed by ${JSON.stringify(p.blocker)} target=${JSON.stringify(p.targetRect)}`); await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y }); for (const type of ["mousePressed", "mouseReleased"]) await client.send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", clickCount: 1 }); }
async function type(client, selector, value) { await click(client, selector); await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers: 2 }); await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2 }); await client.send("Input.insertText", { text: value }); await wait(() => evalPage(client, `document.querySelector(${JSON.stringify(selector)})?.value===${JSON.stringify(value)}`), "typed task"); }
async function shot(client, name, evidence) { const png = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true }); await writeFile(path.join(output, `${name}.png`), Buffer.from(png.data, "base64")); evidence.screenshots.push(path.join(output, `${name}.png`)); }
async function taskkill(pid) {
  return new Promise((resolve, reject) => execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 }, (error, stdout, stderr) => error ? reject(new Error(`${error.message}: ${stderr || stdout}`)) : resolve()));
}
async function stop(child, name) {
  if (!child) return { name, pid: null, ok: true, skipped: true };
  if (child.exitCode !== null) return { name, pid: child.pid, ok: true, already_exited: true };
  try {
    await taskkill(child.pid);
    const exited = await Promise.race([new Promise((resolve) => child.once("exit", () => resolve(true))), delay(2_000).then(() => false)]);
    if (!exited && child.exitCode === null) throw new Error("process did not exit after taskkill");
    return { name, pid: child.pid, ok: true };
  } catch (error) {
    return { name, pid: child.pid, ok: false, error: error.message || String(error) };
  }
}
async function assertPortsAvailable(ports) { for (const port of ports) await new Promise((resolve, reject) => { const server = net.createServer(); server.once("error", () => reject(new Error(`Port ${port} is already in use.`))); server.listen(port, "127.0.0.1", () => server.close(resolve)); }); }
async function navigate(client, url) {
  await client.send("Page.bringToFront");
  await client.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const previousOrigin = await evalPage(client, "performance.timeOrigin");
  await client.send("Page.navigate", { url });
  await wait(() => evalPage(client, `location.href === ${JSON.stringify(url)} && performance.timeOrigin !== ${previousOrigin} && document.readyState === 'complete'`), "new navigation document loaded");
  await evalPage(client, "document.fonts.ready.then(() => true)");
  await evalPage(client, `globalThis.__e2eClicks = []; document.addEventListener('click', event => {
    const button = event.target.closest('button');
    globalThis.__e2eClicks.push({ at: Date.now(), action: button?.dataset.action, dag_id: button?.dataset.dagId, tab: button?.dataset.tab });
  }, true);`);
}
async function openDag(client, dagId) {
  await navigate(client, `${studio}/?nav=agents`);
  await wait(() => evalPage(client, `!!document.querySelector('[data-action="switch-agent-tab"][data-tab="runs"]') && !!document.querySelector('[data-action="refresh-agent-orchestration"]:not(:disabled)')`), "hydrated Agent Activity controls");
  await wait(async () => {
    const selected = await evalPage(client, `document.querySelector('[data-action="switch-agent-tab"][data-tab="runs"]')?.getAttribute('aria-selected') === 'true'`);
    if (!selected) await click(client, '[data-action="switch-agent-tab"][data-tab="runs"]');
    return evalPage(client, `document.querySelector('[data-action="switch-agent-tab"][data-tab="runs"]')?.getAttribute('aria-selected') === 'true' && !!document.querySelector('[data-action="select-agent-dag"][data-dag-id="${dagId}"]')`);
  }, "selected Activity tab and DAG row");
  await click(client, `[data-action="select-agent-dag"][data-dag-id="${dagId}"]`);
  await wait(() => evalPage(client, `globalThis.__e2eClicks.some(event => event.action === 'select-agent-dag' && event.dag_id === '${dagId}') && !!document.querySelector('.agent-dag-row.selected[data-dag-id="${dagId}"]') && !!document.querySelector('[data-agent-dag-id="${dagId}"] .agent-dag-detail-header')`), "selected DAG detail loaded after UI click");
  evidence.dag_navigation ??= [];
  evidence.dag_navigation.push({ dag_id: dagId, clicks: await evalPage(client, "globalThis.__e2eClicks"), detail_loaded: true });
}

async function verifyPartialDelivery(client) {
  const seeded = await json(`${fixture}/__e2e/seed-partial`, { method: "POST", body: "{}" });
  const sessionId = seeded.session_id;
  const label = "Partial delivery · 1 missing file";
  const inboxRow = `[aria-label="Partial deliveries"] article:has([data-session-id="${sessionId}"])`;
  const inventoryRow = `[data-action="select-session"][data-session-id="${sessionId}"] small`;
  const showsLabel = selector => evalPage(client, `document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(label)})`);
  await navigate(client, `${studio}/?nav=inbox`);
  await wait(() => showsLabel(inboxRow), "missing file count in Inbox before opening the task");
  await click(client, `${inboxRow} button`);
  await wait(() => showsLabel(".task-header-title-row .badge"), "missing file count in the task title");
  await wait(() => showsLabel(inventoryRow), "missing file count in the sidebar");
  await click(client, '[data-action="open-task-rail-tab"][data-tab="task"]');
  await click(client, '[data-action="select-task-rail-tab"][data-tab="outputs"]');
  await wait(() => showsLabel(".task-output-status"), "missing file count in the outputs rail");
  const retry = `.task-conversation-rail [data-action="continue-partial-task-agent-dag"][data-dag-id="${seeded.dag_id}"]`;
  await wait(() => evalPage(client, `!!document.querySelector(${JSON.stringify(retry)})`), "continue button in the conversation");
  await json(`${fixture}/__e2e/supply-partial/${sessionId}`, { method: "POST", body: "{}" });
  await evalPage(client, `(() => {
    const endpoint = "/continue-partial";
    globalThis.__partialRequests = 0;
    const originalFetch = window.fetch;
    window.fetch = (...args) => { if (String(args[0]).endsWith(endpoint)) globalThis.__partialRequests += 1; return originalFetch(...args); };
    const button = document.querySelector(${JSON.stringify(retry)});
    button.click();
    document.querySelector(${JSON.stringify(retry)})?.click();
  })()`);
  const replacement = await wait(async () => {
    const detail = await json(`${fixture}/api/sessions/${sessionId}`);
    const dag = detail.agent_dag;
    return dag?.dag_id !== seeded.dag_id && dag?.status === "completed" ? dag : null;
  }, "partial continuation completed");
  assert.equal(await evalPage(client, "globalThis.__partialRequests"), 1);
  await wait(async () => (await showsLabel(".task-header-title-row .badge")) === false &&
    (await showsLabel(inventoryRow)) === false && (await showsLabel(".task-output-status")) === false, "missing count cleared in the task and sidebar");
  await navigate(client, `${studio}/?nav=inbox`);
  await wait(() => evalPage(client, "!!document.querySelector('.inbox-page-surface')"), "Inbox loaded after recovery");
  await wait(() => evalPage(client, `!document.querySelector(${JSON.stringify(inboxRow)})`), "missing-file decision cleared from Inbox");
  return { status_label: label, request_count: 1, resumed_dag_id: replacement.dag_id };
}

async function verifyPhoneApproval(client) {
  const seeded = await json(`${fixture}/__e2e/seed-phone-approval`, { method: "POST", body: "{}" });
  const reviewerCalls = async () => (await json(`${fixture}/__e2e/provider-calls`)).items.filter(call => call.model === seeded.reviewer_model).length;
  const countBefore = await reviewerCalls();
  await client.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  try {
    await navigate(client, `${studio}/?nav=inbox`);
    const openNotice = `[data-action="open-notification-task"][data-session-id="${seeded.session_id}"]`;
    await wait(() => evalPage(client, `document.querySelector(${JSON.stringify(openNotice)})?.closest("article")?.textContent.includes("before the Reviewer can start")`), "approval reason in phone Inbox");
    await click(client, openNotice);
    const approve = `[data-action="resolve-task-agent-dag-gate"][data-gate-id="${seeded.gate_id}"][data-decision="continue"]`;
    const review = '[data-action="review-task-gate"]';
    const entry = await wait(() => evalPage(client, `(() => {
      const approveEl = document.querySelector(${JSON.stringify(approve)});
      if (approveEl && approveEl.getBoundingClientRect().width) return "approve";
      const reviewEl = [...document.querySelectorAll(${JSON.stringify(review)})].find(el => {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return false;
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !!hit && el.contains(hit);
      });
      return reviewEl ? "review" : null;
    })()`), "phone task decision entry");
    if (entry === "review" && !(await evalPage(client, `!!document.querySelector(${JSON.stringify(approve)})?.getBoundingClientRect().width`))) {
      await click(client, review);
    }
    await wait(() => evalPage(client, `!!document.querySelector(${JSON.stringify(approve)})`), "phone approval opened from the notice");
    await click(client, approve);
    await wait(async () => (await json(`${fixture}/__e2e/state/${seeded.dag_id}`)).dag.status === "completed", "phone approval finished");
    assert.equal(await reviewerCalls(), countBefore + 1);
    await evalPage(client, `document.querySelectorAll('.feedback-toast button').forEach(b => b.click())`);
    await click(client, '[data-action="select-task-rail-tab"][data-tab="outputs"]');
    await wait(() => evalPage(client, `document.querySelector(".task-output-status")?.textContent.includes("Completed") || document.querySelector(".task-output-status")?.textContent.includes("Verified")`), "phone task delivery displayed");
    return { viewport: "390x844", opened_notification: true, completed: true, reviewer_calls: 1 };
  } finally {
    await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
  }
}
async function assertNavigationFits(client, label, evidence) { const result = await evalPage(client, `(() => { const failures=[]; for (const button of document.querySelectorAll('button')) { const label=(button.innerText||'').trim(); if (!label) continue; const range=document.createRange(); range.selectNodeContents(button); const r=range.getBoundingClientRect(), b=button.getBoundingClientRect(); if (r.width && r.height && (r.left < b.left-.5 || r.right > b.right+.5 || r.top < b.top-.5 || r.bottom > b.bottom+.5)) failures.push({label, text:[r.left,r.top,r.right,r.bottom], button:[b.left,b.top,b.right,b.bottom]}); } return {button_count:document.querySelectorAll('button').length, failures}; })()`); assert.equal(result.failures.length, 0, `${label} navigation labels or badges overflow their buttons`); evidence.navigation_bounds ??= {}; evidence.navigation_bounds[label] = result; }

async function assertNarrowTaskStart(client, evidence) {
  await wait(() => evalPage(client, `document.querySelector('.task-start-context')?.textContent.includes('fixture-model')`), "verified model in new task composer");
  await client.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  const controls = await wait(() => evalPage(client, `(() => {
    const input = document.querySelector('textarea[data-field="planner.intent"]');
    const send = document.querySelector('.task-start-button');
    const toggle = document.querySelector('[data-action="toggle-workspace-navigation"]');
    if (!input || !send) return null;
    const bounds = element => { const r = element.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { top: r.top, bottom: r.bottom, width: r.width, height: r.height, hit: !!hit && element.contains(hit) }; };
    const starterOverlaps = [...document.querySelectorAll('.task-start-suggestion')].filter(card => {
      const icon = card.querySelector('.task-start-suggestion-icon').getBoundingClientRect();
      const text = card.querySelector('span:last-child').getBoundingClientRect();
      return icon.width && icon.height && icon.left < text.right && icon.right > text.left && icon.top < text.bottom && icon.bottom > text.top;
    }).map(card => card.innerText);
    return { input: bounds(input), send: bounds(send), navigation: toggle?.getAttribute('aria-expanded') ?? null, viewport: { width: innerWidth, height: innerHeight }, horizontal_overflow: document.documentElement.scrollWidth > innerWidth + 1, starter_overlaps: starterOverlaps };
  })()`), "narrow new task controls");
  for (const name of ["input", "send"]) {
    assert.ok(controls[name].height && controls[name].top >= 0 && controls[name].bottom <= controls.viewport.height && controls[name].hit, `${name} is not reachable in the first narrow viewport: ${JSON.stringify(controls)}`);
  }
  assert.equal(controls.horizontal_overflow, false);
  assert.deepEqual(controls.starter_overlaps, [], "Starter icons overlap their text");
  // The workspace tree belongs to the Electron host. Browser-only fixtures
  // must not claim to have exercised its toggle or keyboard focus handling.
  evidence.narrow_new_task_controls = { ...controls, desktop_navigation_verified: false };
  await shot(client, "00-narrow-new-task", evidence);
  await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
}

async function verifyCompletedDagFollowup(client, sessionId, dagId, evidence) {
  const read = () => json(`${fixture}/__e2e/followup/${sessionId}`);
  const dagFacts = (state) => state.dags.map(dag => ({ id: dag.dag_id, status: dag.status,
    nodes: dag.nodes.map(node => ({ id: node.node_id, status: node.status, generation: node.metadata.execution_generation, binding: node.binding_snapshot })) })).sort((left, right) => left.id.localeCompare(right.id));
  const route = (state) => ({ connection: state.session.metadata.conversation_provider_connection_id, model: state.session.metadata.conversation_model });
  const snapshot = (state) => ({ session_status: state.session.status, checkpoint: state.checkpoint,
    route: route(state), dags: dagFacts(state), message_ids: state.messages.map(message => message.message_id) });
  const ui = () => evalPage(client, `(() => {
    const title = document.querySelector('[data-task-title-status]');
    return { running: title?.classList.contains('is-running') ?? false,
      context: document.querySelector('.task-composer-context-status')?.textContent.trim(),
      interrupt: !!document.querySelector('[data-action="interrupt-conversation"]'),
      resume: !!document.querySelector('[data-action="resume-task-checkpoint"]'),
      final_count: (document.querySelector('.task-conversation-scroll')?.innerText.match(/FOLLOWUP_FINAL_DELIVERY/g) || []).length };
  })()`);
  const historicalDeliveries = (state) => state.messages.filter(message => message.role === "orchestrator" &&
    message.content?.agent_dag_id === dagId && message.content?.orchestration_summary === true);
  const before = await wait(async () => {
    const state = await read();
    return historicalDeliveries(state).some(message => message.content?.agent_dag_delivery?.status === "full" &&
      message.content?.completion_contract?.status === "satisfied") ? state : null;
  }, "historical Main final delivery before followup");
  const historicalDelivery = historicalDeliveries(before);
  assert.equal(historicalDelivery.length, 1, "Exactly one historical Main final delivery before followup");
  assert.equal(historicalDelivery[0].content.agent_dag_delivery.verification_status, "verified");
  assert.equal(historicalDelivery[0].content.agent_dag_delivery.reviewer_accepted, true);
  const workspaceBefore = await json(`${fixture}/api/sessions/${sessionId}`);
  assert.equal(workspaceBefore.agent_dag.dag_id, dagId);
  const executionResults = workspaceBefore.agent_delegations.filter(item => ["worker", "reviewer"].includes(item.role));
  assert.ok(executionResults.length && executionResults.every(item => item.acceptance_result.status === "verified"), "Completed followup fixture must have verified executable results before the new turn");
  const gateState = await json(`${fixture}/__e2e/state/${dagId}`);
  assert.ok(gateState.gates.length && gateState.gates.every(gate => gate.status === "approved"), "Historical Human Gate must already be approved");
  assert.equal(before.dags.find(dag => dag.dag_id === dagId)?.status, "completed");
  const originalFacts = dagFacts(before);
  const originalRoute = route(before);
  assert.equal(originalRoute.model, "fixture-model");
  assert.equal(originalRoute.connection, "studio-browser-provider");
  const historicalDag = before.dags.find(dag => dag.dag_id === dagId);
  evidence.followup = { before: snapshot(before), historical_dag: {
    dag_id: historicalDag.dag_id, source_message_id: historicalDag.source_message_id,
    created_at: historicalDag.created_at, updated_at: historicalDag.updated_at, status: historicalDag.status,
  }, historical_delivery: { message_id: historicalDelivery[0].message_id, created_at: historicalDelivery[0].created_at,
    delivery: historicalDelivery[0].content.agent_dag_delivery, completion_contract: historicalDelivery[0].content.completion_contract } };
  await json(`${fixture}/__e2e/slow-followup`, { method: "POST", body: "{}" });
  await navigate(client, `${studio}/?nav=orchestrator&session=${sessionId}`);
  await wait(() => evalPage(client, `!!document.querySelector('.task-conversation-center textarea[data-field="planner.intent"]')`), "completed DAG conversation");
  await delay(1_000);
  await type(client, '.task-conversation-center textarea[data-field="planner.intent"]', "为什么天空是蓝色的？请用几句话解释。");
  await delay(500);
  assert.equal(await evalPage(client, `document.querySelector('.task-conversation-center textarea[data-field="planner.intent"]')?.value`), "为什么天空是蓝色的？请用几句话解释。", "Followup text must survive composer hydration before submission");
  evidence.attempted_ui_actions.push("completed_dag_followup");
  await click(client, '.task-conversation-center [data-action="orchestrator-send-message"]');
  const running = await wait(async () => {
    const state = await read();
    const display = await ui();
    evidence.followup.last_observation = { ...snapshot(state), ui: display };
    return state.checkpoint?.checkpoint_id !== before.checkpoint?.checkpoint_id &&
      ["running", "in_progress"].includes(state.checkpoint?.status) && display.running && display.interrupt ? { state, display } : null;
  }, "new followup running in browser and checkpoint");
  assert.deepEqual(dagFacts(running.state), originalFacts);
  assert.deepEqual(route(running.state), originalRoute);
  assert.notEqual(running.display.context, "Completed");
  await wait(async () => (await json(`${fixture}/__e2e/provider-calls`)).items.some(call => call.mode === "followup" && call.stream), "slow followup SSE started");
  evidence.followup.running = { ...snapshot(running.state), ui: running.display };
  evidence.ui_actions.push("completed_dag_followup");
  await shot(client, "06-followup-running", evidence);
  evidence.attempted_ui_actions.push("interrupt_followup");
  await click(client, '[data-action="interrupt-conversation"]');
  await wait(() => evalPage(client, `document.querySelector('[data-action="respond-studio-dialog"][data-response="0"]')?.textContent.trim() === 'Stop & save'`), "Stop & save confirmation");
  await click(client, '[data-action="respond-studio-dialog"][data-response="0"]');
  const interrupted = await wait(async () => { const state = await read(); return state.checkpoint?.status === "resumable" ? state : null; }, "manual interrupt saved resumable checkpoint");
  assert.equal(interrupted.checkpoint.reason, "manual_interrupt");
  assert.equal(interrupted.checkpoint.source_user_message_id, running.state.checkpoint.source_user_message_id);
  assert.deepEqual(dagFacts(interrupted), originalFacts);
  evidence.followup.interrupted = snapshot(interrupted);
  const interruptedWorkspace = await json(`${fixture}/api/sessions/${sessionId}`);
  evidence.followup.interrupted_projection = { contract: interruptedWorkspace.mission_spec_contract?.executionContract,
    results: interruptedWorkspace.agent_delegations.map(item => ({ node: item.node_name, status: item.status, acceptance: item.acceptance_result.status })) };
  evidence.ui_actions.push("interrupt_followup");
  const interruptedOrigin = await evalPage(client, "performance.timeOrigin");
  await client.send("Page.reload");
  await wait(() => evalPage(client, `performance.timeOrigin !== ${interruptedOrigin} && document.readyState === 'complete'`), "new document after interrupt reload");
  const pausedUi = await wait(async () => {
    const display = await ui();
    evidence.followup.reloaded_ui = display;
    return display.resume && !display.running && display.context === "Paused" ? display : null;
  }, "reload shows saved checkpoint Resume without running spinner");
  assert.equal((await read()).checkpoint.checkpoint_id, interrupted.checkpoint.checkpoint_id);
  evidence.followup.reloaded_ui = pausedUi;
  await shot(client, "07-followup-resumable-reloaded", evidence);
  evidence.attempted_ui_actions.push("resume_followup_checkpoint");
  await click(client, '.task-conversation-center [data-action="resume-task-checkpoint"]');
  const resumed = await wait(async () => { const state = await read(); return ["running", "in_progress"].includes(state.checkpoint?.status) &&
    state.checkpoint.resume_from_checkpoint_id === interrupted.checkpoint.checkpoint_id ? state : null; }, "UI resume accepted with saved checkpoint lineage");
  assert.deepEqual(dagFacts(resumed), originalFacts);
  evidence.followup.resumed = snapshot(resumed);
  evidence.ui_actions.push("resume_followup_checkpoint");
  const completed = await wait(async () => { const state = await read(); return state.checkpoint?.status === "completed" &&
    state.checkpoint.provider_state?.completion_contract?.status === "satisfied" ? state : null; }, "resumed followup completed and satisfied");
  const finalReplies = (state) => state.messages.filter(message => message.role === "orchestrator" &&
    String(message.content?.text || "").includes("FOLLOWUP_FINAL_DELIVERY"));
  assert.equal(finalReplies(completed).length, 1, "Exactly one persisted final followup delivery");
  assert.deepEqual(historicalDeliveries(completed).map(message => message.message_id), historicalDelivery.map(message => message.message_id), "Resume must not duplicate or replace historical Main delivery");
  assert.equal(completed.messages.filter(message => message.role === "user" && !before.messages.some(prior => prior.message_id === message.message_id)).length, 1, "Resume must not append another user request");
  assert.deepEqual(dagFacts(completed), originalFacts);
  assert.deepEqual(route(completed), originalRoute);
  const completedUi = await wait(async () => { const display = await ui(); evidence.followup.completion_observation = display;
    return display.context === "Completed" && !display.running && !display.resume && !display.interrupt && display.final_count === 1 ? display : null;
  }, "single Completed delivery in browser without recovery or spinner");
  await shot(client, "08-followup-completed", evidence);
  await delay(3_000);
  const stable = await read();
  assert.deepEqual(stable.messages.map(message => message.message_id), completed.messages.map(message => message.message_id), "No delayed duplicate delivery");
  assert.deepEqual(dagFacts(stable), originalFacts);
  const calls = (await json(`${fixture}/__e2e/provider-calls`)).items.filter(call => call.mode === "followup" && call.stream);
  assert.equal(calls.length, 2, "Only interrupted and explicitly resumed Provider turns");
  assert.equal(calls[0].aborted, true);
  assert.equal(calls[1].completed, true);
  assert.ok(calls.every(call => call.model === originalRoute.model), "Provider model remains frozen");
  evidence.followup.completed = { ...snapshot(completed), ui: completedUi, final_message_id: finalReplies(completed)[0].message_id };
  evidence.followup.provider_calls = calls;
  evidence.followup.ok = true;
}

await mkdir(output, { recursive: true }); await mkdir(data, { recursive: true });
await assertPortsAvailable([fixturePort, 4631, studioPort, cdpPort]);
const evidence = { scope: "Studio browser with real createApp/store routes and WebSocket hub; deterministic local Provider", headed, data_dir: data, fixture_setup: ["seed provider/agents", "seed gate DAG", "seed failed DAG"], ui_actions: [], attempted_ui_actions: [], screenshots: [], diagnostics: {} };
let backend, frontend, edge, client;
let backendLog = "", frontendLog = "";
const startBackend = async () => {
  const tsx = pathToFileURL(path.join(root, "services", "control-plane", "node_modules", "tsx", "dist", "loader.mjs")).href;
  backend = spawn(process.execPath, ["--experimental-sqlite", "--import", tsx, path.join(root, "apps/studio/scripts/studio-browser-real-fixture.ts")], {
    cwd: root, windowsHide: true,
    env: { ...process.env, MY_MATE_STUDIO_BROWSER_E2E_DATA_DIR: data, MY_MATE_STUDIO_BROWSER_E2E_FIXTURE_PORT: String(fixturePort),
      MY_MATE_STUDIO_BROWSER_E2E_PROVIDER_PORT: "4631", MY_MATE_STUDIO_BROWSER_E2E_BUSINESS_DELAY_MS: workflowProgress ? "1500" : "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  backend.stdout.on("data", (chunk) => { backendLog += chunk; });
  backend.stderr.on("data", (chunk) => { backendLog += chunk; });
  await wait(async () => (await fetch(`${fixture}/health`, { signal: AbortSignal.timeout(1_000) })).ok, "real createApp");
};
try {
  await startBackend(); const initialFixture = await json(`${fixture}/__e2e/identity`); assert.equal(initialFixture.pid, backend.pid, "Fixture identity PID does not match its child process"); assert.equal(initialFixture.data_dir, data, "Fixture identity data directory is not isolated"); evidence.fixture_identity = { initial: initialFixture };
  frontend = spawn(process.execPath, ["server.mjs"], { cwd: path.join(root, "apps/studio"), windowsHide: true, env: { ...process.env, PORT: String(studioPort), MY_MATE_API_GATEWAY_BASE_URL: fixture }, stdio: ["ignore", "pipe", "pipe"] }); frontend.stdout.on("data", (x) => { frontendLog += x; }); frontend.stderr.on("data", (x) => { frontendLog += x; });
  await wait(async () => (await fetch(studio, { signal: AbortSignal.timeout(1_000) })).ok, "Studio");
  edge = spawn("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", ["--lang=en-US", "--accept-lang=en-US", `--remote-debugging-port=${cdpPort}`, ...(headed ? ["--new-window", "--window-size=1440,960", "--guest", "--disable-sync", "--disable-features=CalculateNativeWinOcclusion", "--disable-backgrounding-occluded-windows"] : ["--headless=new"]), "--disable-gpu", "--no-first-run", `--user-data-dir=${path.join(data, "edge")}`, studio], { windowsHide: !headed, stdio: "ignore" });
  const target = await wait(async () => (await json(`http://127.0.0.1:${cdpPort}/json/list`)).find((x) => x.type === "page" && x.url.startsWith(studio)), "Edge"); client = cdp(target.webSocketDebuggerUrl); await client.ready; await client.send("Page.enable"); await client.send("Runtime.enable"); await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
  await wait(() => evalPage(client, `!!document.querySelector('textarea[data-field="planner.intent"]')`), "composer"); await assertNarrowTaskStart(client, evidence); await type(client, 'textarea[data-field="planner.intent"]', "Create a mission through the real Studio UI."); await delay(500); evidence.attempted_ui_actions.push("create_session"); await click(client, '[data-action="orchestrator-send-message"]');
  const session = await wait(async () => { const r = await json(`${fixture}/api/sessions?projection=compact`); return r.items?.[0]; }, "UI-created session"); evidence.ui_actions.push("create_session"); const sessionId = session.session_id;
  await wait(async () => { const state = await json(`${fixture}/__e2e/followup/${sessionId}`); return state.checkpoint && !["running", "in_progress"].includes(state.checkpoint.status); }, "initial UI turn settled");
  let gate;
  if (!businessLoopOnly) {
  gate = await json(`${fixture}/__e2e/seed-gate`, { method: "POST", body: JSON.stringify({ session_id: sessionId }) }); await openDag(client, gate.dag_id);
  await wait(() => evalPage(client, `!!document.querySelector('[data-action="resolve-agent-dag-gate"][data-gate-id="${gate.gate_id}"]')`), "gate UI"); const before = await json(`${fixture}/__e2e/state/${gate.dag_id}`); assert.equal(before.dag.nodes.find((n) => n.name === "Reviewer").status, "queued"); await shot(client, "01-gate-blocks-reviewer", evidence);
  const reviewerCalls = async () => (await json(`${fixture}/__e2e/provider-calls`)).items.filter(call => call.model === gate.reviewer_model);
  const callsBeforeGate = await reviewerCalls();
  assert.equal(callsBeforeGate.length, 0, "Reviewer provider turn started before Human Gate approval");
  evidence.attempted_ui_actions.push("approve_gate"); await click(client, `[data-action="resolve-agent-dag-gate"][data-gate-id="${gate.gate_id}"][data-approved="true"]`); const approvedGate = await wait(async () => { const state = await json(`${fixture}/__e2e/state/${gate.dag_id}`); return state.gates.find((item) => item.gate_id === gate.gate_id)?.status === "approved" && state.dag.nodes.find((n) => n.name === "Reviewer")?.status === "completed" ? state : null; }, "approved Human Gate and completed Reviewer"); assert.equal(approvedGate.dag.status, "completed"); evidence.ui_actions.push("approve_gate");
  const callsAfterGate = await reviewerCalls();
  assert.equal(callsAfterGate.length, 1, "Reviewer must run once after Human Gate approval");
  const resolvedAt = approvedGate.gates.find(item => item.gate_id === gate.gate_id).resolved_at;
  assert.ok(Date.parse(callsAfterGate[0].at) >= Date.parse(resolvedAt), "Reviewer request must follow the recorded approval");
  evidence.provider_calls = { before_gate: callsBeforeGate, after_gate: callsAfterGate };
  await verifyCompletedDagFollowup(client, sessionId, gate.dag_id, evidence);
  evidence.partial_delivery = await verifyPartialDelivery(client);
  evidence.phone_approval = await verifyPhoneApproval(client);
  }
  evidence.fixture_setup = businessLoopOnly ? ["seed provider/agents", "compile and confirm isolated business-loop Proposal through real API"] : evidence.fixture_setup;
  await json(`${fixture}/__e2e/allow-recovery`, { method: "POST", body: "{}" });
  let historyDag;
  if (workflowProgress) {
    historyDag = await json(`${fixture}/__e2e/seed-history`, { method: "POST", body: JSON.stringify({ session_id: sessionId }) });
    await wait(async () => (await json(`${fixture}/__e2e/state/${historyDag.dag_id}`)).dag.status === "completed", "historical workflow settled");
  }
  const business = await json(`${fixture}/__e2e/seed-business-loop`, { method: "POST", body: JSON.stringify({ session_id: sessionId }) });
  const readBusiness = () => json(`${fixture}/__e2e/business-loop/${business.dag_id}`);
  const nodeRuns = (snapshot) => Object.fromEntries(["ux", "architecture", "frontend", "backend", "review"].map(name => [name, snapshot.runs.filter(run => run.metadata.node_name === name).length]));
  let businessState = await wait(async () => { const snapshot = await readBusiness(); return snapshot.dag.status === "waiting_human" ? snapshot : null; }, "initial targeted frontend correction and human acceptance");
  assert.deepEqual(nodeRuns(businessState), { ux: 1, architecture: 1, frontend: 2, backend: 1, review: 2 });
  assert.equal(businessState.gates.length, 1, "Review rejection must not prematurely open a human gate");
  const unchangedResults = businessState.results.filter(result => businessState.dag.nodes.some(node => ["ux", "architecture", "frontend"].includes(node.definition_node_id) && node.task_id === result.task_id)).map(result => result.result_id).sort();
  const gateIds = [];
  evidence.business_loop = { scope: "Real Edge clicks, production routes/compiler/scheduler/store; deterministic local model, not a live model evaluation", initial: nodeRuns(businessState), gates: gateIds };
  if (workflowProgress) {
    await openDag(client, business.dag_id);
    await click(client, '[data-action="open-task-workflow-progress"]');
    await wait(() => evalPage(client, `document.querySelector('[data-workflow-progress-dag-id="${business.dag_id}"]')?.innerText.includes('Needs your decision')`), "live workflow panel waiting for human acceptance");
    const backendNode = businessState.dag.nodes.find(node => node.definition_node_id === "backend").node_id;
    await click(client, `[data-action="select-workflow-progress-node"][data-node-id="${backendNode}"]`);
    await wait(() => evalPage(client, `document.querySelector('[data-workflow-selected-node]')?.dataset.workflowSelectedNode === '${backendNode}'`), "selected backend step inspector");
    await click(client, '.workflow-progress-inspector [data-action="open-agent-delegation-conversation"]');
    await wait(() => evalPage(client, `!!document.querySelector('[data-agent-delegation-drawer][data-node-id="${backendNode}"]') && !document.querySelector('[data-agent-delegation-drawer]')?.innerText.includes('Agent work could not be found')`), "backend Agent conversation from progress map");
    await click(client, '[data-agent-delegation-drawer] [data-action="close-agent-delegation-conversation"]');
    await shot(client, "workflow-progress-waiting", evidence);
    const waitingMotion = await evalPage(client, "document.querySelector('.workflow-progress-surface').getAnimations({subtree:true}).filter(animation=>animation.animationName?.startsWith('workflow-')).length");
    assert.equal(waitingMotion, 0, "Waiting for a human must never appear to be executing");
    const origin = await evalPage(client, "performance.timeOrigin");
    await client.send("Page.reload");
    await wait(() => evalPage(client, `performance.timeOrigin !== ${origin} && !!document.querySelector('[data-workflow-progress-dag-id="${business.dag_id}"]')`), "progress panel identity after reload");
    evidence.workflow_progress = { dag_id: business.dag_id, waiting_animations: waitingMotion, nodes: await evalPage(client, "document.querySelectorAll('.workflow-progress-node').length"),
      selected_backend: true, opened_agent_conversation: true, reload_identity: true };
    assert.equal(evidence.workflow_progress.nodes, 7);
    await wait(() => evalPage(client, "document.querySelectorAll('[data-session-workflow-run-id]').length >= 2"), "conversation contains active and historical workflows");
    await click(client, `.session-workflow-history [data-action="open-task-workflow-progress"][data-dag-id="${historyDag.dag_id}"]`);
    await wait(() => evalPage(client, `document.querySelector('[data-workflow-progress-dag-id="${historyDag.dag_id}"] [data-workflow-progress-status]')?.textContent === 'Completed'`), "historical workflow drilldown without changing active workflow");
    const historicalState = await json(`${fixture}/__e2e/state/${historyDag.dag_id}`);
    const historicalWorker = historicalState.dag.nodes.find(node => node.kind === "reviewer" || node.kind === "agent_task");
    await click(client, `[data-action="select-workflow-progress-node"][data-node-id="${historicalWorker.node_id}"]`);
    await click(client, '.workflow-progress-inspector [data-action="open-agent-delegation-conversation"]');
    await wait(() => evalPage(client, `document.querySelector('[data-agent-delegation-drawer]')?.dataset.dagId === '${historyDag.dag_id}' && document.querySelector('[data-agent-conversation-transcript]')?.innerText.includes('Deterministic') && !document.querySelector('[data-agent-delegation-drawer]')?.innerText.includes('Loading Agent history')`), "historical Agent transcript loaded");
    await shot(client, "historical-agent-conversation", evidence);
    await click(client, '[data-agent-delegation-drawer] [data-action="close-agent-delegation-conversation"]');
    await shot(client, "conversation-workflow-history", evidence);
    await click(client, `.session-workflow-history [data-action="open-task-workflow-progress"][data-dag-id="${business.dag_id}"]`);
    await wait(() => evalPage(client, `!!document.querySelector('[data-workflow-progress-dag-id="${business.dag_id}"]')`), "return to active workflow from history");
    await click(client, '[data-action="return-from-workflow-preview"]');
    await click(client, '[data-action="open-session-workflow-history"]');
    await wait(() => evalPage(client, "new URLSearchParams(location.search).get('workflows') === '1' && document.querySelectorAll('[data-session-workflow-run-id]').length >= 2"), "conversation history entry");
    const historyOrigin = await evalPage(client, "performance.timeOrigin");
    await client.send("Page.reload");
    await wait(() => evalPage(client, `performance.timeOrigin !== ${historyOrigin} && document.querySelectorAll('[data-session-workflow-run-id]').length >= 2`), "conversation workflow list after reload");
    await click(client, `.session-workflow-history [data-action="open-task-workflow-progress"][data-dag-id="${business.dag_id}"]`);
    await wait(() => evalPage(client, `!!document.querySelector('[data-workflow-progress-dag-id="${business.dag_id}"]')`), "active progress restored");
    evidence.workflow_progress.conversation_history = { historical_dag_id: historyDag.dag_id, active_dag_id: business.dag_id, history_inspection: true, history_reload: true };
    await client.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    const narrow = await evalPage(client, "({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,graphScroll:document.querySelector('.workflow-progress-surface').scrollWidth,graphWidth:document.querySelector('.workflow-progress-surface').clientWidth})");
    assert.ok(narrow.scrollWidth <= narrow.width + 1, JSON.stringify(narrow));
    assert.ok(narrow.graphScroll > narrow.graphWidth);
    evidence.workflow_progress.narrow = narrow;
    await shot(client, "workflow-progress-narrow", evidence);
    await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
  }
  for (const [index, feedback] of ["Fix backend validation", "Fix backend error response"].entries()) {
    await openDag(client, business.dag_id);
    const gate = businessState.gates.find(item => item.status === "pending");
    assert.ok(gate); gateIds.push(gate.gate_id);
    const feedbackToggle = `[data-workflow-gate="${gate.gate_id}"] > details:not([open]):has([data-agent-gate-response]) > summary`;
    if (await evalPage(client, `!!document.querySelector(${JSON.stringify(feedbackToggle)})`)) await click(client, feedbackToggle);
    await type(client, `[data-agent-gate-response="${gate.gate_id}"]`, feedback);
    await shot(client, `business-human-rejection-${index + 1}`, evidence);
    evidence.attempted_ui_actions.push(`business_reject_${index + 1}`);
    await click(client, `[data-action="resolve-agent-dag-gate"][data-gate-id="${gate.gate_id}"][data-approved="false"]`);
    if (workflowProgress && index === 0) {
      await click(client, '[data-action="open-task-workflow-progress"]');
      await wait(() => evalPage(client, "!!document.querySelector('.workflow-progress-node[data-status=running]')"), "live running revision");
      const motion = await evalPage(client, "(() => { const node=document.querySelector('.workflow-progress-node.is-executing'),edge=document.querySelector('.workflow-progress-edge-flow'); if(!node||!edge)return null;const rect=node.getBoundingClientRect();return {node:getComputedStyle(node).animationName,dot:getComputedStyle(node.querySelector('i')).animationName,edge:getComputedStyle(edge).animationName,width:rect.width,height:rect.height}; })()");
      assert.ok(motion, "Running DAG exposes an active node and incoming flow");
      assert.equal(motion.node, "workflow-node-breathe");
      assert.equal(motion.dot, "workflow-dot-breathe");
      assert.equal(motion.edge, "workflow-edge-flow");
      assert.equal(motion.width, 232);
      assert.equal(motion.height, 148);
      const moving = await evalPage(client, "new Promise(resolve=>{const node=document.querySelector('.workflow-progress-node.is-executing'),edge=document.querySelector('.workflow-progress-edge-flow');const before={shadow:getComputedStyle(node).boxShadow,offset:getComputedStyle(edge).strokeDashoffset};setTimeout(()=>resolve({shadow:before.shadow!==getComputedStyle(node).boxShadow,offset:before.offset!==getComputedStyle(edge).strokeDashoffset}),220);})");
      assert.ok(moving.shadow && moving.offset, "Breathing and directional flow actually advance over time");
      await client.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      const reducedMotion = await evalPage(client, "[document.querySelector('.workflow-progress-node.is-executing'),document.querySelector('.workflow-progress-node.is-executing i'),document.querySelector('.workflow-progress-edge-flow')].every(element=>element&&getComputedStyle(element).animationName==='none')");
      assert.equal(reducedMotion, true, "Reduced motion disables node, dot and edge animation");
      await client.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
      evidence.workflow_progress.motion = { ...motion, moving, reduced_motion: reducedMotion, waiting_animations: evidence.workflow_progress.waiting_animations };
      await shot(client, "workflow-progress-revising", evidence);
      await wait(() => evalPage(client, "document.querySelector('[data-workflow-progress-status]')?.textContent === 'Needs your decision' && !!document.querySelector('.workflow-progress-revisions')"), "automatic workflow refresh after revision");
      evidence.workflow_progress.automatic_revision_refresh = true;
    }
    businessState = await wait(async () => { const snapshot = await readBusiness(); return snapshot.dag.status === "waiting_human" && snapshot.gates.some(item => item.status === "pending" && !gateIds.includes(item.gate_id)) ? snapshot : null; }, `targeted backend revision ${index + 1} and new acceptance`);
    assert.deepEqual(nodeRuns(businessState), { ux: 1, architecture: 1, frontend: 2, backend: index + 2, review: index + 3 });
    assert.equal(businessState.gates.find(item => item.gate_id === gate.gate_id).response.feedback, feedback);
    evidence.ui_actions.push(`business_reject_${index + 1}`);
    if (index === 0) {
      const beforeRestart = nodeRuns(businessState);
      const stopped = await stop(backend, "business-backend"); assert.ok(stopped.ok, JSON.stringify(stopped));
      await startBackend();
      businessState = await readBusiness();
      assert.deepEqual(nodeRuns(businessState), beforeRestart, "Restart must not redo completed revisions");
      evidence.business_loop.restarted = true;
    }
  }
  await openDag(client, business.dag_id);
  const finalGate = businessState.gates.find(item => item.status === "pending");
  assert.ok(finalGate); gateIds.push(finalGate.gate_id);
  evidence.attempted_ui_actions.push("business_approve");
  await click(client, `[data-action="resolve-agent-dag-gate"][data-gate-id="${finalGate.gate_id}"][data-approved="true"]`);
  const completedBusiness = await wait(async () => {
    const snapshot = await readBusiness();
    if (snapshot.dag.status !== "completed") return null;
    const state = await json(`${fixture}/__e2e/followup/${sessionId}`);
    const delivered = state.messages.some(message => message.content?.agent_dag_id === business.dag_id &&
      message.content?.agent_dag_delivery?.status === "full");
    return delivered ? await readBusiness() : null;
  }, "human-approved testing and final delivery");
  assert.deepEqual(nodeRuns(completedBusiness), { ux: 1, architecture: 1, frontend: 2, backend: 3, review: 4 });
  assert.equal(new Set(gateIds).size, 3);
  assert.equal(completedBusiness.gates.length, 3);
  assert.equal(completedBusiness.dag.nodes.find(node => node.definition_node_id === "testing").status, "completed");
  assert.deepEqual(completedBusiness.results.filter(result => completedBusiness.dag.nodes.some(node => ["ux", "architecture", "frontend"].includes(node.definition_node_id) && node.task_id === result.task_id)).map(result => result.result_id).sort(), unchangedResults);
  assert.ok(completedBusiness.runs.filter(run => run.node_run_id).every(run => run.binding_snapshot.model === "fixture-model"));
  const usage = completedBusiness.dag.budget_usage;
  const accounted = completedBusiness.runs.filter(run => Number(run.metadata.usage_summary?.total_tokens) > 0);
  const tokensFor = phase => accounted.filter(run => run.metadata.orchestration_phase === phase)
    .reduce((total, run) => total + run.metadata.usage_summary.total_tokens, 0);
  assert.equal(usage.agent_runs, accounted.length);
  assert.equal(usage.node_tokens, 1320);
  assert.ok(usage.coordination_tokens > 0, "Main Agent coordination must be accounted separately");
  assert.equal(usage.coordination_tokens, tokensFor("coordinate"));
  assert.equal(usage.aggregation_tokens || 0, tokensFor("reduce"));
  assert.equal(usage.tokens, usage.node_tokens + usage.coordination_tokens + (usage.aggregation_tokens || 0));
  assert.ok(completedBusiness.events.some(event => event.type === "node.rework.scheduled"));
  await click(client, '[data-action="refresh-agent-orchestration"]');
  await wait(() => evalPage(client, `document.querySelector('[data-agent-dag-id="${business.dag_id}"] .agent-dag-detail-header .panel-actions > .badge')?.textContent.trim() === 'Completed'`), "completed business workflow in the visible UI");
  evidence.ui_actions.push("business_approve");
  evidence.business_loop.completed = { counts: nodeRuns(completedBusiness), usage: completedBusiness.dag.budget_usage, dag_id: business.dag_id, proposal_id: business.proposal_id };
  await shot(client, "business-accepted", evidence);
  if (workflowProgress) {
    await click(client, '[data-action="open-task-workflow-progress"]');
    await wait(() => evalPage(client, "document.querySelector('[data-workflow-progress-status]')?.textContent === 'Completed'"), "completed visual workflow");
    await click(client, '.workflow-progress-revisions > summary');
    const state = await evalPage(client, "({completed:document.querySelectorAll('.workflow-progress-node[data-status=completed]').length,revisions:document.querySelector('.workflow-progress-revisions')?.innerText,dagId:document.querySelector('[data-workflow-progress-dag-id]')?.dataset.workflowProgressDagId})");
    assert.equal(state.completed, 7);
    assert.equal(state.dagId, business.dag_id);
    assert.ok(state.revisions.includes("backend"));
    evidence.workflow_progress.completed = state;
    assert.equal(await evalPage(client, "document.querySelectorAll('.workflow-progress-node.is-executing,.workflow-progress-edge-flow').length"), 0, "Finished workflows have no running animation");
    await shot(client, "workflow-progress-completed", evidence);
  }
  if (!businessLoopOnly) {
  const failed = await json(`${fixture}/__e2e/seed-failed`, { method: "POST", body: JSON.stringify({ session_id: sessionId }) }); await wait(async () => (await json(`${fixture}/__e2e/state/${failed.dag_id}`)).dag.status === "failed", "real terminal failure"); await openDag(client, failed.dag_id); await wait(() => evalPage(client, `!!document.querySelector('[data-action="retry-agent-dag"]')`), "retry control"); await shot(client, "02-failed-recovery", evidence);
  const retryBefore = { state: await json(`${fixture}/__e2e/state/${failed.dag_id}`), provider_calls: await json(`${fixture}/__e2e/provider-calls`) }; await json(`${fixture}/__e2e/allow-recovery`, { method: "POST", body: "{}" }); evidence.attempted_ui_actions.push("retry_failed_dag"); await click(client, '[data-action="retry-agent-dag"]'); const retryAfter = await wait(async () => { const state = await json(`${fixture}/__e2e/state/${failed.dag_id}`); return state.dag.status === "completed" ? { state, provider_calls: await json(`${fixture}/__e2e/provider-calls`) } : null; }, "real retry completion"); assert.ok(retryAfter.provider_calls.items.length > retryBefore.provider_calls.items.length, "Retry did not call the local provider"); assert.equal(retryAfter.state.dag.nodes[0].metadata.execution_generation, retryBefore.state.dag.nodes[0].metadata.execution_generation + 1, "Retry did not advance the worker attempt"); evidence.retry = { before: { status: retryBefore.state.dag.status, node: retryBefore.state.dag.nodes[0], provider_call_count: retryBefore.provider_calls.items.length }, after: { status: retryAfter.state.dag.status, node: retryAfter.state.dag.nodes[0], provider_call_count: retryAfter.provider_calls.items.length } }; evidence.ui_actions.push("retry_failed_dag");
  const cancellable = await json(`${fixture}/__e2e/seed-cancellable`, { method: "POST", body: JSON.stringify({ session_id: sessionId }) });
  await openDag(client, cancellable.dag_id); await click(client, 'details.execution-control-more > summary'); evidence.attempted_ui_actions.push("cancel_dag"); await click(client, '[data-action="cancel-agent-dag"]'); await wait(async () => (await json(`${fixture}/__e2e/state/${cancellable.dag_id}`)).dag.status === "cancelled", "real cancellation"); evidence.ui_actions.push("cancel_dag"); await shot(client, "03-cancelled", evidence);
  await client.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false }); await assertNavigationFits(client, "desktop_1440x960", evidence); await shot(client, "04-navigation-desktop", evidence);
  await client.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }); await delay(250); await assertNavigationFits(client, "mobile_390x844", evidence); await shot(client, "05-navigation-mobile", evidence);
  const timeOrigin = await evalPage(client, "performance.timeOrigin"); const restartStop = await stop(backend, "fixture-restart"); assert.equal(restartStop.ok, true, restartStop.error || "Fixture did not stop before restart"); await startBackend(); const restartedFixture = await json(`${fixture}/__e2e/identity`); assert.equal(restartedFixture.pid, backend.pid, "Restarted fixture identity PID does not match its child process"); assert.equal(restartedFixture.data_dir, data, "Restarted fixture data directory is not isolated"); assert.notEqual(restartedFixture.pid, initialFixture.pid, "Fixture restart reused the original process"); await client.send("Page.reload"); await wait(() => evalPage(client, `document.readyState === 'complete' && performance.timeOrigin !== ${JSON.stringify(timeOrigin)}`), "Studio reload after backend restart");
  const restarted = await Promise.all([json(`${fixture}/__e2e/state/${gate.dag_id}`), json(`${fixture}/__e2e/state/${failed.dag_id}`), json(`${fixture}/__e2e/state/${cancellable.dag_id}`)]); assert.deepEqual(restarted.map((state) => state.dag.status), ["completed", "completed", "cancelled"], "terminal DAG state did not persist across createApp restart"); assert.equal(restarted[0].gates.find((item) => item.gate_id === gate.gate_id)?.status, "approved"); assert.deepEqual(restarted.map((state) => state.dag.nodes.map((node) => node.status)), [["completed", "completed"], ["completed", "completed"], ["cancelled", "cancelled"]]); assert.equal(restarted[1].dag.nodes[0].metadata.execution_generation, retryAfter.state.dag.nodes[0].metadata.execution_generation, "Restart changed the completed retry attempt"); for (const [dagId, status] of [[gate.dag_id, "completed"], [failed.dag_id, "completed"], [cancellable.dag_id, "cancelled"]]) { await openDag(client, dagId); await wait(() => evalPage(client, `document.querySelector('[data-agent-dag-id="${dagId}"] .agent-dag-detail-header .panel-actions > .badge')?.textContent.trim().toLowerCase() === ${JSON.stringify(status)}`), `persisted ${status} DAG badge in Studio`); } evidence.restart_persistence = { verified: true, initial_pid: initialFixture.pid, restarted_pid: restartedFixture.pid, statuses: restarted.map((state) => state.dag.status), dag_nodes: restarted.map((state) => state.dag.nodes.map((node) => ({ name: node.name, status: node.status, attempts: node.metadata.execution_generation || 0 }))) };
  }
  evidence.ok = true;
} catch (error) { evidence.ok = false; evidence.error = error.stack || String(error); if (client) { await shot(client, "99-failure", evidence).catch(() => null); evidence.diagnostics.body_text = String(await evalPage(client, "document.body.innerText").catch(() => "")).slice(0, 12000); evidence.diagnostics.resources = await evalPage(client, "performance.getEntriesByType('resource').map(x=>x.name).filter(x=>x.includes('/api/')).slice(-100)").catch(() => []); evidence.diagnostics.clicks = await evalPage(client, "globalThis.__e2eClicks || []").catch(() => []); } await writeFile(path.join(output, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`); throw error; }
finally {
  client?.close();
  evidence.cleanup = await Promise.all([
    stop(edge, "edge"),
    stop(frontend, "studio"),
    stop(backend, "fixture"),
  ]);
  const failedCleanup = evidence.cleanup.filter((item) => !item.ok);
  if (failedCleanup.length) {
    evidence.ok = false;
    evidence.error ||= `Cleanup failed: ${failedCleanup.map((item) => item.name).join(", ")}`;
    process.exitCode = 1;
  }
  await writeFile(path.join(output, "backend.log"), backendLog);
  await writeFile(path.join(output, "studio.log"), frontendLog);
  await writeFile(path.join(output, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify(evidence, null, 2));
}
