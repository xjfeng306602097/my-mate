const { spawn } = require("node:child_process");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, safeStorage } = require("electron");
const { ServiceSecretVault } = require("../src/service-secret-vault.cjs");

const userDataPath = process.env.MY_MATE_DESKTOP_USER_DATA_DIR || process.env.MY_MATE_DESKTOP_USER_DATA || path.join(process.env.APPDATA || "", "@my-mate", "desktop");
app.setPath("userData", userDataPath);
app.whenReady().then(async () => {
  try {
    const vault = new ServiceSecretVault({ userDataPath: app.getPath("userData"), safeStorage });
    const secret = await vault.readExisting();
    const repoRoot = path.resolve(__dirname, "..", "..", "..");
    const tsxLoader = path.join(repoRoot, "services", "control-plane", "node_modules", "tsx", "dist", "loader.mjs");
    const headless = process.argv.includes("--headless");
    const memoryLifecycle = process.argv.includes("--memory-lifecycle");
    const benchIndex = process.argv.indexOf("--bench");
    const script = headless
      ? ["scripts/headless-smoke.mjs", "--live"]
      : memoryLifecycle ? ["services/control-plane/scripts/bench/live-memory-lifecycle.ts"]
      : benchIndex >= 0 ? ["services/control-plane/scripts/bench/cli.ts", ...process.argv.slice(benchIndex + 1)]
        : ["services/control-plane/scripts/live-provider-short.ts"];
    const child = spawn(headless || memoryLifecycle || benchIndex >= 0 ? "node" : process.execPath, ["--experimental-sqlite", "--import", pathToFileURL(tsxLoader).href, ...script], {
      cwd: repoRoot,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", MY_MATE_PROVIDER_SECRET_KEY: secret },
      stdio: ["ignore", "inherit", "inherit"], windowsHide: true,
    });
    child.once("error", () => app.exit(1));
    child.once("exit", (code) => app.exit(code ?? 1));
  } catch (error) {
    process.stderr.write(`live-provider-vault-unavailable: ${error instanceof Error ? error.message : String(error)}\n`);
    app.exit(1);
  }
});
