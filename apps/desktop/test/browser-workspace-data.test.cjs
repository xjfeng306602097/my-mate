const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { BrowserWorkspaceData } = require('../src/browser-workspace-data.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-data-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cleared = [];
  const session = Object.assign(new EventEmitter(), { clearStorageData: async options => cleared.push(options), clearCache: async () => {}, cookies: { get: async () => [{ domain: '.example.com', name: 'login' }] } });
  const data = new BrowserWorkspaceData({ userDataPath: root, session: { fromPartition: () => session }, dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [path.join(root, 'chosen.txt')] }) } });
  return { data, root, session, cleared };
}

test('task recovery survives a new host, retains selection, and explicit close removes recovery', t => {
  const { data, root } = fixture(t);
  data.remember('task-a', 'browser-a', { kind: 'browser', partition: 'persist:task-a', tabs: [{ url: 'https://example.com/a?token=secret' }, { url: 'https://example.com/b' }], active_index: 1, zoom: 1.2 });
  const restarted = new BrowserWorkspaceData({ userDataPath: root });
  const recovered = restarted.recovery('task-a');
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].active_index, 1);
  assert.equal(recovered[0].tabs[0].url, 'https://example.com/a');
  assert.deepEqual(restarted.recovery('task-b'), []);
  restarted.forget('task-a', 'browser-a');
  assert.deepEqual(new BrowserWorkspaceData({ userDataPath: root }).recovery('task-a'), []);
});

test('recovery disk errors remain visible without interrupting page ownership or close cleanup', async t => {
  const { data, session } = fixture(t);
  data.save = () => { throw new Error('disk full'); };
  const page = new EventEmitter();
  data.track('task-a', 'persist:task-a', session, page);
  assert.equal(data.pages.get(page), 'task-a');
  data.remember('task-a', 'page-a', { tabs: [{ url: 'https://example.com' }] });
  data.forget('task-a', 'page-a');
  assert.equal(data.recovery('task-a').length, 0);
  assert.equal((await data.profile('task-a')).error, 'disk full');
  page.emit('destroyed');
  assert.equal(data.pages.has(page), false);
});

test('recovery maps the selected tab past filtered blank and invalid URLs', t => {
  const { data, root } = fixture(t);
  data.remember('task-a', 'browser-a', { tabs: [
    { url: 'https://example.com/a' }, { url: 'about:blank' },
    { url: 'https://example.com/b' }, { url: 'https://example.com/c' },
  ], active_index: 2 });
  const recovered = new BrowserWorkspaceData({ userDataPath: root }).recovery('task-a')[0];
  assert.equal(recovered.tabs[recovered.active_index].url, 'https://example.com/b');
});

test('site clearing keeps other origins, task clearing covers every registered profile', async t => {
  const { data, session, cleared } = fixture(t);
  data.track('task-a', 'persist:task-a', session, { id: 4 });
  data.track('task-a', 'persist:preview-a', session, { id: 5 });
  await data.clear('task-a', 'https://example.com/page');
  assert.equal(cleared.length, 2);
  assert.ok(cleared.every(value => value.origin === 'https://example.com'));
  assert.equal((await data.profile('task-a')).sites[0], 'example.com');
  await data.clear('task-a');
  assert.ok(cleared.slice(2).every(value => !value.origin));
  assert.deepEqual(await data.profile('task-b'), { retain: true, profiles: 0, sites: [], recovery_count: 0, downloads: [] });
});

test('clear-on-exit is persisted and applied to offline profiles at startup', async t => {
  const { data, root, session, cleared } = fixture(t);
  data.track('task-a', 'persist:task-a', session, { id: 1 });
  data.setRetention('task-a', false);
  const restarted = new BrowserWorkspaceData({ userDataPath: root, session: { fromPartition: () => session } });
  await restarted.clearEphemeral();
  assert.equal((await restarted.profile('task-a')).retain, false);
  assert.equal(cleared.length, 1);
});

test('locked crash profiles leave a visible recoverable block without preventing startup or other tasks', async t => {
  const { data, root } = fixture(t);
  data.externalProfile('task-a', 'chrome');
  data.setRetention('task-a', false);
  const restarted = new BrowserWorkspaceData({ userDataPath: root, stopExternalProfile: async () => { throw new Error('dedicated profile is locked'); } });
  await restarted.clearEphemeral();
  assert.match((await restarted.profile('task-a')).error, /locked/);
  assert.throws(() => restarted.recovery('task-a'), { code: 'browser_data_cleanup_pending' });
  restarted.assertReady('task-b');
  assert.throws(() => new BrowserWorkspaceData({ userDataPath: root }).assertReady('task-a'), { code: 'browser_data_cleanup_pending' });
  restarted.stopExternalProfile = async () => {};
  await restarted.clear('task-a');
  restarted.assertReady('task-a');
  assert.equal((await restarted.profile('task-a')).error, undefined);
});

test('destructive cleanup drains pending browser creation and fences new opens and restores', async t => {
  const { data } = fixture(t);
  const { BrowserCapabilityHost } = require('../src/browser-capability.cjs');
  const { createBrowserWorkspaceActions } = require('../src/browser-workspace-actions.cjs');
  const host = new BrowserCapabilityHost({ workspaceData: data });
  let release, closed = 0;
  host.createIsolatedProfile = async () => { await new Promise(resolve => { release = resolve; }); return { id: 'pending', ownerSessionId: 'task-a', mode: 'isolated' }; };
  host.close = async browser => { closed += 1; host.sessions.delete(browser.id); };
  data.remember('task-a', 'saved', { kind: 'browser', tabs: [{ url: 'https://example.com' }] });
  const manage = createBrowserWorkspaceActions({ data, host, dialog: { showMessageBox: async () => ({ response: 1 }) } });
  const restore = manage('task-a', 'workspace-a', 'restore');
  const rejected = assert.rejects(restore, { code: 'browser_data_cleanup_in_progress' });
  await new Promise(resolve => setImmediate(resolve));
  let cleaned = false;
  const clearing = manage('task-a', 'workspace-a', 'clear-task').then(() => { cleaned = true; });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(host.execute({ sessionId: 'task-a', capabilityId: 'browser_navigate', arguments: { url: 'https://example.com' } }), { code: 'browser_data_cleanup_in_progress' });
  assert.equal(cleaned, false);
  release();
  await rejected;
  await clearing;
  assert.equal(closed, 1);
  assert.equal(host.sessions.size, 0);
  assert.deepEqual(data.recovery('task-a'), []);
  data.assertReady('task-a');
});

test('cleanup waits for the complete multi-tab restore without reopening windows or resurrecting recovery', async t => {
  for (const action of ['clear-task', 'clear-site']) {
    const { data } = fixture(t);
    const { BrowserCapabilityHost } = require('../src/browser-capability.cjs');
    const { createBrowserWorkspaceActions } = require('../src/browser-workspace-actions.cjs');
    const windows = [];
    const host = new BrowserCapabilityHost({ workspaceData: data });
    host.createBrowserWindow = () => {
      const contents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {} });
      const window = { webContents: contents, isDestroyed: () => window.destroyed, destroy() { window.destroyed = true; } };
      windows.push(window);
      return window;
    };
    host.createIsolatedProfile = async () => {
      const window = host.createBrowserWindow();
      return { id: 'restored', ownerSessionId: 'task-a', mode: 'isolated', window, webContents: window.webContents,
        tabs: [{ id: 'main', window, webContents: window.webContents }], activeTabId: 'main', sites: new Set() };
    };
    let release;
    host.navigateSession = async () => { if (!release) await new Promise(resolve => { release = resolve; }); };
    host.switchTab = async (browser, id) => { browser.activeTabId = id; };
    host.state = async () => ({});
    data.remember('task-a', 'saved', { kind: 'browser', tabs: [{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }] });
    const manage = createBrowserWorkspaceActions({ data, host, dialog: { showMessageBox: async () => ({ response: 1 }) } });
    const restore = manage('task-a', 'workspace-a', 'restore');
    const outcome = restore.then(() => null, error => error);
    while (!release) await new Promise(resolve => setImmediate(resolve));
    let cleaned = false;
    const clearing = manage('task-a', 'workspace-a', action, 'https://example.com').then(() => { cleaned = true; });
    await new Promise(resolve => setImmediate(resolve));
    const completedBeforeRestoreDrained = cleaned;
    release();
    const failure = await outcome;
    await clearing;
    assert.equal(completedBeforeRestoreDrained, false);
    assert.equal(failure?.code, 'browser_data_cleanup_in_progress');
    assert.equal(windows.length, 1);
    assert.equal(windows.filter(window => !window.destroyed).length, 0);
    assert.equal(host.sessions.size, 0);
    const restored = data.recovery('task-a');
    assert.equal(restored.some(snapshot => snapshot.id === 'restored'), false);
    if (action === 'clear-task') assert.deepEqual(restored, []);
  }
});

test('installed browsers keep task profiles separate and clearing one keeps its neighbor', async t => {
  const { data } = fixture(t);
  const first = data.externalProfile('task-a', 'chrome');
  const neighbor = data.externalProfile('task-b', 'chrome');
  assert.notEqual(first, neighbor);
  fs.mkdirSync(first, { recursive: true });
  fs.mkdirSync(neighbor, { recursive: true });
  fs.writeFileSync(path.join(first, 'Cookies'), 'task a');
  fs.writeFileSync(path.join(neighbor, 'Cookies'), 'task b');
  await data.clear('task-a');
  assert.equal(fs.existsSync(first), false);
  assert.equal(fs.readFileSync(path.join(neighbor, 'Cookies'), 'utf8'), 'task b');
});

test('site clearing opens saved external profiles even when no task browser is running', async t => {
  const { data } = fixture(t);
  data.externalProfile('task-a', 'chrome');
  data.externalProfile('task-a', 'edge');
  data.externalProfile('task-b', 'chrome');
  const calls = [];
  const host = { sessions: new Map(), clearExternalSiteData: async (...args) => calls.push(args), listSessions: () => [] };
  const { createBrowserWorkspaceActions } = require('../src/browser-workspace-actions.cjs');
  const manage = createBrowserWorkspaceActions({ data, host, dialog: { showMessageBox: async () => ({ response: 1 }) } });
  await manage('task-a', 'workspace-a', 'clear-site', 'https://example.com/page');
  assert.deepEqual(calls, [['task-a', 'chrome', 'https://example.com'], ['task-a', 'edge', 'https://example.com']]);
});

test('external profile clearing failure reaches the caller instead of reporting success', async t => {
  const { data } = fixture(t);
  data.externalProfile('task-a', 'chrome');
  const host = { sessions: new Map(), clearExternalSiteData: async () => { throw new Error('profile is locked'); }, listSessions: () => [] };
  const { createBrowserWorkspaceActions } = require('../src/browser-workspace-actions.cjs');
  const manage = createBrowserWorkspaceActions({ data, host, dialog: { showMessageBox: async () => ({ response: 1 }) } });
  await assert.rejects(manage('task-a', 'workspace-a', 'clear-site', 'https://example.com'), /profile is locked/);
});

test('downloads belong to the actual page task and report progress, completion and cancellation', t => {
  const { data, session } = fixture(t);
  const page = { id: 11 };
  data.track('task-a', 'persist:task-a', session, page);
  const item = Object.assign(new EventEmitter(), { getFilename: () => 'report.csv', getTotalBytes: () => 100, getReceivedBytes: () => 50, setSaveDialogOptions: options => { item.dialog = options; } });
  const event = { preventDefault() { this.prevented = true; } };
  session.emit('will-download', event, item, page);
  assert.equal(event.prevented, undefined);
  item.emit('updated', {}, 'progressing');
  assert.equal(data.downloads('task-a')[0].received_bytes, 50);
  assert.deepEqual(data.downloads('task-b'), []);
  item.emit('done', {}, 'cancelled');
  assert.equal(data.downloads('task-a')[0].state, 'cancelled');
  const unknown = { preventDefault() { this.prevented = true; } };
  session.emit('will-download', unknown, item, { id: 12 });
  assert.equal(unknown.prevented, true);
});

test('upload uses only explicitly selected files and rechecks control and element after the chooser', async t => {
  const { data, root } = fixture(t);
  fs.writeFileSync(path.join(root, 'chosen.txt'), 'approved');
  const calls = [];
  const entry = { backendNodeId: 32, sessionId: 'frame' };
  const automation = { requireRef: () => entry, callOn: async () => ({ file: true, multiple: false }), send: async (...args) => calls.push(args) };
  let active = true;
  const check = () => { if (!active) throw Object.assign(new Error('paused'), { code: 'browser_paused_for_user' }); };
  assert.equal((await data.upload(automation, '@e1', check)).file_count, 1);
  assert.equal(calls[0][0], 'DOM.setFileInputFiles');
  data.dialog.showOpenDialog = async () => { active = false; return { canceled: false, filePaths: [path.join(root, 'chosen.txt')] }; };
  await assert.rejects(data.upload(automation, '@e1', check), { code: 'browser_paused_for_user' });
  assert.equal(calls.length, 1);
});
