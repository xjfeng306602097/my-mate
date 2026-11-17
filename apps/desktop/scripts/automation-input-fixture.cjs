const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.commandLine.appendSwitch("force-renderer-accessibility");

app.whenReady().then(async () => {
  const window = new BrowserWindow({ width: 760, height: 480, title: "My Mate Desktop Input Smoke", webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
  await window.loadFile(path.resolve(__dirname, "../../../services/control-plane/test/fixtures/automation-preview.html"));
  window.setTitle("My Mate Desktop Input Smoke");
  window.show();
  window.focus();
});
app.on("window-all-closed", () => app.quit());
