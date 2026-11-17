const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");

const { startDesktop, startFreshDesktop, occupiedDesktopPorts } = require("../scripts/dev.cjs");

test("source launch refuses occupied service ports before spawning or revealing an old instance", async () => {
  let launched = false;
  let output = "";
  const environment = { MY_MATE_DESKTOP_PORT_BASE: "17000" };
  const result = await startFreshDesktop({ environment,
    occupiedDesktopPorts: async value => { assert.equal(value, environment); return [17000, 17002]; },
    launch: () => { launched = true; }, stderr: { write: text => { output += text; } } });
  assert.equal(result, 1);
  assert.equal(launched, false);
  assert.match(output, /17000, 17002.*already in use/u);
  assert.match(output, /Exit My Mate from the system tray/u);
});

test("an uncertain port check fails without starting a second Desktop", async () => {
  let launched = false;
  let output = "";
  assert.equal(await startFreshDesktop({ occupiedDesktopPorts: async () => { throw new Error("probe timed out"); },
    launch: () => { launched = true; }, stderr: { write: text => { output += text; } } }), 1);
  assert.equal(launched, false);
  assert.match(output, /Could not verify a fresh Desktop startup: probe timed out/u);
});

test("fresh source startup forwards the same port environment to the new process", async () => {
  const parent = new EventEmitter();
  parent.argv = ["node", "dev.cjs"];
  parent.platform = "win32";
  const child = new EventEmitter();
  child.kill = () => {};
  const environment = { MY_MATE_DESKTOP_PORT_BASE: "17000" };
  let spawnedEnvironment;
  assert.equal(await startFreshDesktop({ processRef: parent, environment, occupiedDesktopPorts: async () => [],
    resolveElectron: () => "C:\\electron.exe", fileExists: () => true,
    launch: (_executable, _args, options) => { spawnedEnvironment = options.env; return child; } }), child);
  assert.equal(spawnedEnvironment, environment);
  child.emit("close", 0, null);
});

test("the source port probe detects an actual TCP listener", async () => {
  const net = require("node:net");
  const server = net.createServer(socket => socket.end());
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    // Place the random listener last when it is at the top of the port range.
    const base = Math.min(port, 65533);
    assert.ok((await occupiedDesktopPorts({ MY_MATE_DESKTOP_PORT_BASE: String(base) })).includes(port));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("dev launcher reports a missing Electron executable without spawning", () => {
  let output = "";
  let launched = false;
  const result = startDesktop({
    resolveElectron: () => "C:\\missing\\electron.exe",
    fileExists: () => false,
    launch: () => { launched = true; },
    stderr: { write: (text) => { output += text; } },
  });

  assert.equal(result, 1);
  assert.equal(launched, false);
  assert.match(output, /Electron executable is missing: C:\\missing\\electron\.exe/u);
  assert.match(output, /Reinstall the runtime with: npm --prefix apps\/desktop rebuild electron --offline=false/u);
  assert.match(output, /security software's quarantine history/u);
});

test("dev launcher forwards arguments and termination signals, then removes its handlers", () => {
  const parent = new EventEmitter();
  parent.argv = ["node", "dev.cjs", "--inspect"];
  parent.platform = "win32";
  parent.pid = 42;
  const child = new EventEmitter();
  const calls = [];
  child.kill = (signal) => calls.push(signal);
  const launched = [];
  const result = startDesktop({
    resolveElectron: () => "C:\\electron.exe",
    fileExists: () => true,
    launch: (...args) => { launched.push(args); return child; },
    processRef: parent,
  });

  assert.equal(result, child);
  assert.deepEqual(launched[0], ["C:\\electron.exe", [require("node:path").resolve(__dirname, ".."), "--inspect"], { stdio: "inherit", windowsHide: false }]);
  parent.emit("SIGINT");
  assert.deepEqual(calls, ["SIGINT"]);
  child.emit("close", 0, null);
  assert.equal(parent.listenerCount("SIGINT"), 0);
  assert.equal(parent.listenerCount("SIGTERM"), 0);
  assert.equal(parent.exitCode, 0);
});

test("dev launcher promotes the Electron remote debugging switch before the app path", () => {
  const parent = new EventEmitter();
  parent.argv = ["node", "dev.cjs", "--remote-debugging-port=9223", "--fixture-mode"];
  parent.platform = "win32";
  parent.pid = 42;
  const child = new EventEmitter();
  child.kill = () => {};
  const launched = [];
  startDesktop({
    resolveElectron: () => "C:\\electron.exe",
    fileExists: () => true,
    launch: (...args) => { launched.push(args); return child; },
    processRef: parent,
  });
  assert.equal(launched[0][1][0], "--remote-debugging-port=9223");
  assert.equal(launched[0][1][1], require("node:path").resolve(__dirname, ".."));
  assert.equal(launched[0][1][2], "--fixture-mode");
  child.emit("close", 0, null);
});

test("dev launcher promotes the isolated profile switch before the app path", () => {
  const parent = new EventEmitter();
  parent.argv = ["node", "dev.cjs", "--user-data-dir=C:\\tmp\\isolated", "--remote-debugging-port", "9224", "--disable-gpu", "--fixture-mode"];
  parent.platform = "win32";
  parent.pid = 42;
  const child = new EventEmitter();
  child.kill = () => {};
  const launched = [];
  startDesktop({
    resolveElectron: () => "C:\\electron.exe",
    fileExists: () => true,
    launch: (...args) => { launched.push(args); return child; },
    processRef: parent,
  });
  assert.deepEqual(launched[0][1].slice(0, 4), ["--user-data-dir=C:\\tmp\\isolated", "--remote-debugging-port", "--disable-gpu", require("node:path").resolve(__dirname, "..")]);
  assert.equal(launched[0][1][4], "9224");
  assert.equal(launched[0][1][5], "--fixture-mode");
  child.emit("close", 0, null);
});

test("dev launcher reports a launch error without leaving signal handlers", () => {
  const parent = new EventEmitter();
  parent.argv = ["node", "dev.cjs"];
  parent.platform = "win32";
  const child = new EventEmitter();
  child.kill = () => {};
  let output = "";
  startDesktop({
    resolveElectron: () => "C:\\electron.exe",
    fileExists: () => true,
    launch: () => child,
    processRef: parent,
    stderr: { write: (text) => { output += text; } },
  });
  child.emit("error", new Error("EPERM"));
  assert.equal(parent.exitCode, 1);
  assert.equal(parent.listenerCount("SIGINT"), 0);
  assert.match(output, /Electron stopped before launch: EPERM/u);
});
