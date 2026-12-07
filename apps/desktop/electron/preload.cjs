const { contextBridge, ipcRenderer } = require("electron");

const desktopApi = Object.freeze({
  getHostInfo: () => ipcRenderer.invoke("my-mate:host:info"),
  discoverLocalAgents: () => ipcRenderer.invoke("my-mate:local-agents:discover"),
  getServiceStatus: () => ipcRenderer.invoke("my-mate:services:status"),
  restartServices: () => ipcRenderer.invoke("my-mate:services:restart"),
  remote: Object.freeze({ control: (request) => ipcRenderer.invoke("my-mate:remote:control", request) }),
  getServiceLogs: (request) => ipcRenderer.invoke("my-mate:services:logs", request),
  credentials: Object.freeze({
    getStudioBearerStatus: () => ipcRenderer.invoke("my-mate:credentials:get-studio-bearer-status"),
    setStudioBearer: (token) => ipcRenderer.invoke("my-mate:credentials:set-studio-bearer", token),
    clearStudioBearer: () => ipcRenderer.invoke("my-mate:credentials:clear-studio-bearer"),
  }),
  onServiceStatus: (callback) => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, status) => callback(status);
    ipcRenderer.on("my-mate:services:status", listener);
    return () => ipcRenderer.removeListener("my-mate:services:status", listener);
  },
  dialog: Object.freeze({
    onRequest: (callback) => {
      if (typeof callback !== "function") return () => {};
      const listener = (_event, request) => callback(request);
      ipcRenderer.on("my-mate:dialog:request", listener);
      return () => ipcRenderer.removeListener("my-mate:dialog:request", listener);
    },
    respond: (response) => ipcRenderer.invoke("my-mate:dialog:respond", response),
  }),
  application: Object.freeze({
    open: (request) => ipcRenderer.invoke("my-mate:application:open", request),
  }),
  capability: Object.freeze({
    execute: (request) => ipcRenderer.invoke("my-mate:capability:execute", request),
    focusPending: (request) => ipcRenderer.invoke("my-mate:capability:focus-pending", request),
    approve: (request) => ipcRenderer.invoke("my-mate:capability:approve", request),
  }),
  runtime: Object.freeze({
    status: () => ipcRenderer.invoke("my-mate:runtime:status"),
    provision: () => ipcRenderer.invoke("my-mate:runtime:provision"),
  }),
  mcp: Object.freeze({
    configure: (request) => ipcRenderer.invoke("my-mate:mcp:configure", request),
    control: (request) => ipcRenderer.invoke("my-mate:mcp:control", request),
  }),
  plugins: Object.freeze({
    manage: (request) => ipcRenderer.invoke("my-mate:plugins:manage", request),
  }),
  workspace: Object.freeze({
    get: () => ipcRenderer.invoke("my-mate:workspace:get"),
    projects: (request) => ipcRenderer.invoke("my-mate:workspace:projects", request),
    choose: () => ipcRenderer.invoke("my-mate:workspace:choose"),
    create: (request) => ipcRenderer.invoke("my-mate:workspace:create", request),
    select: (request) => ipcRenderer.invoke("my-mate:workspace:select", request),
    moveTask: (request) => ipcRenderer.invoke("my-mate:workspace:move-task", request),
    archiveProject: (request) => ipcRenderer.invoke("my-mate:workspace:archive-project", request),
    list: (request) => ipcRenderer.invoke("my-mate:workspace:list", request),
    references: (request) => ipcRenderer.invoke("my-mate:workspace:references", request),
    readText: (request) => ipcRenderer.invoke("my-mate:workspace:read-text", request),
    authorize: (request) => ipcRenderer.invoke("my-mate:workspace:authorize", request),
    revoke: (request) => ipcRenderer.invoke("my-mate:workspace:revoke", request),
    applyChangeSet: (request) => ipcRenderer.invoke("my-mate:workspace:apply-change-set", request),
    publishPullRequest: (request) => ipcRenderer.invoke("my-mate:workspace:publish-pull-request", request),
    openExternal: (request) => ipcRenderer.invoke("my-mate:workspace:open-external", request),
    preview: (request) => ipcRenderer.invoke("my-mate:workspace:preview", request),
  }),
  preview: Object.freeze({
    mount: (request) => ipcRenderer.invoke("my-mate:preview:mount", request),
    unmount: (request) => ipcRenderer.invoke("my-mate:preview:unmount", request),
    setBounds: (request) => ipcRenderer.invoke("my-mate:preview:bounds", request),
    state: (request) => ipcRenderer.invoke("my-mate:preview:state", request),
    newTab: (request) => ipcRenderer.invoke("my-mate:preview:new-tab", request),
    switchTab: (request) => ipcRenderer.invoke("my-mate:preview:switch-tab", request),
    closeTab: (request) => ipcRenderer.invoke("my-mate:preview:close-tab", request),
    reopenTab: (request) => ipcRenderer.invoke("my-mate:preview:reopen-tab", request),
    setZoom: (request) => ipcRenderer.invoke("my-mate:preview:zoom", request),
    navigate: (request) => ipcRenderer.invoke("my-mate:preview:navigate", request),
    reload: (request) => ipcRenderer.invoke("my-mate:preview:reload", request),
    back: (request) => ipcRenderer.invoke("my-mate:preview:back", request),
    forward: (request) => ipcRenderer.invoke("my-mate:preview:forward", request),
    setViewport: (request) => ipcRenderer.invoke("my-mate:preview:viewport", request),
    console: (request) => ipcRenderer.invoke("my-mate:preview:console", request),
    networkFailures: (request) => ipcRenderer.invoke("my-mate:preview:network-failures", request),
    screenshot: (request) => ipcRenderer.invoke("my-mate:preview:screenshot", request),
    openDevTools: (request) => ipcRenderer.invoke("my-mate:preview:devtools", request),
    openExternal: (request) => ipcRenderer.invoke("my-mate:preview:open-external", request),
    close: (request) => ipcRenderer.invoke("my-mate:preview:close", request),
    closeTask: (request) => ipcRenderer.invoke("my-mate:preview:close-task", request),
    allowOrigin: (request) => ipcRenderer.invoke("my-mate:preview:allow-origin", request),
    openBlocked: (request) => ipcRenderer.invoke("my-mate:preview:open-blocked", request),
    onEvent: (callback) => {
      if (typeof callback !== "function") return () => {};
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("my-mate:preview:event", listener);
      return () => ipcRenderer.removeListener("my-mate:preview:event", listener);
    },
  }),
  browser: Object.freeze({
    workspaceData: (request) => ipcRenderer.invoke("my-mate:browser:workspace-data", request),
    sessions: (request) => ipcRenderer.invoke("my-mate:browser:sessions", request),
    pause: (request) => ipcRenderer.invoke("my-mate:browser:pause", request),
    resume: (request) => ipcRenderer.invoke("my-mate:browser:resume", request),
    close: (request) => ipcRenderer.invoke("my-mate:browser:close", request),
    revokeSite: (request) => ipcRenderer.invoke("my-mate:browser:revoke-site", request),
    preferences: () => ipcRenderer.invoke("my-mate:browser:preferences"),
    setDefaultMode: (request) => ipcRenderer.invoke("my-mate:browser:set-default-mode", request),
    onEvent: (callback) => {
      if (typeof callback !== "function") return () => {};
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("my-mate:browser:event", listener);
      return () => ipcRenderer.removeListener("my-mate:browser:event", listener);
    },
  }),
});

contextBridge.exposeInMainWorld("myMateDesktop", desktopApi);
