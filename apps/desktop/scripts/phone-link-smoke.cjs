const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");
const { app, BrowserWindow, ipcMain } = require("electron");
const { WebSocketServer } = require("ws");
const qr = require("qrcode-generator");
const { createSignalServer } = require("../../../services/phone-link/signal.cjs");
const { DesktopPhoneLink } = require("../src/phone-link.cjs");
const { loadIdentity, signedAnswer } = require("../src/phone-link-auth.cjs");
const { RemoteAccessHost } = require("../src/remote-access-host.cjs");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-phone-smoke-"));
app.setPath("userData", root);
app.on("window-all-closed", () => {});
const timer = setTimeout(() => { console.error("Phone link smoke timed out"); app.exit(1); }, 55_000);
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));
const files = new Map([
  ["/link-transport.js", path.join(__dirname, "../../studio/mobile/link-transport.js")],
  ["/phone-link-wire.js", path.join(__dirname, "../electron/phone-link-wire.js")],
  ["/jsqr.js", require.resolve("../../mobile/remote-android/node_modules/jsqr")],
]);
const options = { show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } };
const artifact = Buffer.from("手机产物校验\n".repeat(4000));

async function run() {
  let desktop, remote, gateway, signal, website, upstream;
  const windows = [];
  try {
    const token = randomBytes(32).toString("base64url");
    signal = createSignalServer({ enrollmentKey: token });
    const relay = (await listen(signal.server)).replace("http:", "ws:");
    const identity = { principal: { principal_id: "fixture" }, selected_workspace: { workspace_id: "workspace" }, permissions: ["gate.resolve", "mission.edit"] };
    gateway = http.createServer((req, res) => {
      if (req.url.endsWith("/download")) { res.setHeader("content-type", "application/octet-stream"); res.end(artifact); return; }
      res.setHeader("content-type", "application/json");
      const result = req.url === "/api/auth/me" ? identity : req.url.endsWith("/state")
        ? { provider_connection_id: "fixture-provider", model: "fixture-model" }
        : { items: [{ session_id: "fixture-chat", title: "手机接续测试" }] };
      res.end(JSON.stringify(result));
    });
    upstream = new WebSocketServer({ server: gateway });
    upstream.on("connection", socket => socket.on("message", raw => {
      const command = JSON.parse(raw);
      socket.send(JSON.stringify({ type: "conversation.idle", request_id: command.request_id, command: command.type }));
    }));
    const base = await listen(gateway);
    remote = new RemoteAccessHost({ storeFile: path.join(root, "devices.json"), gatewayBaseUrl: base,
      controlPlaneBaseUrl: base, bridgeToken: "fixture-only", getBearerToken: () => "fixture-user",
      onRevoke: id => desktop.revoke(id) });
    await remote.configure({ enabled: true, publicOrigin: "" });

    const hostWindow = new BrowserWindow({ ...options, webPreferences: { ...options.webPreferences,
      preload: path.join(__dirname, "../electron/phone-link-preload.cjs") } });
    windows.push(hostWindow);
    hostWindow.webContents.on("console-message", (_event, details) => { if (details.level === "error") console.error("RTC renderer:", details.message); });
    await hostWindow.loadFile(path.join(__dirname, "../electron/phone-link.html"));
    assert.equal(await hostWindow.webContents.executeJavaScript("typeof MyMatePhoneWire?.createWire"), "function");
    let approvals = 0;
    let confirm;
    const hostIdentity = loadIdentity(path.join(root, "key"), Buffer.from, String);
    desktop = new DesktopPhoneLink({ remote, identity: hostIdentity, origin: relay, enrollmentKey: token,
      emit: message => hostWindow.webContents.send("my-mate:phone-link:out", message),
      confirm: () => { approvals++; return new Promise(resolve => { confirm = resolve; }); },
    });
    ipcMain.on("my-mate:phone-link:in", (event, msg) => {
      assert.equal(event.sender, hostWindow.webContents);
      if (msg.type === "answer") desktop.answer(msg.attempt, msg.sdp);
      if (msg.type === "close") desktop.closePeer(msg.attempt);
      if (msg.type === "frame") void desktop.frame(msg.attempt, msg.frame);
    });
    desktop.start();
    for (let i = 0; i < 100 && !desktop.ready; i++) await sleep(20);
    assert.ok(desktop.ready);
    const invitation = desktop.issue();
    const encoder = qr(0, "M"); encoder.addData(invitation.text); encoder.make();
    const image = encoder.createDataURL(4, 16);

    website = http.createServer((req, res) => {
      if (files.has(req.url)) { res.setHeader("content-type", "text/javascript"); res.end(fs.readFileSync(files.get(req.url))); return; }
      res.setHeader("content-type", "text/html"); res.end('<!doctype html><script src="/jsqr.js"></script><title>Phone fixture</title>');
    });
    const phoneUrl = await listen(website);
    const phone = async saved => {
      const window = new BrowserWindow(options); windows.push(window);
      await window.loadURL(phoneUrl);
      const execute = js => window.webContents.executeJavaScript(js);
      await execute(`(async () => {
        const { createPhoneTransport } = await import('/link-transport.js');
        window.saved = ${JSON.stringify(saved)};
        window.phone = createPhoneTransport({ saved, save: value => { window.saved = value; }, allowLocal: true, onStatus() {} });
      })()`);
      return { window, execute };
    };
    const first = await phone("");
    const decoded = await first.execute(`(async () => {
      const image = new Image(); image.src = ${JSON.stringify(image)}; await image.decode();
      const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext('2d'); context.drawImage(image,0,0);
      const bitmap = context.getImageData(0,0,image.width,image.height);
      return jsQR(bitmap.data, bitmap.width, bitmap.height)?.data;
    })()`);
    assert.equal(decoded, invitation.text);
    const probe = { nonce: randomUUID(), sdp: "fixture-offer" };
    const reply = "a=fingerprint:sha-256 A1:B2:C3";
    const signed = { sdp: reply, signature: signedAnswer(hostIdentity, probe, reply) };
    assert.deepEqual(await first.execute(`(async () => {
      const { parseInvitation, verifyAnswer } = await import('/link-transport.js');
      const link = parseInvitation(${JSON.stringify(decoded)}, true);
      const { nonce, sdp } = ${JSON.stringify(probe)};
      const answer = ${JSON.stringify(signed)};
      return Promise.all([
        verifyAnswer(link, nonce, sdp, answer),
        verifyAnswer(link, nonce, sdp, { ...answer, sdp: answer.sdp.replace('B2', 'B3') }),
        verifyAnswer(link, crypto.randomUUID(), sdp, answer),
        verifyAnswer(link, nonce, 'different offer', answer),
      ]);
    })()`), [true, false, false, false]);
    const paired = first.execute(`phone.pair(${JSON.stringify(decoded)})`);
    for (let i = 0; i < 160 && !confirm; i++) await sleep(50);
    assert.ok(confirm, "Desktop received pairing request from scanned QR");
    assert.equal(remote.store.publicDevices().length, 0, "No token before confirmation");
    confirm(true);
    await paired;
    const saved = await first.execute("saved");
    assert.ok(JSON.parse(saved).token);
    assert.equal(JSON.parse(saved).invite, undefined);
    assert.deepEqual(await first.execute("phone.request('/remote/api/sessions').then(r => r.json())"), { items: [{ session_id: "fixture-chat", title: "手机接续测试" }] });
    assert.match(await first.execute("phone.request('/api/registry/provider-connections').then(r => r.text()).catch(e => e.message)"), /请求不受支持/);
    assert.equal(await first.execute("phone.request('/remote/api/sessions/fixture-chat/artifacts/file/download').then(r => r.text())"), artifact.toString());
    assert.deepEqual(await first.execute(`(async () => {
      const identity = await phone.request('/remote/session').then(r => r.json());
      const socket = phone.open('/remote/api/sessions/fixture-chat/conversation', identity.csrf);
      return new Promise((resolve, reject) => {
        socket.onclose = () => reject(new Error('conversation socket closed'));
        socket.onopen = () => socket.send(JSON.stringify({ type:'conversation.send', request_id:'fixture-request', content:'测试' }));
        const messages = [];
        socket.onmessage = event => {
          messages.push(JSON.parse(event.data));
          if (messages.length === 1) socket.send(JSON.stringify({ type:'conversation.interrupt', request_id:'fixture-request' }));
          else { resolve(messages); socket.close(); }
        };
      });
    })()`), [
      { type: "conversation.idle", request_id: "fixture-request", command: "conversation.send" },
      { type: "conversation.idle", request_id: "fixture-request", command: "conversation.interrupt" },
    ]);
    first.window.destroy();
    const restarted = await phone(saved);
    const device = await restarted.execute("phone.request('/remote/session').then(r => r.json())");
    assert.equal(approvals, 1, "Reconnection does not prompt for approval again");
    remote.revoke(device.device.id);
    await sleep(250);
    const rejected = await restarted.execute("phone.request('/remote/session').then(r => r.status).catch(e => e.message)");
    assert.match(String(rejected), /失效/);
    assert.equal(await restarted.execute("saved"), "");
    const replay = await restarted.execute(`phone.pair(${JSON.stringify(decoded)}).then(() => 'paired').catch(e => e.message)`);
    assert.match(replay, /二维码已失效/);
  } finally {
    desktop?.stop();
    for (const window of windows) if (!window.isDestroyed()) window.destroy();
    for (const socket of upstream?.clients || []) socket.terminate();
    upstream?.close();
    gateway?.closeAllConnections(); gateway?.close();
    website?.closeAllConnections(); website?.close();
    await Promise.all([remote?.stop(), signal?.close()]);
    clearTimeout(timer);
  }
}

app.whenReady().then(run).then(() => {
  console.log("PASS: QR encode/decode, Desktop confirmation, encrypted RTC, scoped session/send/stop/download, process restart, revocation, replay rejection.");
  process.exit(0);
}, error => { console.error(error); app.exit(1); });
