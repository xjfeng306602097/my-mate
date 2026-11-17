const { app, BrowserWindow } = require('electron');
process.on('uncaughtException', error => { console.error(error.stack); app.exit(1); });
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const url = process.env.MY_MATE_CODING_PAGE_URL;
const heading = process.env.MY_MATE_CODING_PAGE_HEADING;
const output = process.env.MY_MATE_CODING_PAGE_OUTPUT;
assert.equal(new URL(url).hostname, '127.0.0.1');
app.disableHardwareAcceleration();
fs.mkdirSync(path.join(output, 'browser-profile'), { recursive: true });
app.setPath('userData', path.join(output, 'browser-profile'));
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, width: 1200, height: 800, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false } });
  console.log('Browser ready');
  await window.loadURL(url);
  console.log('Page loaded');
  const results = [];
  for (const width of [1200, 390]) {
    window.setSize(width, 800);
    const page = await window.webContents.executeJavaScript('({heading:document.querySelector("h1")?.textContent,overflow:document.documentElement.scrollWidth>innerWidth})');
    assert.equal(page.heading, heading);
    assert.equal(page.overflow, false);
    fs.writeFileSync(path.join(output, `page-${width}.png`), (await window.webContents.capturePage()).toPNG());
    results.push({ width, ...page });
  }
  fs.writeFileSync(path.join(output, 'browser-result.json'), JSON.stringify({ ok: true, results }, null, 2));
  window.destroy(); app.exit(0);
}).catch(error => { console.error(error.message); app.exit(1); });
