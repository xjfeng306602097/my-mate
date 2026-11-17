const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { app, BrowserWindow, WebContentsView, session } = require("electron");
const { BrowserCapabilityHost } = require("../src/browser-capability.cjs");
const { PreviewSurfaceHost } = require("../src/preview-surface-host.cjs");

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-preview-smoke-"));
const output = path.resolve(process.env.MY_MATE_PREVIEW_SMOKE_OUTPUT || "../../output/browser-preview-diagnosis-20261020/electron-smoke");
app.setPath("userData", profile);
const evidence = { scope: "isolated Electron embedded Preview integration", approval_mode: "fixture-only", real_provider: false, production_desktop: false, ok: false };
const identity = { previewSessionId: "preview_smoke001", taskId: "session-smoke001", workspaceCapabilityId: "capability-smoke001" };
let server;
let parent;
let previews;
let browser;

app.whenReady().then(async () => {
  try {
    server = http.createServer((request, response) => {
      if (request.url === "/broken") { response.destroy(); return; }
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<!doctype html><title>Embedded Browser Use</title><main style="font:24px system-ui;padding:30px">
        <h1>Embedded Browser Use</h1><input aria-label="Task title" placeholder="Task title"><button id="create-task">Create task</button><p id="result"></p>
        <section aria-label="Kanban board" style="display:flex;gap:24px;margin-top:24px">
          <div id="todo" role="listbox" aria-label="To do column" style="min-width:220px;min-height:120px;border:1px dashed #999;padding:8px">
            <button id="draft-card" draggable="true" aria-label="Draft card" style="display:block;margin-top:8px">Draft card</button>
          </div>
          <div id="done" role="listbox" aria-label="Done column" style="min-width:220px;min-height:120px;border:1px dashed #999;padding:8px"></div>
        </section>
        <p id="drag-result">Not dragged</p>
        <script>const result=document.querySelector('#result');result.textContent=localStorage.getItem('task')||'Ready';
        document.querySelector('#create-task').onclick=()=>{result.textContent=document.querySelector('input').value;localStorage.setItem('task',result.textContent);console.log('Task created');fetch('/broken').catch(()=>{});};
        const card=document.querySelector('#draft-card');const done=document.querySelector('#done');
        card.addEventListener('dragstart',(event)=>{event.dataTransfer.setData('text/plain','Draft card');event.dataTransfer.effectAllowed='move';});
        done.addEventListener('dragover',(event)=>event.preventDefault());
        done.addEventListener('drop',(event)=>{event.preventDefault();done.append(card);document.querySelector('#drag-result').textContent='Draft card moved';});</script></main>`);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    parent = new BrowserWindow({ show: true, title: "My Mate Browser Use regression", width: 1024, height: 768, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    await parent.loadURL("about:blank");
    parent.webContents.setZoomFactor(0.83);
    browser = new BrowserCapabilityHost({
      app, BrowserWindow, session, getParentWindow: () => parent,
      // This fixture never connects to a user's browser or task data.
      dialog: { showMessageBox: async () => ({ response: 0 }) },
      ensureLocalPreview: async () => {
        if (!previews.livePreviewSessionIds().includes(identity.previewSessionId)) {
          await previews.create({ ...identity, allowedOrigin: origin, url: origin });
        }
      },
    });
    previews = new PreviewSurfaceHost({
      WebContentsView, session, getParentWindow: () => parent, evidenceRoot: output,
      onRegister: (preview) => browser.registerLocalPreview(preview),
      onUnregister: (preview) => browser.unregisterLocalPreview(preview.previewSessionId, preview.ownerSessionId),
    });
    const run = (capabilityId, args = {}) => browser.execute({ sessionId: identity.taskId, capabilityId, arguments: { preview_session_id: identity.previewSessionId, ...args } });
    assert.equal(browser.sessions.size, 0);
    await run("browser_navigate", { url: origin });
    evidence.on_demand_registration = browser.sessions.has(identity.previewSessionId);
    const mounted = previews.mount({ ...identity, bounds: { x: 0, y: 0, width: 1000, height: 740 } });
    assert.equal(mounted.mounted, true);
    let snapshot = await run("browser_snapshot");
    const field = snapshot.interactive.find((item) => item.label === "Task title");
    assert.ok(field);
    await run("browser_type", { ref: field.ref, text: "Browser Use verified" });
    snapshot = await run("browser_snapshot");
    const button = snapshot.interactive.find((item) => item.label === "Create task");
    assert.ok(button);
    await run("browser_click", { ref: button.ref });
    snapshot = await run("browser_snapshot");
    assert.match(snapshot.text, /Browser Use verified/u);
    evidence.interaction = snapshot.text;
    evidence.console = await run("browser_console");
    assert.ok(evidence.console.items.some((item) => item.message === "Task created"));
    evidence.network = await run("browser_network_failures");
    assert.ok(evidence.network.items.length > 0);
    snapshot = await run("browser_snapshot");
    const card = snapshot.interactive.find((item) => item.label === "Draft card");
    const doneColumn = snapshot.interactive.find((item) => item.label === "Done column");
    assert.ok(card && doneColumn, "drag source and drop target must be addressable from the snapshot");
    const dragged = await run("browser_drag", { from_ref: card.ref, to_ref: doneColumn.ref });
    assert.match(dragged.snapshot.text, /Draft card moved/u, "the page must observe a real HTML5 drag and drop");
    assert.equal(dragged.interaction_method, "input");
    assert.equal(dragged.dragged_from_ref, card.ref);
    assert.equal(dragged.dragged_to_ref, doneColumn.ref);
    evidence.drag = { method: dragged.interaction_method, from: card.ref, to: doneColumn.ref, text: "Draft card moved" };
    evidence.screenshot = await run("browser_screenshot");
    assert.ok(evidence.screenshot.size_bytes > 0);
    const transported = browser.readScreenshotEvidence(identity.taskId, evidence.screenshot);
    assert.equal(Buffer.from(transported.data, "base64").length, evidence.screenshot.size_bytes);
    evidence.screenshot_transport_verified = true;
    const screenshotName = evidence.screenshot.evidence_reference.split("/").pop();
    fs.mkdirSync(output, { recursive: true });
    fs.copyFileSync(path.join(profile, "browser-evidence", identity.taskId, screenshotName), path.join(output, "embedded-browser.png"));
    evidence.viewport = await run("browser_set_viewport", { mode: "mobile" });
    assert.equal(evidence.viewport.viewport, "mobile");
    await run("browser_reload");
    snapshot = await run("browser_snapshot");
    assert.match(snapshot.text, /Browser Use verified/u);
    evidence.reload_persisted = true;
    await assert.rejects(browser.execute({ sessionId: "session-foreign", capabilityId: "browser_snapshot", arguments: { preview_session_id: identity.previewSessionId } }), (error) => error.code === "browser_session_not_found");
    await assert.rejects(run("browser_navigate", { url: "http://127.0.0.1:6372/" }), (error) => error.code === "browser_url_private");
    evidence.ownership_and_origin_enforced = true;
    await run("browser_close");
    assert.equal(browser.sessions.size, 0);
    assert.equal(previews.livePreviewSessionIds().length, 0);
    evidence.ok = true;
  } catch (error) {
    evidence.error = { code: error.code, message: error.message, stack: error.stack };
  } finally {
    await previews?.closeAll();
    await browser?.closeAll();
    parent?.destroy();
    if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
    fs.mkdirSync(output, { recursive: true });
    fs.writeFileSync(path.join(output, "result.json"), `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(JSON.stringify({ ok: evidence.ok, error: evidence.error, output }));
    app.exit(evidence.ok ? 0 : 1);
  }
});
