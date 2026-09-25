import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { CdpWebSocket } from "./cdp-websocket.mjs";

// Disposable source Electron + its real Gateway/Control Plane/Studio services.
// Only the model is deterministic. No user profile, Provider, or files are used.
const root = path.resolve(import.meta.dirname, "../../..");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const output = path.join(root, "output/desktop-greeting-files-e2e", stamp);
const reopenEvidence = process.env.MY_MATE_GREETING_FILES_REOPEN
  ? JSON.parse(await readFile(process.env.MY_MATE_GREETING_FILES_REOPEN, "utf8")) : null;
const profile = reopenEvidence?.profile || path.join(root, "tmp/desktop-greeting-files-e2e", stamp, "profile");
const workspace = reopenEvidence?.workspace || path.join(root, "tmp/desktop-greeting-files-e2e", stamp, "workspace");
if (reopenEvidence) for (const target of [profile, workspace]) {
  const relative = path.relative(path.join(root, "tmp/desktop-greeting-files-e2e"), path.resolve(target));
  assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative), "Reopen is restricted to this test's isolated profile and workspace");
}
const portBase = Number(process.env.MY_MATE_GREETING_FILES_PORT_BASE || 20260);
const gateway = `http://127.0.0.1:${portBase + 1}`;
const studio = `http://127.0.0.1:${portBase + 2}`;
const model = "greeting-files-e2e-model";
const connectionId = "greeting-files-e2e-provider";
const prompt = "Create a short Markdown report named outputs/preview-report.md about the benefits of readable task results.";
const markdown = "# Preview acceptance report\n\nGENERATED_PREVIEW_ACCEPTANCE_OK\n\n- Clear result entry\n- Readable content\n";
const slowPrompt = "Run a slow cancellation probe without creating files.";
const failurePrompt = "Run deterministic provider failure probe.";
const packaged = process.env.MY_MATE_E2E_PACKAGED === "1";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const evidence = { scope: `Real ${packaged ? "packaged" : "source"} Electron Chromium input, local deterministic Provider, isolated profile and services`, profile, workspace, ports: { control_plane: portBase, gateway: portBase + 1, studio: portBase + 2, cdp: portBase + 3 }, steps: [], screenshots: [], provider_calls: [], ok: false };
let desktop, client, provider;
let desktopLog = "";

async function json(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { "content-type": "application/json", ...options.headers }, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`${url}: ${response.status} ${(await response.text()).slice(0, 500)}`);
  return response.json();
}
async function wait(read, label, timeout = 45_000) {
  const end = Date.now() + timeout;
  let error;
  while (Date.now() < end) { try { const value = await read(); if (value) return value; } catch (e) { error = e; } await delay(150); }
  throw new Error(`Timed out: ${label}${error ? ` (${error.message})` : ""}`);
}
function connect(url) {
  const socket = new CdpWebSocket(url), pending = new Map(); let sequence = 0;
  const ready = new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  socket.on("message", (raw) => { const message = JSON.parse(String(raw)), entry = pending.get(message.id); if (!entry) return; pending.delete(message.id); clearTimeout(entry.timer); message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result); });
  return { ready, close: () => socket.close(), send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 25_000); pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params })); }); } };
}
async function evaluate(expression) {
  const result = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
async function click(selector) {
  const point = await wait(() => evaluate(`(() => { const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>{const r=e.getBoundingClientRect();return r.width&&r.height&&!e.disabled});if(!e)return null;e.scrollIntoView({block:'center',behavior:'instant'});const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:null;})()`), `visible control ${selector}`);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await client.send("Input.dispatchMouseEvent", { type, ...point, ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) });
}
async function type(selector, value) {
  await click(selector);
  await client.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 });
  await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 });
  await client.send("Input.insertText", { text: value });
  await wait(() => evaluate(`document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(value)}`), "text input accepted");
}
async function capture(name) {
  const image = await client.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  const target = path.join(output, `${name}.png`);
  await writeFile(target, image.data, "base64"); evidence.screenshots.push(target);
}
async function createProvider() {
  provider = http.createServer((request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] })); return; }
    let body = ""; request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      const payload = JSON.parse(body || "{}");
      const messages = payload.messages || [];
      const probe = (payload.tools || []).some((tool) => tool.function?.name === "my_mate_connection_probe");
      const user = messages.filter((message) => message.role === "user").at(-1)?.content || "";
      const wrote = messages.some((message) => message.role === "tool" && String(message.content).includes("preview-report.md"));
      const wantsFile = String(user).includes("preview-report.md");
      const slow = String(user).includes("slow cancellation probe");
      const shouldFail = String(user).includes("deterministic provider failure probe");
      if (shouldFail) { response.writeHead(422, { "content-type": "application/json" }); response.end(JSON.stringify({ error: { message: "deterministic fixture outage" } })); return; }
      const toolCall = probe && !messages.some((message) => message.role === "tool")
        ? { id: "probe-call", type: "function", function: { name: "my_mate_connection_probe", arguments: "{}" } }
        : wantsFile && !wrote ? { id: "report-write", type: "function", function: { name: "workspace_apply_operations", arguments: JSON.stringify({ idempotency_key: "preview-report-write", operations: [{ kind: "write", path: "outputs/preview-report.md", content: markdown }] }) } } : null;
      const content = probe ? "OK" : wantsFile ? "Generated outputs/preview-report.md. The report is ready to preview." : slow ? "Slow probe finished." : "Hi! What would you like to work on?";
      evidence.provider_calls.push({ probe, stream: Boolean(payload.stream), wants_file: wantsFile, tool: toolCall?.function.name || null, tool_result_seen: wrote, tool_results: messages.filter((message) => message.role === "tool").map((message) => message.content) });
      if (!payload.stream) { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: toolCall ? null : content, ...(toolCall ? { tool_calls: [toolCall] } : {}) }, finish_reason: toolCall ? "tool_calls" : "stop" }], usage: { prompt_tokens: 32, completion_tokens: 24 } })); return; }
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (slow) {
        response.write(`data: ${JSON.stringify({ id: "e2e-slow", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: "Slow probe is running. " }, finish_reason: null }] })}\n\n`);
        return setTimeout(() => { response.write(`data: ${JSON.stringify({ id: "e2e-slow", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\ndata: [DONE]\n\n`); response.end(); }, 5_000);
      }
      for (const chunk of [ { choices: [{ index: 0, delta: toolCall ? { tool_calls: [{ index: 0, ...toolCall }] } : { content }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: toolCall ? "tool_calls" : "stop" }], usage: { prompt_tokens: 32, completion_tokens: 24 } } ]) response.write(`data: ${JSON.stringify({ id: "e2e-response", object: "chat.completion.chunk", model, ...chunk })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve, reject) => { provider.once("error", reject); provider.listen(0, "127.0.0.1", resolve); });
  return `http://127.0.0.1:${provider.address().port}`;
}

async function verifyReopenedResult() {
  const sessionId = reopenEvidence.session_id;
  evidence.scope = `${packaged ? "Packaged" : "Source"} Electron reopening an already applied isolated fixture; no Provider registration, messages, generation, or apply requests`;
  evidence.session_id = sessionId;
  evidence.reopened_from = path.resolve(process.env.MY_MATE_GREETING_FILES_REOPEN);
  const before = await json(`${gateway}/api/sessions/${sessionId}`);
  assert.equal(before.task_checkpoint?.status, "completed");
  assert.equal(before.workspace_change_set?.status, "applied");
  await client.send("Page.navigate", { url: `${studio}/?nav=orchestrator&session=${encodeURIComponent(sessionId)}` });
  await wait(() => evaluate("document.querySelector('.task-header-title-row > .badge')?.textContent === 'Completed' && document.querySelector('.task-files-header-entry b')?.textContent === '1'"), "reopened completed Task");
  await wait(() => evaluate(`!!document.querySelector('.workspace-tree-project:not(.unassigned) .workspace-task-item[data-session-id="${sessionId}"]') && !document.body.innerText.includes('Loading models...') && !document.body.innerText.includes('Showing saved Tasks')`), "reopened sidebar and model inventory settled");
  await click('[data-action="review-task-results"], .task-files-header-entry[data-action="open-task-rail-tab"][data-tab="outputs"]');
  await wait(() => evaluate("document.querySelector('.task-output-status strong')?.textContent === 'Completed' && !document.querySelector('.task-output-review-bar')"), "Outputs agrees with the completed task");
  assert.equal(await evaluate(`!!document.querySelector('[data-task-title-status].is-running, .workspace-task-item[data-session-id="${sessionId}"] .is-running')`), false);
  await capture("07-reopened-completed");
  await click('.task-result-preview-action[data-action="open-artifact-preview"]');
  await wait(() => evaluate("document.querySelector('.artifact-markdown-preview')?.textContent.includes('GENERATED_PREVIEW_ACCEPTANCE_OK')"), "reopened saved content preview");
  await capture("08-reopened-preview");
  assert.equal(await readFile(path.join(workspace, "outputs/preview-report.md"), "utf8"), markdown);
  const after = await json(`${gateway}/api/sessions/${sessionId}`);
  assert.deepEqual(after.messages.map((message) => message.message_id), before.messages.map((message) => message.message_id), "Reopening must not append conversation messages");
  evidence.steps.push({ name: "reopened_applied_task_and_outputs_both_completed_one_file_preview_intact", ok: true });
  evidence.final_applied_session = { checkpoint_status: after.task_checkpoint.status, completion_contract_status: after.task_checkpoint.provider_state?.completion_contract?.status, change_set_status: after.workspace_change_set.status, unchanged_message_count: after.messages.length };
}

try {
  await Promise.all([mkdir(output, { recursive: true }), mkdir(profile, { recursive: true }), mkdir(workspace, { recursive: true })]);
  if (!reopenEvidence) await writeFile(path.join(profile, "workspace-projects.json"), JSON.stringify({ activeProjectId: "greeting-files-project", projects: [{ projectId: "greeting-files-project", capabilityId: "greeting-files-capability", rootPath: workspace, name: "Greeting Files E2E", outputRelativePath: "outputs", archived: false, createdAt: new Date().toISOString() }] }));
  const priorStartupLog = await readFile(path.join(profile, "logs/desktop-startup.log"), "utf8").catch(() => "");
  const env = { ...process.env, MY_MATE_DATA_DIR: path.join(profile, "runtime"), MY_MATE_STORAGE_BACKEND: "sqlite", MY_MATE_PROVIDER_SECRET_KEY: "greeting-files-e2e-private-fixture-secret-32", MY_MATE_DESKTOP_PORT_BASE: String(portBase), MY_MATE_DESKTOP_CDP_PORT: String(portBase + 3), MY_MATE_DESKTOP_DISABLE_GPU: "1", MY_MATE_DESKTOP_E2E_AUTO_APPROVE: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  const executable = process.env.MY_MATE_E2E_DESKTOP_EXECUTABLE || path.join(root, "apps/desktop/node_modules/electron/dist/electron.exe");
  const launchArgs = packaged ? [`--user-data-dir=${profile}`] : [path.join(root, "apps/desktop"), `--user-data-dir=${profile}`];
  desktop = spawn(executable, launchArgs, { cwd: root, env, windowsHide: process.env.MY_MATE_GREETING_FILES_APPLY !== "1", stdio: ["ignore", "pipe", "pipe"] });
  desktop.stdout.on("data", (chunk) => { desktopLog += String(chunk); }); desktop.stderr.on("data", (chunk) => { desktopLog += String(chunk); });
  desktop.once("error", (error) => { evidence.spawn_error = error.message; });
  await wait(async () => (await readFile(path.join(profile, "logs/desktop-startup.log"), "utf8")).slice(priorStartupLog.length).includes("studio-loaded"), "Electron startup settled", 100_000);
  await wait(async () => { const targets = await json(`http://127.0.0.1:${portBase + 3}/json/list`); return targets.find((target) => target.type === "page" && target.title === "My Mate Studio"); }, "isolated Electron Studio", 100_000);
  const target = (await json(`http://127.0.0.1:${portBase + 3}/json/list`)).find((item) => item.type === "page" && item.title === "My Mate Studio");
  client = connect(target.webSocketDebuggerUrl); await client.ready; await client.send("Page.enable"); await client.send("Page.bringToFront");
  evidence.desktop = await evaluate("(async()=>({userAgent:navigator.userAgent,bridge:!!window.myMateDesktop,services:await window.myMateDesktop.getServiceStatus()}))()");
  assert.equal(evidence.desktop.bridge, true);
  assert.ok(evidence.desktop.userAgent.includes("Electron/"));
  assert.ok(evidence.desktop.services.every((service) => service.managed && service.status === "ready"));
  if (reopenEvidence) await verifyReopenedResult();
  else {
  await fetch(`${gateway}/api/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspace_id: "default", name: "Default" }) });
  const providerUrl = await createProvider();
  await json(`${gateway}/api/registry/provider-connections`, { method: "POST", body: JSON.stringify({ connection_id: connectionId, name: "Greeting Files E2E", agent_runtime: "kimi", provider: "greeting-files-local", protocol: "openai-compatible", base_url: providerUrl, models: [model], default_model: model, max_input_tokens: 65536, max_output_tokens: 4096, max_tool_rounds: 4, api_key: "local-only-fixture-key", status: "active" }) });
  const verified = await json(`${gateway}/api/registry/provider-connections/${connectionId}/test`, { method: "POST" }); assert.equal(verified.verification.status, "verified");
  await client.send("Page.reload");
  await wait(() => evaluate(`!!document.querySelector('[data-action="select-conversation-model"][data-connection-id="${connectionId}"]')`), "fixture Provider in model picker");
  await click(".task-chat-model-picker > summary");
  await click(`[data-action="select-conversation-model"][data-connection-id="${connectionId}"][data-model="${model}"]`);
  await type('[aria-label="Task description"]', "hi");
  await click('[data-action="orchestrator-send-message"]');
  const sessionId = await wait(() => evaluate("new URL(location.href).searchParams.get('session')"), "new Session from UI"); evidence.session_id = sessionId;
  await wait(() => evaluate("document.body.innerText.includes('What would you like to work on?')"), "greeting reply");
  await wait(async () => { const detail = await json(`${gateway}/api/sessions/${sessionId}`); return detail.task_checkpoint?.status === "completed" && await evaluate("!document.querySelector('.orchestrator-message.streaming') && document.body.innerText.includes('What would you like to work on?')"); }, "greeting renderer settled");
  const greeting = await json(`${gateway}/api/sessions/${sessionId}`);
  assert.ok(!greeting.workspace_change_set, "Greeting must not create a Change Set");
  assert.equal(await evaluate("!!document.querySelector('.task-lifecycle, .task-decision-band')"), false, "Simple greeting must not show workflow or approval bands");
  assert.equal(await evaluate("!!document.querySelector('.task-guidance-panel, .conversation-execution-cards')"), false, "Simple greeting must not show a virtual workflow or Next Step panel");
  await capture("01-greeting"); evidence.steps.push({ name: "greeting_has_normal_reply_and_no_false_approval", ok: true });
  await type('[aria-label="Message My Mate"]', slowPrompt); await click('[data-action="orchestrator-send-message"]');
  await wait(() => evaluate("document.body.innerText.includes('Slow probe is running.') && !!document.querySelector('.orchestrator-message.streaming')"), "slow Provider running state");
  await capture("01b-running"); evidence.steps.push({ name: "slow_deterministic_provider_exposes_running_renderer_state", ok: true });
  await click('[data-action="interrupt-conversation"]');
  await click('.studio-dialog-footer button.primary');
  await wait(async () => (await json(`${gateway}/api/sessions/${sessionId}`)).task_checkpoint?.status === "resumable" && await evaluate("document.body.innerText.includes('Task paused and saved')"), "cancelled response checkpoint", 20_000);
  await capture("01c-cancelled"); evidence.steps.push({ name: "stop_control_persists_resumable_cancelled_response", ok: true });
  evidence.authorization_scope = "Sandbox write access is fixture setup; this scenario does not validate the user authorization dialog.";
  evidence.workspace_authorization = await evaluate(`(async()=>{const project=await window.myMateDesktop.workspace.get();return window.myMateDesktop.workspace.authorize({capabilityId:project.capabilityId,sessionId:${JSON.stringify(sessionId)},access:'sandbox-write',scope:'session',workspaceId:'default'});})()`);
  await type('[aria-label="Message My Mate"]', prompt); await click('[data-action="orchestrator-send-message"]');
  await wait(() => evaluate("!!document.querySelector('.task-files-header-entry')"), "Files header entry", 60_000);
  await wait(() => evaluate("!document.querySelector('.orchestrator-message.streaming')"), "generated report renderer settled");
  const report = await json(`${gateway}/api/sessions/${sessionId}`);
  evidence.final_session = { title: report.session?.title, intent: report.task_intent, workspace_change_set: report.workspace_change_set, checkpoint_status: report.task_checkpoint?.status, checkpoint_reason: report.task_checkpoint?.reason, latest_orchestrator_intent: report.session?.metadata?.latest_orchestrator_intent };
  assert.notEqual(report.session?.title?.toLowerCase(), "hi", "First substantive goal must replace greeting title");
  assert.equal(await evaluate("!!document.querySelector('.task-decision-band')"), false, "Generated report must not duplicate approval banners");
  assert.equal(await evaluate("document.querySelector('.task-header-title-row > .badge')?.textContent"), "Changes ready to apply");
  assert.equal(await evaluate("/repeatedly returned explanatory text|retry file generation/i.test(document.body.innerText)"), false, "Verified generated file must not be reported as missing or incomplete");
  assert.notEqual(report.task_checkpoint?.reason, "completion_contract_incomplete", "Verified file delivery must not fail its completion contract");
  assert.equal(report.workspace_change_set?.changes?.length, 1, "One requested file must produce one workspace change");
  const pendingChangeSets = (await json(`${gateway}/api/runtime/workspace-change-sets?status=pending`)).items.filter((item) => item.session_id === sessionId);
  evidence.pending_change_set_ids = pendingChangeSets.map((item) => item.change_set_id);
  assert.equal(pendingChangeSets.length, 1, "One deliverable must not be staged into duplicate Change Sets");
  assert.equal(await evaluate("document.querySelector('.task-files-header-entry b')?.textContent"), "1", "Files badge must count the generated file once");
  await capture("02-generated-files-entry");
  await click('[data-action="review-task-results"], .task-files-header-entry[data-action="open-task-rail-tab"][data-tab="outputs"]');
  evidence.preview_action = await evaluate("document.querySelector('.task-result-preview-action[data-action=\"open-workspace-file-preview\"], .task-result-preview-action[data-action=\"open-artifact-preview\"]')?.dataset.action");
  assert.ok(["open-workspace-file-preview", "open-artifact-preview"].includes(evidence.preview_action), "A real generated file preview control must be available");
  await click(`.task-result-preview-action[data-action="${evidence.preview_action}"]`);
  await wait(() => evaluate("document.querySelector('.artifact-markdown-preview')?.textContent.includes('GENERATED_PREVIEW_ACCEPTANCE_OK')"), "rendered Markdown result");
  if (evidence.preview_action === "open-workspace-file-preview") assert.equal(await evaluate("document.querySelector('.artifact-preview-footer')?.textContent.includes('Generated snapshot')"), true);
  await capture("03-markdown-preview"); evidence.steps.push({ name: "substantive_goal_promoted_and_files_preview_renders_generated_content", ok: true });
  await client.send("Emulation.setDeviceMetricsOverride", { width: 900, height: 900, deviceScaleFactor: 1.25, mobile: false });
  await wait(() => evaluate("!!document.querySelector('[aria-label=\"Message My Mate\"]') && !!document.querySelector('.artifact-markdown-preview')"), "900px 125% composer and preview");
  await capture("03b-narrow-125-preview"); evidence.steps.push({ name: "900px_125percent_composer_and_preview_usable", ok: true });
  await click('.artifact-preview-modal [data-action="close-artifact-preview"]');
  await wait(() => evaluate("!document.querySelector('.artifact-preview-modal') && document.body.innerText.includes('Review & save')"), "review remains available after closing preview");
  if (process.env.MY_MATE_GREETING_FILES_APPLY === "1") {
    await click('.task-output-review-bar [data-action="review-task-workspace-change"]');
    await wait(() => evaluate("!!document.querySelector('.workspace-change-review') && document.querySelector('.workspace-change-review')?.textContent.includes('preview-report.md')"), "real workspace diff review");
    await capture("04-review-before-save");
    await click('.workspace-change-review [data-action="apply-workspace-change"]');
    console.log(JSON.stringify({ awaiting_native_apply_confirmation: true, workspace, session_id: sessionId }));
    const applied = await wait(async () => { const detail = await json(`${gateway}/api/sessions/${sessionId}`); return detail.workspace_change_set?.status === "applied" && detail.task_checkpoint?.status === "completed" ? detail : null; }, "native confirmed workspace apply and completed task", 180_000);
    assert.equal(await readFile(path.join(workspace, "outputs/preview-report.md"), "utf8"), markdown, "The reviewed contents must be saved to the isolated source workspace");
    assert.equal(applied.task_checkpoint?.status, "completed", "Saving the sole requested file must complete the task");
    await wait(() => evaluate("!document.querySelector('.workspace-change-review') && document.querySelector('.task-files-header-entry b')?.textContent === '1'"), "saved task and unique Files entry");
    await wait(() => evaluate("document.querySelector('.task-header-title-row > .badge')?.textContent === 'Completed' && !document.querySelector('.task-output-review-bar')"), "saved task rendered as completed without another review request");
    await wait(() => evaluate(`!document.querySelector('[data-task-title-status].is-running, .workspace-task-item[data-session-id="${sessionId}"] .is-running') && !document.querySelector('.orchestrator-message.streaming')`), "completed task has no running spinner");
    assert.equal((applied.pending_human_inputs || []).length, 0, "Saved task must not leave an unanswered input request");
    assert.equal((applied.pending_approvals || []).length, 0, "Saved task must not leave a pending approval");
    await capture("05-file-saved");
    await click('[data-action="review-task-results"], .task-files-header-entry[data-action="open-task-rail-tab"][data-tab="outputs"]');
    await click('.task-result-preview-action[data-action="open-artifact-preview"], .task-result-preview-action[data-action="open-workspace-file-preview"]');
    await wait(() => evaluate("document.querySelector('.artifact-markdown-preview')?.textContent.includes('GENERATED_PREVIEW_ACCEPTANCE_OK')"), "saved result remains previewable");
    await capture("06-saved-file-preview");
    evidence.steps.push({ name: "native_review_and_apply_saved_one_file_and_preview_survives", ok: true });
    evidence.final_applied_session = { checkpoint_status: applied.task_checkpoint.status, change_set_status: applied.workspace_change_set.status, file_path: path.join(workspace, "outputs/preview-report.md") };
  }
  if (await evaluate("!!document.querySelector('.artifact-preview-modal')")) {
    await click('.artifact-preview-modal [data-action="close-artifact-preview"]');
    await wait(() => evaluate("!document.querySelector('.artifact-preview-modal')"), "saved preview closed before failure probe");
  }
  await click('[data-action="new-task"]');
  await wait(() => evaluate("Boolean(document.querySelector('[aria-label=\"Task description\"]'))"), "new task composer");
  await type('[aria-label="Task description"]', failurePrompt); await click('[data-action="orchestrator-send-message"]');
  const failedSessionId = await wait(() => evaluate(`(() => { const id=new URL(location.href).searchParams.get('session'); return id && id !== ${JSON.stringify(sessionId)} ? id : null; })()`), "failed session route");
  const failed = await wait(async () => { const detail = await json(`${gateway}/api/sessions/${failedSessionId}`); return detail.task_checkpoint?.status === "failed" ? detail : null; }, "Provider failure checkpoint", 45_000);
  await wait(() => evaluate(`document.body.innerText.includes('deterministic fixture outage') && document.querySelector('.task-header-title-row > .badge')?.textContent === 'Failed' && document.querySelector('.workspace-task-item[data-session-id="${failedSessionId}"] small')?.textContent === 'Failed' && !document.querySelector('.task-header-title-row [data-task-title-status].is-running') && !document.querySelector('.workspace-task-item[data-session-id="${failedSessionId}"] .is-running') && !!document.querySelector('[aria-label="Message My Mate"]') && !!document.querySelector('[data-action="orchestrator-send-message"]')`), "failed UI status and recovery action");
  await capture("03c-failed-retry"); evidence.failed_session = { session_id: failedSessionId, checkpoint_status: failed.task_checkpoint.status, error: failed.task_checkpoint.last_error_message || failed.task_checkpoint.reason }; evidence.steps.push({ name: "provider_422_creates_failed_checkpoint_and_visible_retry_composer", ok: true });
  }
  evidence.ok = true;
} catch (error) {
  evidence.error = error.stack || String(error);
  if (client) { evidence.body_text = await evaluate("document.body.innerText").catch(() => ""); await capture("99-failure").catch(() => null); }
  process.exitCode = 1;
} finally {
  client?.close();
  if (desktop?.pid && desktop.exitCode === null) await new Promise((resolve) => { const stop = spawn("taskkill", ["/PID", String(desktop.pid), "/T", "/F"], { windowsHide: true }); stop.once("close", resolve); stop.once("error", resolve); });
  if (provider) { provider.closeAllConnections(); await new Promise((resolve) => provider.close(resolve)); }
  evidence.startup_log = await readFile(path.join(profile, "logs/desktop-startup.log"), "utf8").catch(() => "");
  await writeFile(path.join(output, "desktop.log"), desktopLog);
  await writeFile(path.join(output, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify({ ok: evidence.ok, evidence: path.join(output, "evidence.json"), error: evidence.error }, null, 2));
}
