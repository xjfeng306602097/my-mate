// Execute the actual Studio module graph in Electron, not extracted functions.
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const output = path.resolve(process.env.MY_MATE_STARTUP_SMOKE_OUTPUT || "output/studio-startup-smoke");
app.setPath("userData", path.join(output, "profile"));
app.whenReady().then(async () => {
  fs.mkdirSync(output, { recursive: true });
  const window = new BrowserWindow({ show: false, width: 1440, height: 960, webPreferences: { contextIsolation: true, nodeIntegration: false } });
  const errors = [];
  window.webContents.on("console-message", (_event, level, message) => { if (level >= 3) errors.push(message); });
  try {
    await window.loadURL(process.env.MY_MATE_STARTUP_SMOKE_URL || "http://127.0.0.1:6374");
    await new Promise(resolve => setTimeout(resolve, 5000));
    const state = await window.webContents.executeJavaScript(`({ text: document.body.innerText.slice(0, 1000), controls: document.querySelectorAll('button,textarea,input').length })`);
    fs.writeFileSync(path.join(output, "page.png"), (await window.webContents.capturePage()).toPNG());
    const result = { ...state, errors, ok: state.controls > 0 && !errors.some(error => /ReferenceError|SyntaxError|TypeError/.test(error)) };
    fs.writeFileSync(path.join(output, "report.json"), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result));
    app.exit(result.ok ? 0 : 1);
  } catch (error) { console.error(error); app.exit(1); }
});
