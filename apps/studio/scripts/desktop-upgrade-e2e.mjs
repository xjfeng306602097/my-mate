import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const repo = path.resolve(import.meta.dirname, '../../..');
const output = path.resolve(process.env.MY_MATE_UPGRADE_OUTPUT || path.join(repo, 'output/desktop-upgrade', new Date().toISOString().replace(/[:.]/g, '-')));
const baseline = process.env.MY_MATE_UPGRADE_BASELINE_EXE;
const candidate = process.env.MY_MATE_UPGRADE_CANDIDATE_EXE;
assert.ok(baseline && candidate && path.isAbsolute(baseline) && path.isAbsolute(candidate), 'Set absolute baseline and candidate executable paths.');
assert.ok(!fs.existsSync(output), 'Use a fresh output directory.');
fs.mkdirSync(output, { recursive: true });
const profile = path.join(output, 'profile');
const backup = path.join(output, 'before-upgrade');
const port = Number(process.env.MY_MATE_UPGRADE_PORT || 4890);
assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65530 && port !== 6372);
const origin = `http://127.0.0.1:${port + 2}`;
const report = { ok: false, baseline, candidate, output, scope: 'isolated packaged binary upgrade and complete profile rollback; no OS installer execution or model calls', phases: [] };
let child, socket, fd, nextId = 0;
const pending = new Map();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(read, label, timeout = 150000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) throw new Error(`${label}: Desktop exited ${child.exitCode}`);
    try { const value = await read(); if (value) return value; } catch (error) { last = error; }
    await delay(200);
  }
  throw new Error(`${label}: ${last?.message || 'timed out'}`);
}
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 20000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result.value;
}
async function api(url, method = 'GET', body) {
  return evaluate(`fetch(${JSON.stringify(url)},{method:${JSON.stringify(method)},headers:{'content-type':'application/json'},${body ? `body:JSON.stringify(${JSON.stringify(body)}),` : ''}}).then(async r=>{const text=await r.text();if(!r.ok)throw new Error(r.status+' '+text);return JSON.parse(text)})`);
}
async function start(executable, phase) {
  const env = { ...process.env, MY_MATE_DATA_DIR: path.join(profile, 'runtime'), MY_MATE_STORAGE_BACKEND: 'sqlite', MY_MATE_STORAGE_AUTO_MIGRATE: 'true', MY_MATE_DESKTOP_USER_DATA_DIR: profile, MY_MATE_DESKTOP_PORT_BASE: String(port), MY_MATE_DESKTOP_CDP_PORT: String(port + 3), MY_MATE_DESKTOP_DISABLE_GPU: '1' };
  delete env.MY_MATE_SQLITE_PATH;
  delete env.ELECTRON_RUN_AS_NODE;
  fd = fs.openSync(path.join(output, `${phase}.log`), 'w');
  child = spawn(executable, [], { cwd: path.dirname(executable), env, windowsHide: true, stdio: ['ignore', fd, fd] });
  const target = await wait(async () => (await (await fetch(`http://127.0.0.1:${port + 3}/json/list`)).json()).find(item => item.type === 'page' && item.url.startsWith(origin)), phase);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data), entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id); clearTimeout(entry.timer);
    message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result);
  });
  await wait(() => evaluate("!!window.myMateDesktop && !!document.querySelector('.app-shell')"), `${phase} hydration`);
  report.phases.push({ phase, executable_sha256: createHash('sha256').update(fs.readFileSync(executable)).digest('hex'), pid: child.pid });
}
async function stop() {
  if (!child) return;
  const processToClose = child;
  await send('Browser.close').catch(() => {});
  const deadline = Date.now() + 20000;
  while (processToClose.exitCode === null && Date.now() < deadline) await delay(100);
  if (processToClose.exitCode === null) {
    execFileSync('taskkill', ['/PID', String(processToClose.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    throw new Error('Desktop did not exit gracefully; no backup or rollback will be performed.');
  }
  socket?.close(); socket = null;
  fs.closeSync(fd); fd = null; child = null;
  for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Desktop closed')); }
  pending.clear();
}
async function discardStoppedProcessLease() {
  const runtime = path.join(profile, 'runtime');
  const lease = path.join(runtime, '.control-plane.lock');
  if (!fs.existsSync(lease)) return;
  const owner = JSON.parse(fs.readFileSync(path.join(lease, 'owner.json'), 'utf8'));
  assert.equal(path.resolve(owner.data_dir), runtime);
  assert.ok(Number.isSafeInteger(owner.pid) && owner.pid > 0);
  const deadline = Date.now() + 5000;
  while (true) {
    try { process.kill(owner.pid, 0); }
    catch (error) {
      if (error.code !== 'ESRCH') throw error;
      break;
    }
    assert.ok(Date.now() < deadline, 'Backup requires the recorded backend process to exit; do not copy or delete a live lease.');
    await delay(100);
  }
  assert.equal(fs.realpathSync(lease), lease);
  fs.rmSync(lease, { recursive: true });
  report.excluded_transient_process_lease = true;
}
function treeDigest(directory) {
  const hash = createHash('sha256');
  function visit(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) hash.update(path.relative(directory, file)).update('\0').update(fs.readFileSync(file));
      else throw new Error('Profile backup must not contain links.');
    }
  }
  visit(directory); return hash.digest('hex');
}
try {
  await start(baseline, 'baseline');
  const seeded = await api('/api/sessions', 'POST', { title: 'Upgrade retained conversation', initial_message: 'Retain this original conversation during upgrade.', defer_conversation_reply: true });
  const sessionId = seeded.session.session_id;
  const memory = await api('/api/memories', 'POST', { kind: 'fact', content: 'Upgrade retained memory alpha', scope_kind: 'workspace' });
  await evaluate("localStorage.setItem('upgrade-retained-setting','baseline')");
  await stop();
  await discardStoppedProcessLease();
  fs.cpSync(profile, backup, { recursive: true, errorOnExist: true, force: false });
  const beforeDigest = treeDigest(backup);
  assert.equal(treeDigest(profile), beforeDigest);
  await start(candidate, 'candidate');
  const session = await api(`/api/sessions/${sessionId}`);
  const messages = await api(`/api/sessions/${sessionId}/messages`);
  assert.ok(JSON.stringify(session).includes('Upgrade retained conversation'));
  assert.ok(JSON.stringify(messages).includes('Retain this original conversation'));
  assert.equal((await api(`/api/memories/${memory.memory_id}`)).content, memory.content);
  assert.equal(await evaluate("localStorage.getItem('upgrade-retained-setting')"), 'baseline');
  await api(`/api/memories/${memory.memory_id}`, 'PATCH', { content: 'Upgrade candidate changed memory beta' });
  await evaluate("localStorage.setItem('upgrade-retained-setting','candidate')");
  await stop();
  const upgradedProfile = path.join(output, 'after-upgrade');
  assert.equal(path.dirname(profile), output);
  fs.renameSync(profile, upgradedProfile);
  fs.cpSync(backup, profile, { recursive: true, errorOnExist: true, force: false });
  assert.equal(treeDigest(profile), beforeDigest);
  await start(baseline, 'rollback');
  assert.equal((await api(`/api/memories/${memory.memory_id}`)).content, memory.content);
  assert.ok(JSON.stringify(await api(`/api/sessions/${sessionId}/messages`)).includes('Retain this original conversation'));
  assert.equal(await evaluate("localStorage.getItem('upgrade-retained-setting')"), 'baseline');
  await stop();
  Object.assign(report, { ok: true, session_id: sessionId, memory_id: memory.memory_id, backup_sha256: beforeDigest, exact_profile_restore_verified: true, conversation_and_memory_preserved: true });
} catch (error) {
  report.error = error.stack || String(error); process.exitCode = 1;
} finally {
  if (child) await stop().catch(error => { report.cleanup_error = String(error); process.exitCode = 1; });
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
