const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");

const runFile = promisify(execFile);
const KNOWN_AGENTS = new Set(["codex", "claude"]);

function pathModuleFor(platform) {
  if (platform === process.platform) return path;
  return platform === "win32" ? path.win32 : path.posix;
}

function readEnv(env, name) {
  if (!env || typeof env !== "object") return "";
  if (typeof env[name] === "string") return env[name];
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && typeof value === "string") return value;
  }
  return "";
}

function compareSemverDesc(left, right) {
  const parse = (value) => String(value || "").replace(/^v/iu, "").split(".").map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (b[index] || 0) - (a[index] || 0);
    if (diff !== 0) return diff;
  }
  return String(right).localeCompare(String(left));
}

function nvmNodeBinDirs(homedir, pathMod, fsImpl) {
  const root = pathMod.join(homedir, ".nvm", "versions", "node");
  try {
    if (typeof fsImpl.readdirSync !== "function") return [];
    return fsImpl.readdirSync(root)
      .filter((entry) => typeof entry === "string" && /^v?\d+/u.test(entry))
      .sort(compareSemverDesc)
      .map((version) => pathMod.join(root, version, "bin"));
  } catch {
    return [];
  }
}

function collectCandidateDirectories({ isWindows, pathMod, env, homedir, fsImpl }) {
  const pathEntries = readEnv(env, "PATH").split(pathMod.delimiter);
  const voltaHome = readEnv(env, "VOLTA_HOME").trim();
  const nvmBin = readEnv(env, "NVM_BIN").trim();
  const appData = readEnv(env, "APPDATA").trim();
  const localAppData = readEnv(env, "LOCALAPPDATA").trim();

  const rawDirectories = [
    ...pathEntries,
    pathMod.join(homedir, ".local", "bin"),
    pathMod.join(homedir, ".npm-global", "bin"),
    voltaHome ? pathMod.join(voltaHome, "bin") : pathMod.join(homedir, ".volta", "bin"),
    ...(isWindows
      ? [
          appData ? pathMod.join(appData, "npm") : "",
          localAppData ? pathMod.join(localAppData, "Microsoft", "WinGet", "Links") : "",
          localAppData ? pathMod.join(localAppData, "Programs", "claude") : "",
        ]
      : [
          nvmBin,
          "/opt/homebrew/bin",
          "/usr/local/bin",
          pathMod.join(homedir, ".claude", "local"),
          ...nvmNodeBinDirs(homedir, pathMod, fsImpl),
          "/usr/bin",
        ]),
  ];

  const directories = [];
  const seen = new Set();
  for (const raw of rawDirectories) {
    const directory = String(raw || "").trim();
    if (!directory || !pathMod.isAbsolute(directory)) continue;
    const key = isWindows ? directory.toLowerCase() : directory;
    if (seen.has(key)) continue;
    seen.add(key);
    directories.push(directory);
  }
  return directories;
}

function findAgentBinary(id, options = {}) {
  if (!KNOWN_AGENTS.has(id)) return null;

  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const isWindows = platform === "win32";
  const pathMod = pathModuleFor(platform);
  const env = options.env || process.env;
  const homedir = options.homedir || os.homedir();
  const fsImpl = options.fsImpl || fs;

  const configured = readEnv(env, id === "codex" ? "MY_MATE_CODEX_BIN" : "MY_MATE_CLAUDE_CODE_EXECUTABLE").trim();
  const directories = collectCandidateDirectories({ isWindows, pathMod, env, homedir, fsImpl });
  const name = isWindows ? `${id}.exe` : id;
  const candidates = directories.map((directory) => pathMod.join(directory, name));

  if (isWindows && id === "codex" && ["x64", "arm64"].includes(arch)) {
    // npm's cmd shim points to a native named binary. Resolve it without a shell.
    const platformPackage = `@openai/codex-win32-${arch}`;
    const target = arch === "x64" ? "x86_64-pc-windows-msvc" : "aarch64-pc-windows-msvc";
    const npmCandidates = directories.flatMap((directory) => {
      const modules = pathMod.join(directory, "node_modules");
      return [
        pathMod.join(modules, "@openai", "codex", "node_modules", platformPackage, "vendor", target, "bin", name),
        pathMod.join(modules, platformPackage, "vendor", target, "bin", name),
      ];
    });
    candidates.unshift(...npmCandidates);
  }

  if (configured && pathMod.isAbsolute(configured) && (!isWindows || pathMod.extname(configured).toLowerCase() === ".exe")) {
    candidates.unshift(configured);
  }

  for (const candidate of candidates) {
    try {
      const binary = fsImpl.realpathSync(candidate);
      if (!fsImpl.statSync(binary).isFile()) continue;
      if (isWindows) {
        if (pathMod.extname(binary).toLowerCase() !== ".exe") continue;
        fsImpl.accessSync(binary, fs.constants.F_OK);
      } else {
        fsImpl.accessSync(binary, fs.constants.X_OK);
      }
      return binary;
    } catch {
      // Try the next install location.
    }
  }
  return null;
}

function agentInstallGuidance(id, options = {}) {
  const platform = options.platform || process.platform;
  if (id === "codex") {
    return {
      id: "codex",
      name: "Codex CLI",
      installCommand: platform === "darwin"
        ? "brew install --cask codex  # or: npm install -g @openai/codex"
        : "npm install -g @openai/codex",
      loginCommand: "codex login",
      statusCommand: "codex login status",
      docsUrl: "https://github.com/openai/codex",
      summary: "Install Codex CLI and sign in by running `codex login` in your terminal.",
    };
  }
  if (id === "claude") {
    return {
      id: "claude",
      name: "Claude Code",
      installCommand: platform === "win32"
        ? "irm https://claude.ai/install.ps1 | iex"
        : "curl -fsSL https://claude.ai/install.sh | bash",
      loginCommand: "claude auth login",
      statusCommand: "claude auth status",
      docsUrl: "https://docs.anthropic.com/en/docs/claude-code",
      summary: "Install Claude Code and sign in by running `claude auth login` in your terminal.",
    };
  }
  return null;
}

async function probeAgent(id, options = {}) {
  const platform = options.platform || process.platform;
  const guidance = agentInstallGuidance(id, { platform });
  const findBinaryImpl = options.findBinaryImpl || findAgentBinary;
  const runFileImpl = options.runFileImpl || runFile;
  const homedir = options.homedir || os.homedir();

  const executable = findBinaryImpl(id, options);
  if (!executable) {
    return guidance ? { id, status: "not_installed", guidance } : { id, status: "not_installed" };
  }

  const execOptions = { cwd: homedir, timeout: 4000, maxBuffer: 64 * 1024, windowsHide: true };
  const [versionResult, authResult] = await Promise.allSettled([
    runFileImpl(executable, ["--version"], execOptions),
    runFileImpl(executable, id === "codex" ? ["login", "status"] : ["auth", "status"], execOptions),
  ]);

  const version = versionResult.status === "fulfilled"
    ? String(versionResult.value?.stdout || "").match(/\b\d+\.\d+\.\d+(?:-[\w.]+)?\b/u)?.[0] || null
    : null;
  const auth = authResult.status === "fulfilled" ? authResult.value : authResult.reason;
  let status = "unverified";
  if (id === "codex") {
    const output = `${auth?.stdout || ""}\n${auth?.stderr || ""}`;
    if (authResult.status === "fulfilled" && /logged in using/iu.test(output)) status = "signed_in";
    if (/not logged in/iu.test(output)) status = "needs_sign_in";
  } else {
    try {
      const loggedIn = JSON.parse(String(auth?.stdout || "")).loggedIn;
      if (loggedIn === true && authResult.status === "fulfilled") status = "signed_in";
      if (loggedIn === false) status = "needs_sign_in";
    } catch {
      // Report an unverified status without returning CLI output.
    }
  }
  return { id, executable, version, status, ...(guidance ? { guidance } : {}) };
}

function discoverLocalAgents(options = {}) {
  return Promise.all([probeAgent("codex", options), probeAgent("claude", options)]);
}

module.exports = {
  discoverLocalAgents,
  findAgentBinary,
  probeAgent,
  agentInstallGuidance,
};
