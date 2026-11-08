const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { app, session, BrowserWindow } = require('electron');
const { BrowserWorkspaceData } = require('../src/browser-workspace-data.cjs');
const { BrowserCapabilityHost, findBrowserExecutable } = require('../src/browser-capability.cjs');
const { stopBrowserProfileProcesses } = require('../src/browser-profile-process.cjs');
const { createBrowserWorkspaceActions } = require('../src/browser-workspace-actions.cjs');

const output = process.env.MY_MATE_BROWSER_PROFILE_OUTPUT;
if (!output || !path.isAbsolute(output)) throw new Error('Set an absolute MY_MATE_BROWSER_PROFILE_OUTPUT directory.');
app.setPath('userData', path.join(output, 'profile'));
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const data = new BrowserWorkspaceData({ userDataPath: app.getPath('userData'), session });
  const server = http.createServer((request, response) => {
    if (request.url === '/redirect') { response.writeHead(302, { Location: '/final' }); response.end(); return; }
    response.end('<!doctype html><title>Recovery URL fixture</title><p>Navigation fixture</p>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const host = new BrowserCapabilityHost({ app, session, BrowserWindow, workspaceData: data,
    onSessionChange: browser => {
      if (!host.sessions.has(browser.id)) return;
      data.remember(browser.ownerSessionId, browser.id, { mode: browser.mode, tabs: browser.tabs.map(tab => ({ url: tab.url })), active_index: browser.tabs.findIndex(tab => tab.id === browser.activeTabId) });
    },
  });
  const results = [];
  try {
    const open = async (owner, mode) => {
      const browser = await host.createUserBrowser(owner, mode, 'about:blank', { maintenance: true });
      host.sessions.set(browser.id, browser);
      return { browser, automation: await host.ensureAutomation(browser) };
    };
    const read = automation => automation.send('Network.getCookies', { urls: ['https://profile.fixture.invalid', 'https://neighbor.fixture.invalid'] });
    for (const mode of ['chrome', 'edge']) {
      const first = await open('profile-a', mode);
      const neighbor = await open('profile-b', mode);
      await host.navigateSession(first.browser, `${origin}/start`);
      await host.navigateSession(first.browser, `${origin}/redirect`);
      await host.state(first.browser);
      assert.equal(first.browser.tabs[0].url, `${origin}/final`);
      await first.automation.evaluate("history.pushState({}, '', '/history')");
      const deadline = Date.now() + 5000;
      while (first.browser.tabs[0].url !== `${origin}/history` && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(first.browser.tabs[0].url, `${origin}/history`);
      assert.equal(data.recovery('profile-a').find(item => item.id === first.browser.id).tabs[0].url, `${origin}/history`);
      for (const page of [first, neighbor]) {
        for (const url of ['https://profile.fixture.invalid', 'https://neighbor.fixture.invalid']) {
          await page.automation.send('Network.setCookie', { url, name: 'login', value: page === first ? 'a' : 'b', expires: Date.now() / 1000 + 3600 });
        }
      }
      assert.equal((await read(first.automation)).cookies.length, 2);
      await host.close(first.browser);
      await host.close(neighbor.browser);
    }
    const manage = createBrowserWorkspaceActions({ data, host, dialog: { showMessageBox: async () => ({ response: 1 }) } });
    await manage('profile-a', 'profile-workspace', 'clear-site', 'https://profile.fixture.invalid');
    for (const mode of ['chrome', 'edge']) {
      const first = await open('profile-a', mode);
      const neighbor = await open('profile-b', mode);
      assert.deepEqual((await read(first.automation)).cookies.map(cookie => cookie.domain), ['neighbor.fixture.invalid']);
      assert.equal((await read(neighbor.automation)).cookies.length, 2);
      await host.close(first.browser);
      await host.close(neighbor.browser);
      results.push({ mode, offline_origin_cleared: true, other_origin_preserved: true, other_task_preserved: true, redirect_and_history_recovery_url_observed: true });
    }
    for (const mode of ['chrome', 'edge']) {
      const orphan = await open('orphan-a', mode);
      const neighbor = await open('orphan-neighbor', mode);
      await neighbor.automation.send('Network.setCookie', { url: 'https://neighbor.fixture.invalid', name: 'keep', value: 'neighbor', expires: Date.now() / 1000 + 3600 });
      data.setRetention('orphan-a', false);
      host.sessions.delete(orphan.browser.id);
      host.userBrowsers.delete(orphan.browser.runtimeKey);
      const restarted = new BrowserWorkspaceData({ userDataPath: app.getPath('userData'), session,
        stopExternalProfile: (profile, browserMode) => stopBrowserProfileProcesses(profile, findBrowserExecutable(browserMode)),
      });
      await restarted.clearEphemeral();
      assert.equal((await restarted.profile('orphan-a')).error, undefined);
      assert.equal(fs.existsSync(data.externalProfile('orphan-a', mode)), false);
      assert.ok((await read(neighbor.automation)).cookies.some(cookie => cookie.name === 'keep'));
      await host.close(neighbor.browser);
      results.find(item => item.mode === mode).orphan_cleanup_keeps_neighbor_process = true;
    }
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ ok: true, fixture: true, native_browsers: results }, null, 2));
  } finally { await host.closeAll({ terminateUserBrowsers: true }); await new Promise(resolve => server.close(resolve)); }
}).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
