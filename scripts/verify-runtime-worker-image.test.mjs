import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { defaultRuntimeWorkerImage, runtimeWorkerReleaseVersion } from "./runtime-worker-release.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("image verification keeps stdin open until the app-server replies", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-image-verify-"));
  const fixture = path.join(directory, "docker.cjs");
  const trace = path.join(directory, "trace.log");
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", windowsHide: true }).trim();
  const labels = {
    "org.opencontainers.image.version": runtimeWorkerReleaseVersion,
    "io.my-mate.runtime-worker.version": runtimeWorkerReleaseVersion,
    "org.opencontainers.image.revision": revision,
    "io.my-mate.runtime-protocol": "my_mate_runtime_v1",
    "org.opencontainers.image.created": new Date().toISOString(),
    "org.opencontainers.image.source": "https://example.com/owned-fixture",
  };
  // EOF before the asynchronous JSON-RPC reply reproduces the real stdio race.
  fs.writeFileSync(fixture, `
const fs = require('node:fs');
const args = process.argv.slice(1);
args[0] = require('node:path').basename(args[0]);
const record = event => fs.appendFileSync(${JSON.stringify(trace)}, event + '\\n');
const finish = value => { process.stdout.write(value); process.exit(0); };
if (args[0] === 'image') finish(${JSON.stringify(JSON.stringify([{ Id: `sha256:${'a'.repeat(64)}`, Config: { Labels: labels, Env: [`MY_MATE_RUNTIME_WORKER_VERSION=${runtimeWorkerReleaseVersion}`, `MY_MATE_RUNTIME_WORKER_IMAGE=${defaultRuntimeWorkerImage}`, 'MY_MATE_NATIVE_SANDBOX=landlock'] } }]))});
if (args[0] === 'rm') finish('removed');
if (args[0] === 'run') {
  if (args.includes('--probe')) finish(JSON.stringify({implementation:'landlock',abi:7,required_abi:3,available:true}));
  if (args.includes('python3')) finish(JSON.stringify({python:'3.14.10',venv_pip:'fixture'}));
  if (args.includes('--version')) finish('codex-cli 0.144.1');
  if (!args.includes('/usr/local/bin/my-mate-sandbox') || !args.includes('--workspace')) throw Error('Native initialization must use the required OS sandbox');
  const Module = require('node:module'), resolve = Module._resolveFilename;
  Module._resolveFilename = function(request, ...rest) {
    return require('node:path').basename(request) === 'run' ? __filename : resolve.call(this, request, ...rest);
  };
  let received = false, replied = false;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', input => {
    if (received) return;
    received = true;
    const request = JSON.parse(input.trim());
    record('request');
    setTimeout(() => {
      replied = true; record('response');
      process.stdout.write(JSON.stringify({id:request.id,result:{userAgent:'fixture'}})+'\\n');
    }, 40);
  });
  process.stdin.on('end', () => { record(replied ? 'eof_after_response' : 'eof_before_response'); process.exit(replied ? 0 : 7); });
}
`);
  try {
    const result = spawnSync(process.execPath, ["scripts/verify-runtime-worker-image.mjs"], {
      cwd: root,
      env: { ...process.env, MY_MATE_RUNTIME_DOCKER_BIN: process.execPath, MY_MATE_RUNTIME_WORKER_IMAGE: defaultRuntimeWorkerImage, NODE_OPTIONS: `--require ${JSON.stringify(fixture)}` },
      encoding: "utf8", windowsHide: true, timeout: 15_000,
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    assert.equal(JSON.parse(result.stdout).agent_harness.app_server_initialize, "passed");
    const events = fs.readFileSync(trace, "utf8");
    assert.match(events, /request\nresponse\n/u);
    assert.doesNotMatch(events, /eof_before_response/u);
  } finally {
    if (!path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep)) throw new Error("Invalid fixture cleanup boundary.");
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
