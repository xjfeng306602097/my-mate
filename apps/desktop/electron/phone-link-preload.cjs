const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("phoneLink", {
  receive(callback) { ipcRenderer.on("my-mate:phone-link:out", (_event, message) => callback(message)); },
  send(message) { ipcRenderer.send("my-mate:phone-link:in", message); },
});
