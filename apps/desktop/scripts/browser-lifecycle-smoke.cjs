const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, session, BrowserWindow, WebContentsView } = require('electron');
const { BrowserWorkspaceData } = require('../src/browser-workspace-data.cjs');
const { BrowserCapabilityHost } = require('../src/browser-capability.cjs');
const { PreviewSurfaceHost } = require('../src/preview-surface-host.cjs');
const { createBrowserWorkspaceActions } = require('../src/browser-workspace-actions.cjs');

app.setPath('userData', process.env.MY_MATE_BROWSER_LIFECYCLE_PROFILE);
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const phase = process.env.MY_MATE_BROWSER_LIFECYCLE_PHASE;
  const origin = process.env.MY_MATE_BROWSER_LIFECYCLE_ORIGIN;
  const authOrigin = process.env.MY_MATE_BROWSER_LIFECYCLE_AUTH;
  const taskId = 'lifecycle-task';
  const workspaceCapabilityId = 'lifecycle-workspace';
  const output = process.env.MY_MATE_BROWSER_LIFECYCLE_OUTPUT;
  const chosen = path.join(output, 'chosen.txt');
  const download = path.join(output, 'download.txt');
  const data = new BrowserWorkspaceData({ userDataPath: app.getPath('userData'), session, dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [chosen] }) } });
  await data.clearEphemeral();
  const host = new BrowserCapabilityHost({ app, session, BrowserWindow, WebContentsView, workspaceData: data, dialog: { showMessageBox: async () => ({ response: 0 }) } });
  const previews = new PreviewSurfaceHost({ session, WebContentsView, workspaceData: data, onRegister: value => host.registerLocalPreview(value), onUnregister: value => host.unregisterLocalPreview(value.previewSessionId, value.ownerSessionId) });
  const manage = createBrowserWorkspaceActions({ data, host, previews, dialog: { showMessageBox: async () => ({ response: 1 }) } });
  try {
    if (phase === 'seed') {
      fs.writeFileSync(chosen, 'explicitly chosen file');
      const state = await previews.create({ taskId, workspaceCapabilityId, url: origin, allowedOrigin: origin, allowedOrigins: [origin, authOrigin] });
      const request = { taskId, workspaceCapabilityId, previewSessionId: state.preview_session_id };
      const browser = previews.requireOwned(request);
      await previews.navigate({ ...request, url: `${authOrigin}/authorize` });
      assert.match(browser.webContents.getURL(), /callback$/);
      assert.equal((await browser.session.cookies.get({ name: 'oauth-fixture' }))[0].value, 'retained');
      await browser.session.cookies.set({ url: origin, name: 'login', value: 'retained', expirationDate: Date.now() / 1000 + 3600 });
      await browser.webContents.executeJavaScript('localStorage.setItem("persistent", "retained")');
      const snapshot = await host.execute({ sessionId: taskId, capabilityId: 'browser_snapshot', arguments: { preview_session_id: state.preview_session_id } });
      const input = snapshot.interactive.find(item => item.name.includes('Upload'));
      assert.ok(input, JSON.stringify(snapshot.interactive));
      const uploaded = await host.execute({ sessionId: taskId, capabilityId: 'browser_upload_file', arguments: { preview_session_id: state.preview_session_id, ref: input.ref } });
      assert.equal(uploaded.file_count, 1);
      assert.equal(await browser.webContents.executeJavaScript('document.querySelector("input").files[0].name'), 'chosen.txt');
      const complete = new Promise((resolve, reject) => {
        browser.session.once('will-download', (_event, item) => { item.setSavePath(download); item.once('done', (_event, status) => status === 'completed' ? resolve() : reject(new Error(status))); });
      });
      browser.webContents.downloadURL(`${origin}/download`);
      await complete;
      assert.equal(fs.readFileSync(download, 'utf8'), 'browser download bytes');
      assert.equal(data.downloads(taskId)[0].state, 'completed');
      await previews.newTab({ ...request, url: `${origin}/second` });
      previews.setZoom({ ...request, zoomFactor: 1.2 });
      await browser.session.cookies.flushStore();
      assert.equal(data.recovery(taskId)[0].tabs.length, 2);
    } else {
      const saved = data.recovery(taskId);
      assert.equal(saved.length, 1);
      assert.equal(saved[0].tabs.length, 2);
      const restored = await manage(taskId, workspaceCapabilityId, 'restore');
      assert.equal(restored.sessions.length, 1);
      assert.equal(restored.sessions[0].paused, true);
      const native = [...previews.surfaces.values()][0];
      assert.equal(native.tabs.length, 2);
      assert.match(native.webContents.getURL(), /second$/);
      assert.equal(native.webContents.getZoomFactor(), 1.2);
      assert.equal((await native.session.cookies.get({ name: 'login' }))[0].value, 'retained');
      assert.equal(await native.webContents.executeJavaScript('localStorage.getItem("persistent")'), 'retained');
      await assert.rejects(host.execute({ sessionId: taskId, capabilityId: 'browser_reload', arguments: { preview_session_id: native.previewSessionId } }), { code: 'browser_paused_for_user' });
      await manage(taskId, workspaceCapabilityId, 'clear-task');
      assert.equal((await native.session.cookies.get({ name: 'login' })).length, 0);
      assert.equal(data.recovery(taskId).length, 0);
    }
    fs.writeFileSync(path.join(output, `${phase}.json`), JSON.stringify({ ok: true, phase, real_chromium: true, model_calls: 0, upload_dialog: 'deterministic user selection fixture', download_dialog: 'explicit test save path', full_app_restart: phase !== 'seed' }, null, 2));
  } finally {
    data.suspended = true;
    await previews.closeAll();
    await host.closeAll();
  }
}).then(() => app.exit(0), failure => { console.error(failure); app.exit(1); });
