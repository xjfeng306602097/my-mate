const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRemoteBackground } = require("../src/remote-background.cjs");
const source = fs.readFileSync(path.join(__dirname, "../electron/main.cjs"), "utf8");

test("remote tray offers explicit disable and quit, and closing the enabled window only hides it", async () => {
  let menu, quit = 0, disabled = 0, revealed = 0;
  const tray = createRemoteBackground({ app: { quit: () => quit++ }, Tray: class {
    setToolTip() {} setContextMenu(value) { menu = value; } on(event, handler) { assert.equal(event, "double-click"); this.reveal = handler; }
  }, Menu: { buildFromTemplate: value => value }, nativeImage: { createFromBitmap: bytes => { assert.equal(bytes.length, 1024); return {}; } },
  reveal: () => revealed++, disable: async () => disabled++ });
  menu[0].click(); tray.reveal(); menu[1].click(); menu[3].click(); await Promise.resolve();
  assert.deepEqual({ quit, disabled, revealed }, { quit: 1, disabled: 1, revealed: 2 });
  const close = source.match(/window\.on\("close", \(event\) => \{[\s\S]*?\n  \}\);/u)?.[0]; assert.ok(close);
  let handler; const events = [];
  const context = { window: { on: (_event, callback) => { handler = callback; }, hide: () => events.push("hide") }, quitting: false, remoteTray: {}, remoteAccessHost: { status: () => ({ enabled: true }) } };
  vm.runInNewContext(close, context); handler({ preventDefault: () => events.push("prevent") }); assert.deepEqual(events, ["prevent", "hide"]);
  events.length = 0; context.quitting = true; handler({ preventDefault: () => events.push("prevent") }); assert.deepEqual(events, []);
});

test("phone management IPC requires the trusted Studio sender and never accepts network callers", async () => {
  const ipc = source.match(/ipcMain\.handle\("my-mate:remote:control", async \(event, request\) => \{[\s\S]*?\n  \}\);/u)?.[0]; assert.ok(ipc);
  let handler; const calls = [];
  vm.runInNewContext(ipc, { ipcMain: { handle: (_name, callback) => { handler = callback; } },
    assertTrustedSender: event => { if (!event.trusted) throw new Error("Untrusted sender"); },
    remoteAccessHost: { status: () => ({ enabled: false }), configure: async input => calls.push(input), issuePairing: () => ({ code: "test-only" }), revoke: id => calls.push(id) },
    desktopPhoneLink: null, phoneAccessStatus: () => ({ enabled: false }), syncRemoteBackground: () => calls.push("sync"), app: { isPackaged: false } });
  await assert.rejects(handler({}, { action: "pair" }), /Untrusted/); assert.deepEqual(calls, []);
  await assert.rejects(handler({}, { action: "qr" }), /Untrusted/);
  await assert.rejects(handler({}, { action: "qr-lan", address: "192.168.0.1" }), /Untrusted/);
  await assert.rejects(handler({}, { action: "qr-https" }), /Untrusted/);
  await assert.rejects(handler({ trusted: true }, { action: "unknown" }), /Unknown/);
  await handler({ trusted: true }, { action: "configure", enabled: true, publicOrigin: "https://pc.example.ts.net", apiKey: "ignored" });
  assert.equal(JSON.stringify(calls[0]), JSON.stringify({ enabled: true, publicOrigin: "https://pc.example.ts.net" })); assert.equal(calls[1], "sync");
  assert.equal((await handler({ trusted: true }, { action: "pair" })).code, "test-only");
  await assert.rejects(handler({ trusted: true }, { action: "startup", enabled: true }), /installed Desktop/);
});
