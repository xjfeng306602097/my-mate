import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '../../..');
const output = path.join(root, 'output/p0-p2-delivery/2026-10-26/browser-lifecycle', new Date().toISOString().replace(/[:.]/g, '-'));
await fs.mkdir(output, { recursive: true });
const server = http.createServer((req, res) => {
  if (req.url === '/download') { res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename=download.txt' }); res.end('browser download bytes'); }
  else { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html><title>Browser lifecycle</title><label>Upload document<input type="file" aria-label="Upload document"></label><h1>Lifecycle</h1>'); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const results = [];
const auth = http.createServer((_req, res) => { res.writeHead(302, { 'Set-Cookie': 'oauth-fixture=retained; Max-Age=3600; HttpOnly; SameSite=Lax', Location: `${origin}/callback` }); res.end(); });
await new Promise(resolve => auth.listen(0, '127.0.0.1', resolve));
const authOrigin = `http://127.0.0.1:${auth.address().port}`;
try {
  for (const phase of ['seed', 'restart']) {
    const env = { ...process.env, MY_MATE_BROWSER_LIFECYCLE_PROFILE: path.join(output, 'profile'), MY_MATE_BROWSER_LIFECYCLE_OUTPUT: output, MY_MATE_BROWSER_LIFECYCLE_ORIGIN: origin, MY_MATE_BROWSER_LIFECYCLE_AUTH: authOrigin, MY_MATE_BROWSER_LIFECYCLE_PHASE: phase };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(path.join(root, 'apps/desktop/node_modules/electron/dist/electron.exe'), [path.join(root, 'apps/desktop/scripts/browser-lifecycle-smoke.cjs')], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', data => { log += data; });
    child.stderr.on('data', data => { log += data; });
    const timer = setTimeout(() => child.kill(), 90000);
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); }).finally(() => clearTimeout(timer));
    await fs.writeFile(path.join(output, `${phase}.log`), log);
    results.push({ phase, exit_code: code });
    assert.equal(code, 0, log.slice(-4000));
  }
} finally {
  server.closeAllConnections();
  auth.closeAllConnections();
  await new Promise(resolve => auth.close(resolve));
  await new Promise(resolve => server.close(resolve));
  await fs.writeFile(path.join(output, 'result.json'), JSON.stringify({ ok: results.length === 2 && results.every(item => item.exit_code === 0), scope: 'Two separate Electron processes; real native page upload/download and cookies/localStorage/tab restoration, no model calls; dialogs use explicit fixture selection', results }, null, 2));
}
console.log(output);
