const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");
const {
  CloudflareTunnelManager,
  findCloudflaredBinary,
  extractQuickTunnelOrigin,
  extractTunnelToken,
  sanitizeTunnelOutput,
} = require("../src/cloudflare-tunnel-manager.cjs");

class FakeChildProcess extends EventEmitter {
  constructor(pid = 4242, { ignoreSigterm = false } = {}) {
    super();
    this.pid = pid;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.exitCode = null;
    this.signalCode = null;
    this.signals = [];
    this.ignoreSigterm = ignoreSigterm;
  }

  kill(signal = "SIGTERM") {
    this.signals.push(signal);
    if (this.exitCode !== null || this.signalCode !== null) return false;
    if (signal === "SIGTERM" && this.ignoreSigterm) return true;
    this.signalCode = signal;
    queueMicrotask(() => {
      this.stdout.end();
      this.stderr.end();
      this.emit("exit", null, signal);
      this.emit("close", null, signal);
    });
    return true;
  }

  crash(code = 1) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }
}

const SAMPLE_JWT = "eyJhIjoiMTIzNDU2Nzg5MCIsInQiOiJhYmNkZWZnaGkiLCJzIjoic2VjcmV0VG9rZW5WYWx1ZTEyMyJ9";
const SAMPLE_BASE64URL = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AaBbCc";

test("extractQuickTunnelOrigin strictly extracts and normalizes trycloudflare origins", () => {
  assert.equal(
    extractQuickTunnelOrigin("2026-12-01T00:00:00Z INF |  https://gentle-river-42.trycloudflare.com  |"),
    "https://gentle-river-42.trycloudflare.com",
  );
  assert.equal(
    extractQuickTunnelOrigin("Connected at https://Upper-Case-99.trycloudflare.com/remote/pair?foo=1#bar"),
    "https://upper-case-99.trycloudflare.com",
  );
  assert.equal(extractQuickTunnelOrigin("https://a.trycloudflare.com"), "https://a.trycloudflare.com");

  for (const invalid of [
    "",
    null,
    undefined,
    "http://gentle-river-42.trycloudflare.com",
    "https://evil.trycloudflare.com.attacker.example",
    "https://sub.domain.trycloudflare.com",
    "https://-leading-hyphen.trycloudflare.com",
    "https://trailing-hyphen-.trycloudflare.com",
    "https://bad-port.trycloudflare.com:8443",
    "https://.trycloudflare.com",
    "no tunnel url here",
  ]) {
    assert.equal(extractQuickTunnelOrigin(invalid), null, `expected null for ${String(invalid)}`);
  }
});

test("extractTunnelToken accepts raw tokens and Cloudflare commands while rejecting invalid inputs", () => {
  assert.equal(extractTunnelToken(SAMPLE_JWT), SAMPLE_JWT);
  assert.equal(extractTunnelToken(SAMPLE_BASE64URL), SAMPLE_BASE64URL);
  assert.equal(extractTunnelToken(`  ${SAMPLE_JWT}  `), SAMPLE_JWT);
  assert.equal(extractTunnelToken(`cloudflared.exe service install ${SAMPLE_JWT}`), SAMPLE_JWT);
  assert.equal(extractTunnelToken(`sudo cloudflared service install ${SAMPLE_JWT}`), SAMPLE_JWT);
  assert.equal(extractTunnelToken(`"C:\\Program Files\\cloudflared\\cloudflared.exe" service install "${SAMPLE_JWT}"`), SAMPLE_JWT);
  assert.equal(extractTunnelToken(`cloudflared tunnel run --token ${SAMPLE_JWT}`), SAMPLE_JWT);
  assert.equal(extractTunnelToken(`cloudflared tunnel --no-autoupdate run --token=${SAMPLE_JWT}`), SAMPLE_JWT);
  assert.equal(extractTunnelToken(`cloudflared tunnel run --token '${SAMPLE_BASE64URL}'`), SAMPLE_BASE64URL);

  for (const invalid of [
    "",
    "   ",
    null,
    undefined,
    "short-token",
    "abc1234567890",
    `${SAMPLE_JWT}\n`,
    `${SAMPLE_JWT}\r\nrm -rf /`,
    `${SAMPLE_JWT}\textra`,
    `${SAMPLE_JWT} trailing-junk`,
    `cloudflared service install short`,
    `cloudflared service install ${SAMPLE_JWT} && whoami`,
    `cloudflared service install ${SAMPLE_JWT}; echo pwned`,
    `cloudflared tunnel run --token ${SAMPLE_JWT} | cat`,
    `powershell -Command ${SAMPLE_JWT}`,
    `/usr/local/bin/very-long-filesystem-path-not-a-token`,
  ]) {
    assert.throws(() => extractTunnelToken(invalid), `expected rejection for ${String(invalid)}`);
  }
});

test("sanitizeTunnelOutput redacts explicit tokens, JWTs, and token flags", () => {
  assert.equal(
    sanitizeTunnelOutput(`auth failed for ${SAMPLE_JWT} on edge`, SAMPLE_JWT),
    "auth failed for [redacted] on edge",
  );
  assert.equal(
    sanitizeTunnelOutput("leaked eyJhbGciOiJIUzI1NiJ9.eyJ0IjoidGVzdCJ9.signature_value_123456 in stderr"),
    "leaked [redacted] in stderr",
  );
  assert.equal(
    sanitizeTunnelOutput(`env TUNNEL_TOKEN=${SAMPLE_BASE64URL} cmd --token ${SAMPLE_BASE64URL}`),
    "env TUNNEL_TOKEN=[redacted] cmd --token [redacted]",
  );
  assert.equal(sanitizeTunnelOutput("normal log line 123"), "normal log line 123");
});

test("findCloudflaredBinary checks env override, resourcesPath, common install dirs, and PATH", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-cf-bin-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const isWin = process.platform === "win32";
  const binName = isWin ? "cloudflared.exe" : "cloudflared";
  const makeFakeBin = (dir, name = binName) => {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, "stub");
    if (!isWin) fs.chmodSync(file, 0o755);
    return fs.realpathSync(file);
  };

  const envBin = makeFakeBin(path.join(root, "env-dir"));
  const resRoot = path.join(root, "resources");
  const resBin = makeFakeBin(path.join(resRoot, "bin"));
  const pathDir = path.join(root, "path-dir");
  const pathBin = makeFakeBin(pathDir);

  assert.equal(
    findCloudflaredBinary({
      resourcesPath: resRoot,
      env: { MY_MATE_CLOUDFLARED_BIN: envBin, PATH: pathDir },
      homedir: path.join(root, "empty-home"),
    }),
    envBin,
  );
  assert.equal(
    findCloudflaredBinary({
      resourcesPath: resRoot,
      env: { PATH: pathDir },
      homedir: path.join(root, "empty-home"),
    }),
    resBin,
  );
  assert.equal(
    findCloudflaredBinary({
      resourcesPath: path.join(root, "missing-resources"),
      env: { PATH: pathDir },
      homedir: path.join(root, "empty-home"),
    }),
    pathBin,
  );

  // Simulated POSIX lookup verifies /opt/homebrew/bin and X_OK check even on Windows.
  const posixFiles = new Set(["/opt/homebrew/bin/cloudflared"]);
  const fakeFs = {
    realpathSync: (p) => {
      if (!posixFiles.has(p)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return p;
    },
    statSync: () => ({ isFile: () => true }),
    accessSync: (p, mode) => {
      assert.equal(mode, fs.constants.X_OK);
      if (!posixFiles.has(p)) throw new Error("EACCES");
    },
  };
  assert.equal(
    findCloudflaredBinary({
      platform: "darwin",
      homedir: "/Users/alice",
      env: { PATH: "/usr/bin" },
      fsImpl: fakeFs,
    }),
    "/opt/homebrew/bin/cloudflared",
  );
  assert.equal(
    findCloudflaredBinary({
      platform: "linux",
      homedir: "/home/alice",
      env: { PATH: "/usr/bin" },
      fsImpl: {
        realpathSync: () => { throw new Error("ENOENT"); },
        statSync: () => { throw new Error("ENOENT"); },
        accessSync: () => { throw new Error("ENOENT"); },
      },
    }),
    null,
  );
});

test("startQuick spawns cloudflared safely, parses trycloudflare origin, invokes callbacks, and updates status", async () => {
  const spawns = [];
  const stateChanges = [];
  const readyOrigins = [];
  let child;

  const manager = new CloudflareTunnelManager({
    findBinaryImpl: () => "/usr/local/bin/cloudflared",
    env: {
      PATH: "/usr/local/bin",
      HTTPS_PROXY: "http://proxy.internal:8080",
      MY_MATE_DESKTOP_BRIDGE_TOKEN: "top-secret-bridge-token",
      MY_MATE_PROVIDER_SECRET_KEY: "top-secret-provider-key",
    },
    spawnImpl: (binary, args, options) => {
      child = new FakeChildProcess(5151);
      spawns.push({ binary, args, options, child });
      return child;
    },
    onOriginReady: (origin, snapshot) => readyOrigins.push({ origin, snapshot }),
    onStateChange: (snapshot) => stateChanges.push(snapshot),
  });

  assert.equal(manager.status().binaryAvailable, true);
  assert.equal(manager.status().state, "stopped");

  const startPromise = manager.startQuick("http://127.0.0.1:41234");
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].binary, "/usr/local/bin/cloudflared");
  assert.deepEqual(spawns[0].args, ["tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:41234"]);
  assert.equal(spawns[0].options.shell, undefined);
  assert.equal(spawns[0].options.windowsHide, true);
  assert.equal(spawns[0].options.env.HTTPS_PROXY, "http://proxy.internal:8080");
  assert.equal(spawns[0].options.env.MY_MATE_DESKTOP_BRIDGE_TOKEN, undefined);
  assert.equal(spawns[0].options.env.MY_MATE_PROVIDER_SECRET_KEY, undefined);

  // Split chunk across stderr including a spoofed domain line that must be ignored.
  child.stderr.write("INF https://fake.trycloudflare.com.evil.com\n");
  child.stderr.write("INF |  https://quiet-pine-");
  child.stderr.write("77.trycloudflare.com  |\n");

  const status = await startPromise;
  assert.equal(status.mode, "quick");
  assert.equal(status.state, "running");
  assert.equal(status.publicOrigin, "https://quiet-pine-77.trycloudflare.com");
  assert.equal(status.localUrl, "http://127.0.0.1:41234");
  assert.equal(status.pid, 5151);
  assert.equal(status.lastError, "");

  assert.equal(readyOrigins.length, 1);
  assert.equal(readyOrigins[0].origin, "https://quiet-pine-77.trycloudflare.com");
  assert.deepEqual(stateChanges.map((s) => s.state), ["starting", "running"]);

  await manager.stop();
  assert.deepEqual(child.signals, ["SIGTERM"]);
  assert.equal(manager.status().state, "stopped");
  assert.equal(manager.status().mode, "off");
  assert.equal(manager.status().publicOrigin, "");
  assert.equal(manager.status().pid, null);
});

test("startQuick rejects non-loopback localUrl, missing binary, and startup timeout", async () => {
  const manager = new CloudflareTunnelManager({
    findBinaryImpl: () => "/usr/local/bin/cloudflared",
    quickReadyTimeoutMs: 40,
    spawnImpl: () => new FakeChildProcess(6001),
  });

  for (const badUrl of [
    "",
    "http://localhost:41234",
    "http://0.0.0.0:41234",
    "http://192.168.1.10:41234",
    "https://127.0.0.1:41234",
    "http://127.0.0.1",
    "http://127.0.0.1:41234/path",
    "http://user:pass@127.0.0.1:41234",
  ]) {
    await assert.rejects(() => manager.startQuick(badUrl), /loopback/iu);
  }

  let timedOutChild;
  const timeoutManager = new CloudflareTunnelManager({
    findBinaryImpl: () => "/usr/local/bin/cloudflared",
    quickReadyTimeoutMs: 40,
    spawnImpl: () => {
      timedOutChild = new FakeChildProcess(6002);
      return timedOutChild;
    },
  });
  await assert.rejects(() => timeoutManager.startQuick("http://127.0.0.1:41234"), /Timed out/iu);
  assert.deepEqual(timedOutChild.signals, ["SIGTERM"]);
  assert.equal(timeoutManager.status().state, "error");

  const missingBinManager = new CloudflareTunnelManager({
    findBinaryImpl: () => null,
  });
  assert.equal(missingBinManager.status().binaryAvailable, false);
  await assert.rejects(() => missingBinManager.startQuick("http://127.0.0.1:41234"), /cloudflared binary was not found/iu);
  assert.equal(missingBinManager.status().state, "error");
});

test("startNamed passes token only in TUNNEL_TOKEN env, never in args/status, and redacts stderr errors", async () => {
  const spawns = [];
  const manager = new CloudflareTunnelManager({
    findBinaryImpl: () => "/usr/local/bin/cloudflared",
    namedLivenessWindowMs: 500,
    spawnImpl: (binary, args, options) => {
      const child = new FakeChildProcess(7000 + spawns.length);
      spawns.push({ binary, args, options, child });
      return child;
    },
  });

  // Invalid origins and tokens are rejected before spawning.
  await assert.rejects(
    () => manager.startNamed({ token: SAMPLE_JWT, publicOrigin: "http://phone.example.com" }),
    /https:\/\//iu,
  );
  await assert.rejects(
    () => manager.startNamed({ token: SAMPLE_JWT, publicOrigin: "https://phone.example.com/sub" }),
    /no path/iu,
  );
  await assert.rejects(
    () => manager.startNamed({ token: "short", publicOrigin: "https://phone.example.com" }),
    /Invalid Cloudflare Tunnel token/iu,
  );
  assert.equal(spawns.length, 0);

  // Accepts pasted cloudflared install command, passes token ONLY in env.TUNNEL_TOKEN.
  const startPromise = manager.startNamed({
    localUrl: "http://127.0.0.1:41234",
    token: `cloudflared.exe service install ${SAMPLE_JWT}`,
    publicOrigin: "https://phone.example.com/",
  });
  assert.equal(spawns.length, 1);
  assert.deepEqual(spawns[0].args, ["tunnel", "--no-autoupdate", "run"]);
  assert.equal(spawns[0].options.shell, undefined);
  assert.equal(spawns[0].options.env.TUNNEL_TOKEN, SAMPLE_JWT);
  assert.ok(!spawns[0].args.join(" ").includes(SAMPLE_JWT));

  spawns[0].child.stderr.write("2026-12-01T00:00:00Z INF Registered tunnel connection connIndex=0\n");
  const status = await startPromise;
  assert.equal(status.mode, "named");
  assert.equal(status.state, "running");
  assert.equal(status.publicOrigin, "https://phone.example.com");
  assert.equal(status.localUrl, "http://127.0.0.1:41234");
  assert.ok(!JSON.stringify(status).includes(SAMPLE_JWT));
  assert.equal("token" in status, false);

  await manager.stop();

  // Failure path: token leaked in stderr must be redacted in thrown error and status().lastError.
  const failPromise = manager.startNamed({
    token: SAMPLE_JWT,
    publicOrigin: "https://phone.example.com",
  });
  spawns[1].child.stderr.write(`ERR failed to validate token ${SAMPLE_JWT} against edge\n`);
  spawns[1].child.crash(1);

  await assert.rejects(failPromise, (error) => {
    assert.ok(!error.message.includes(SAMPLE_JWT), "error message must not leak tunnel token");
    assert.match(error.message, /\[redacted\]/u);
    return true;
  });
  assert.equal(manager.status().state, "error");
  assert.ok(!manager.status().lastError.includes(SAMPLE_JWT));
  assert.match(manager.status().lastError, /\[redacted\]/u);
});

test("startNamed resolves via liveness fallback when cloudflared stays alive without registration line", async () => {
  const manager = new CloudflareTunnelManager({
    findBinaryImpl: () => "/usr/local/bin/cloudflared",
    namedLivenessWindowMs: 30,
    spawnImpl: () => new FakeChildProcess(7500),
  });

  const status = await manager.startNamed({
    token: SAMPLE_BASE64URL,
    publicOrigin: "https://stable.example.com",
  });
  assert.equal(status.mode, "named");
  assert.equal(status.state, "running");
  assert.equal(status.publicOrigin, "https://stable.example.com");
  await manager.stop();
});

test("re-starting replaces previous tunnel cleanly and stop escalates SIGTERM to SIGKILL", async () => {
  const children = [];
  const manager = new CloudflareTunnelManager({
    findBinaryImpl: () => "/usr/local/bin/cloudflared",
    stopGraceMs: 30,
    spawnImpl: () => {
      const child = new FakeChildProcess(8000 + children.length, {
        ignoreSigterm: children.length === 1,
      });
      children.push(child);
      return child;
    },
  });

  const first = manager.startQuick("http://127.0.0.1:41234");
  children[0].stderr.write("INF https://first-one.trycloudflare.com\n");
  await first;
  assert.equal(manager.status().publicOrigin, "https://first-one.trycloudflare.com");

  // Starting a second tunnel terminates the first one cleanly.
  const second = manager.startQuick("http://127.0.0.1:41235");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(children[0].signals, ["SIGTERM"]);
  children[1].stderr.write("INF https://second-two.trycloudflare.com\n");
  await second;
  assert.equal(manager.status().publicOrigin, "https://second-two.trycloudflare.com");
  assert.equal(manager.status().pid, 8001);

  // Second child ignores SIGTERM -> stop() escalates to SIGKILL after stopGraceMs.
  await manager.stop();
  assert.deepEqual(children[1].signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(manager.status().state, "stopped");
  assert.equal(manager.status().pid, null);
});
