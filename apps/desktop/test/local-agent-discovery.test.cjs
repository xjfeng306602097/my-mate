const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  discoverLocalAgents,
  findAgentBinary,
  probeAgent,
  agentInstallGuidance,
} = require("../src/local-agent-discovery.cjs");

function createFakeFs(files, dirs = {}) {
  const fileSet = new Set(files);
  return {
    realpathSync(candidate) {
      if (!fileSet.has(candidate)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return candidate;
    },
    statSync(candidate) {
      if (!fileSet.has(candidate)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return { isFile: () => true };
    },
    accessSync(candidate) {
      if (!fileSet.has(candidate)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    },
    readdirSync(dir) {
      if (!(dir in dirs)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return dirs[dir];
    },
  };
}

test("findAgentBinary discovers macOS and Linux binaries across Homebrew, npm-global, .local/bin, Volta, and NVM", () => {
  const homebrewFs = createFakeFs(["/opt/homebrew/bin/codex", "/Users/dev/.local/bin/claude"]);
  assert.equal(
    findAgentBinary("codex", {
      platform: "darwin",
      homedir: "/Users/dev",
      env: { PATH: "/usr/bin" },
      fsImpl: homebrewFs,
    }),
    "/opt/homebrew/bin/codex",
  );
  assert.equal(
    findAgentBinary("claude", {
      platform: "darwin",
      homedir: "/Users/dev",
      env: { PATH: "/usr/bin" },
      fsImpl: homebrewFs,
    }),
    "/Users/dev/.local/bin/claude",
  );

  // Linux ~/.npm-global/bin discovery
  const npmGlobalFs = createFakeFs(["/home/dev/.npm-global/bin/codex"]);
  assert.equal(
    findAgentBinary("codex", {
      platform: "linux",
      homedir: "/home/dev",
      env: { PATH: "/usr/bin" },
      fsImpl: npmGlobalFs,
    }),
    "/home/dev/.npm-global/bin/codex",
  );

  // NVM & Volta paths in PATH and standard install dirs
  const voltaPath = "/home/dev/.volta/bin/codex";
  assert.equal(
    findAgentBinary("codex", {
      platform: "linux",
      homedir: "/home/dev",
      env: { PATH: "/home/dev/.volta/bin:/usr/bin" },
      fsImpl: createFakeFs([voltaPath]),
    }),
    voltaPath,
  );

  const nvmFs = createFakeFs(
    [
      "/home/dev/.nvm/versions/node/v20.11.0/bin/codex",
      "/home/dev/.nvm/versions/node/v22.14.0/bin/codex",
    ],
    {
      "/home/dev/.nvm/versions/node": ["v20.11.0", "v22.14.0"],
    },
  );
  assert.equal(
    findAgentBinary("codex", {
      platform: "linux",
      homedir: "/home/dev",
      env: { PATH: "/usr/bin" },
      fsImpl: nvmFs,
    }),
    "/home/dev/.nvm/versions/node/v22.14.0/bin/codex",
  );

  // Env override takes precedence on POSIX
  const overrideFs = createFakeFs(["/custom/bin/claude", "/usr/local/bin/claude"]);
  assert.equal(
    findAgentBinary("claude", {
      platform: "darwin",
      homedir: "/Users/dev",
      env: { MY_MATE_CLAUDE_CODE_EXECUTABLE: "/custom/bin/claude", PATH: "/usr/local/bin" },
      fsImpl: overrideFs,
    }),
    "/custom/bin/claude",
  );

  // Unknown agent id returns null
  assert.equal(findAgentBinary("unknown", { platform: "linux", fsImpl: homebrewFs }), null);
});

test("findAgentBinary discovers Windows native codex vendor binary and real temp executables", (t) => {
  const vendorPath = "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe";
  assert.equal(
    findAgentBinary("codex", {
      platform: "win32",
      arch: "x64",
      homedir: "C:\\Users\\dev",
      env: { APPDATA: "C:\\Users\\dev\\AppData\\Roaming", PATH: "" },
      fsImpl: createFakeFs([vendorPath]),
    }),
    vendorPath,
  );

  // Rejects non-.exe env override on Windows
  assert.equal(
    findAgentBinary("codex", {
      platform: "win32",
      arch: "x64",
      homedir: "C:\\Users\\dev",
      env: { MY_MATE_CODEX_BIN: "C:\\tools\\codex.cmd", PATH: "" },
      fsImpl: createFakeFs(["C:\\tools\\codex.cmd"]),
    }),
    null,
  );

  // Real filesystem check on current host platform
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-agent-disc-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binDir = path.join(root, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, process.platform === "win32" ? "claude.exe" : "claude");
  fs.writeFileSync(file, "stub");
  if (process.platform !== "win32") fs.chmodSync(file, 0o755);

  assert.equal(
    findAgentBinary("claude", { homedir: root, env: { PATH: "" } }),
    fs.realpathSync(file),
  );
});

test("agentInstallGuidance returns crisp platform-aware install and login instructions", () => {
  const codexMac = agentInstallGuidance("codex", { platform: "darwin" });
  assert.equal(codexMac.id, "codex");
  assert.match(codexMac.installCommand, /brew|npm/u);
  assert.equal(codexMac.loginCommand, "codex login");
  assert.equal(codexMac.statusCommand, "codex login status");

  const claudeWin = agentInstallGuidance("claude", { platform: "win32" });
  assert.equal(claudeWin.id, "claude");
  assert.match(claudeWin.installCommand, /install\.ps1/u);
  assert.equal(claudeWin.loginCommand, "claude auth login");

  const claudeLinux = agentInstallGuidance("claude", { platform: "linux" });
  assert.match(claudeLinux.installCommand, /install\.sh/u);

  assert.equal(agentInstallGuidance("nonexistent"), null);
});

test("probeAgent and discoverLocalAgents parse versions, sign-in states, and missing binaries deterministically", async () => {
  const calls = [];
  const results = await discoverLocalAgents({
    platform: "darwin",
    homedir: "/Users/dev",
    findBinaryImpl: (id) => (id === "codex" ? "/opt/homebrew/bin/codex" : "/Users/dev/.local/bin/claude"),
    runFileImpl: async (executable, args, options) => {
      calls.push({ executable, args, options });
      if (executable.endsWith("codex")) {
        if (args[0] === "--version") return { stdout: "codex-cli 0.42.1\n", stderr: "" };
        return { stdout: "Logged in using ChatGPT\n", stderr: "" };
      }
      if (args[0] === "--version") return { stdout: "1.2.3 (Claude Code)\n", stderr: "" };
      return { stdout: JSON.stringify({ loggedIn: false }), stderr: "" };
    },
  });

  assert.equal(results.length, 2);
  assert.equal(results[0].id, "codex");
  assert.equal(results[0].status, "signed_in");
  assert.equal(results[0].version, "0.42.1");
  assert.equal(results[0].executable, "/opt/homebrew/bin/codex");
  assert.equal(results[0].guidance.loginCommand, "codex login");

  assert.equal(results[1].id, "claude");
  assert.equal(results[1].status, "needs_sign_in");
  assert.equal(results[1].version, "1.2.3");
  assert.equal(results[1].guidance.loginCommand, "claude auth login");

  for (const call of calls) {
    assert.equal(call.options.windowsHide, true);
    assert.equal(call.options.shell, undefined);
  }

  // Missing binary reports not_installed with install guidance
  const missing = await probeAgent("codex", {
    platform: "linux",
    findBinaryImpl: () => null,
  });
  assert.equal(missing.status, "not_installed");
  assert.equal(missing.executable, undefined);
  assert.equal(missing.guidance.loginCommand, "codex login");

  // Unparseable / failing auth status reports unverified without leaking CLI output
  const unverified = await probeAgent("claude", {
    platform: "linux",
    findBinaryImpl: () => "/usr/local/bin/claude",
    runFileImpl: async (_exec, args) => {
      if (args[0] === "--version") return { stdout: "2.0.0-beta.1", stderr: "" };
      throw Object.assign(new Error("auth command failed"), { stdout: "secret-stderr-output", stderr: "token=abc" });
    },
  });
  assert.equal(unverified.status, "unverified");
  assert.equal(unverified.version, "2.0.0-beta.1");
  assert.ok(!JSON.stringify(unverified).includes("secret-stderr-output"));
});
