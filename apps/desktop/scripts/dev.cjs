const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const path = require("node:path");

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
    child = launch(executable, [...electronSwitches, appDirectory, ...applicationArgs], { stdio: "inherit", windowsHide: false });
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
  const result = startDesktop();
  if (typeof result === "number") process.exitCode = result;
}

module.exports = { missingElectronMessage, startDesktop };
