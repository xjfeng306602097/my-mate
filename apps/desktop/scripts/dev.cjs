const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { desktopLoopbackEndpoints } = require("../src/service-supervisor.cjs");

async function occupiedDesktopPorts(environment) {
  const endpoints = desktopLoopbackEndpoints(environment);
  const ports = [endpoints.controlPlanePort, endpoints.gatewayPort, endpoints.studioPort];
  const occupied = await Promise.all(ports.map(port => new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => { socket.destroy(); resolve(port); });
    socket.once("error", error => {
      socket.destroy();
      if (error.code === "ECONNREFUSED") resolve(null);
      else reject(new Error(`Could not check Desktop port ${port}: ${error.code || error.message}`));
    });
    socket.setTimeout(1000, () => {
      socket.destroy();
      reject(new Error(`Could not verify whether Desktop port ${port} is free.`));
    });
  })));
  return occupied.filter(port => port !== null);
}

async function startFreshDesktop(options = {}) {
  const stderr = options.stderr || process.stderr;
  const environment = options.environment || options.processRef?.env || process.env;
  try {
    const occupied = await (options.occupiedDesktopPorts || occupiedDesktopPorts)(environment);
    if (occupied.length) {
      stderr.write(`My Mate source startup refused: local port(s) ${occupied.join(", ")} are already in use.\n` +
        "The existing Desktop or services may still be running old code. Exit My Mate from the system tray, then rerun this command.\n");
      return 1;
    }
  } catch (error) {
    stderr.write(`Could not verify a fresh Desktop startup: ${error.message}\n`);
    return 1;
  }
  return startDesktop({ ...options, environment });
}

function missingElectronMessage(executable) {
  return [
    `Electron executable is missing: ${executable || "unable to resolve Electron"}`,
    "Reinstall the runtime with: npm --prefix apps/desktop rebuild electron --offline=false",
    "If it is still missing after reinstalling, check your security software's quarantine history.",
  ].join("\n");
}

function startDesktop(options = {}) {
  const resolveElectron = options.resolveElectron || (() => require("electron"));
  const fileExists = options.fileExists || existsSync;
  const launch = options.launch || spawn;
  const stderr = options.stderr || process.stderr;
  const processRef = options.processRef || process;
  const appDirectory = options.appDirectory || path.resolve(__dirname, "..");
  let executable = "";

  try {
    executable = resolveElectron();
  } catch {
    stderr.write(`${missingElectronMessage(executable)}\n`);
    return 1;
  }
  if (typeof executable !== "string" || !fileExists(executable)) {
    stderr.write(`${missingElectronMessage(executable)}\n`);
    return 1;
  }

  let child;
  try {
    const appArgs = processRef.argv.slice(2);
    // Electron CLI switches must precede the app path. Keep arbitrary app
    // arguments after it, but promote switches used by isolated desktop E2E
    // launches so Electron honors the profile and opens the CDP listener.
    const electronSwitches = appArgs.filter((argument) => /^(?:--remote-debugging-port|--user-data-dir|--disable-gpu)(?:=|$)/u.test(argument));
    const applicationArgs = appArgs.filter((argument) => !electronSwitches.includes(argument));
    child = launch(executable, [...electronSwitches, appDirectory, ...applicationArgs], {
      stdio: "inherit", windowsHide: false,
      ...(options.environment ? { env: options.environment } : {}),
    });
  } catch (error) {
    stderr.write(`Could not start Electron: ${error.message}\n`);
    return 1;
  }
  const signals = ["SIGINT", "SIGTERM", ...(processRef.platform === "win32" ? [] : ["SIGUSR2"])];
  let childClosed = false;
  const handlers = new Map(signals.map((signal) => [signal, () => {
    if (!childClosed) child.kill(signal);
  }]));
  const removeHandlers = () => handlers.forEach((handler, signal) => processRef.removeListener(signal, handler));
  handlers.forEach((handler, signal) => processRef.on(signal, handler));
  child.once("error", (error) => {
    removeHandlers();
    stderr.write(`Electron stopped before launch: ${error.message}\n`);
    processRef.exitCode = 1;
  });
  child.once("close", (code, signal) => {
    childClosed = true;
    removeHandlers();
    if (signal) processRef.kill(processRef.pid, signal);
    else processRef.exitCode = Number.isInteger(code) ? code : 1;
  });
  return child;
}

if (require.main === module) {
  void startFreshDesktop().then(result => {
    if (typeof result === "number") process.exitCode = result;
  }).catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}

module.exports = { missingElectronMessage, startDesktop, startFreshDesktop, occupiedDesktopPorts };
