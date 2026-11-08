// Keep the driver outside the Control Plane's lifetime, but bind it to the
// stdio pipe. A hard-killed parent cannot run its normal MCP shutdown hooks.
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';

const [command, args, pauseFile] = JSON.parse(process.argv[2]);
const driver = new StdioClientTransport({ command, args, stderr: 'ignore', env: process.env });
const input = new ReadBuffer();
let stopping;
let started;
let graceful = false;

async function stop(failed = false) {
  if (stopping) return stopping;
  stopping = (async () => {
    if (!graceful) {
      mkdirSync(path.dirname(pauseFile), { recursive: true });
      writeFileSync(pauseFile, 'Desktop driver stopped after its controller exited. Inspect Desktop before resuming.\n');
    }
    await started?.catch(() => {});
    const pid = driver.pid;
    if (pid) {
      if (process.platform === 'win32') {
        await promisify(execFile)('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }).catch(error => {
          try { process.kill(pid, 0); } catch { return; }
          throw error;
        });
      } else {
        try { process.kill(pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
    }
    await driver.close();
    process.exit(failed ? 1 : 0);
  })().catch(() => process.exit(1));
  return stopping;
}

driver.onmessage = message => { if (!stopping) process.stdout.write(serializeMessage(message)); };
driver.onerror = () => { void stop(true); };
driver.onclose = () => { void stop(); };
process.stdout.on('error', () => { void stop(true); });
process.stdin.on('end', () => { void stop(); });
process.stdin.on('error', () => { void stop(true); });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void stop(); });
process.stdin.on('data', chunk => {
  input.append(chunk);
  try {
    let message;
    while ((message = input.readMessage()) !== null) {
      const pendingMessage = message;
      if (pendingMessage.method === 'notifications/my-mate/driver-shutdown') {
        graceful = true;
        void stop();
        break;
      }
      void started.then(() => { if (!stopping) return driver.send(pendingMessage); }).catch(() => stop(true));
    }
  } catch { void stop(true); }
});
started = driver.start();
await started.catch(() => stop(true));
