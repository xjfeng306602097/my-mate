const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const QUICK_ORIGIN_PATTERN = /(?<![a-z0-9.-])https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com)(?![a-z0-9.-]|:\d)/iu;
const RAW_TOKEN_PATTERN = /^[A-Za-z0-9._+=-][A-Za-z0-9._+/=-]{23,4095}$/u;
const JWT_LIKE_PATTERN = /eyJ[A-Za-z0-9._+/=-]{20,}/gu;
const SHELL_META_PATTERN = /[;&|`$<>]/u;
const SERVICE_INSTALL_PATTERN = /^(?:sudo\s+)?(?:"[^"]*cloudflared(?:\.exe)?"|'[^']*cloudflared(?:\.exe)?'|[^\s"'`]*cloudflared(?:\.exe)?)\s+service\s+install\s+(?:"([^"]+)"|'([^']+)'|(\S+))$/iu;
const TUNNEL_RUN_TOKEN_PATTERN = /^(?:sudo\s+)?(?:"[^"]*cloudflared(?:\.exe)?"|'[^']*cloudflared(?:\.exe)?'|[^\s"'`]*cloudflared(?:\.exe)?)\s+tunnel(?:\s+--[a-z0-9-]+(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?!run\b)(?:"[^"]*"|'[^']*'|\S+))?)*\s+run(?:\s+--[a-z0-9-]+(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?!--token\b)(?:"[^"]*"|'[^']*'|\S+))?)*\s+--token(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+--[a-z0-9-]+(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?:"[^"]*"|'[^']*'|\S+))?)*$/iu;

const ALLOWED_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
]);

function pathModuleFor(platform) {
  if (platform === process.platform) return path;
  return platform === "win32" ? path.win32 : path.posix;
}

function readEnvValue(env, name) {
  if (!env || typeof env !== "object") return "";
  if (typeof env[name] === "string") return env[name];
  const target = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === target && typeof value === "string") return value;
  }
  return "";
}

function buildTunnelEnv(extraEnv = {}, sourceEnv = process.env) {
  const safeEnv = {};
  for (const [key, value] of Object.entries(sourceEnv || {})) {
    if (typeof value !== "string") continue;
    if (ALLOWED_ENV_KEYS.has(key.toUpperCase())) {
      safeEnv[key] = value;
    }
  }
  for (const [key, value] of Object.entries(extraEnv || {})) {
    if (typeof value === "string") safeEnv[key] = value;
  }
  return safeEnv;
}

function verifyCloudflaredCandidate(candidate, { isWindows, pathMod, fsImpl }) {
  if (!candidate || !pathMod.isAbsolute(candidate)) return null;
  if (isWindows && pathMod.extname(candidate).toLowerCase() !== ".exe") return null;
  try {
    const resolved = fsImpl.realpathSync(candidate);
    if (!fsImpl.statSync(resolved).isFile()) return null;
    if (isWindows) {
      if (pathMod.extname(resolved).toLowerCase() !== ".exe") return null;
      fsImpl.accessSync(resolved, fs.constants.F_OK);
    } else {
      fsImpl.accessSync(resolved, fs.constants.X_OK);
    }
    return resolved;
  } catch {
    return null;
  }
}

function findCloudflaredBinary(options = {}) {
  const platform = options.platform || process.platform;
  const isWindows = platform === "win32";
  const pathMod = pathModuleFor(platform);
  const env = options.env || process.env;
  const homedir = options.homedir || os.homedir();
  const fsImpl = options.fsImpl || fs;
  const binaryName = isWindows ? "cloudflared.exe" : "cloudflared";

  const candidates = [];
  const configured = readEnvValue(env, "MY_MATE_CLOUDFLARED_BIN").trim();
  if (configured) candidates.push(configured);

  if (typeof options.resourcesPath === "string" && options.resourcesPath.trim()) {
    candidates.push(pathMod.join(options.resourcesPath.trim(), "bin", binaryName));
  }

  const commonDirs = [
    pathMod.join(homedir, ".local", "bin"),
    ...(isWindows
      ? [
          readEnvValue(env, "LOCALAPPDATA")
            ? pathMod.join(readEnvValue(env, "LOCALAPPDATA"), "Microsoft", "WinGet", "Links")
            : "",
          readEnvValue(env, "ProgramFiles")
            ? pathMod.join(readEnvValue(env, "ProgramFiles"), "cloudflared")
            : "",
          readEnvValue(env, "ProgramFiles(x86)")
            ? pathMod.join(readEnvValue(env, "ProgramFiles(x86)"), "cloudflared")
            : "",
        ]
      : ["/opt/homebrew/bin", "/usr/local/bin"]),
    ...readEnvValue(env, "PATH").split(pathMod.delimiter),
  ];

  const seenDirs = new Set();
  for (const rawDir of commonDirs) {
    const dir = String(rawDir || "").trim();
    if (!dir || !pathMod.isAbsolute(dir)) continue;
    const key = isWindows ? dir.toLowerCase() : dir;
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    candidates.push(pathMod.join(dir, binaryName));
  }

  for (const candidate of candidates) {
    const verified = verifyCloudflaredCandidate(candidate, { isWindows, pathMod, fsImpl });
    if (verified) return verified;
  }
  return null;
}

function extractQuickTunnelOrigin(text) {
  if (typeof text !== "string" || !text) return null;
  const match = QUICK_ORIGIN_PATTERN.exec(text);
  if (!match) return null;
  try {
    const url = new URL(`https://${match[1]}`);
    if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash || url.port) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

function validateExtractedToken(candidate) {
  if (typeof candidate !== "string") return null;
  if (/[\s\0]/u.test(candidate)) return null;
  if (candidate.includes("..")) return null;
  if (!RAW_TOKEN_PATTERN.test(candidate)) return null;
  return candidate;
}

function extractTunnelToken(rawInput) {
  if (typeof rawInput !== "string") {
    throw new Error("A Cloudflare Tunnel token is required.");
  }
  if (/[\r\n\t\0]/u.test(rawInput)) {
    throw new Error("Invalid Cloudflare Tunnel token: newlines and control characters are not allowed.");
  }
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("A Cloudflare Tunnel token is required.");
  }

  if (!/\s/u.test(trimmed)) {
    const valid = validateExtractedToken(trimmed);
    if (!valid) {
      throw new Error("Invalid Cloudflare Tunnel token format or length.");
    }
    return valid;
  }

  if (SHELL_META_PATTERN.test(trimmed)) {
    throw new Error("Invalid Cloudflare Tunnel command: unexpected shell characters.");
  }

  const installMatch = SERVICE_INSTALL_PATTERN.exec(trimmed);
  const runMatch = installMatch ? null : TUNNEL_RUN_TOKEN_PATTERN.exec(trimmed);
  const match = installMatch || runMatch;
  if (!match) {
    throw new Error("Invalid Cloudflare Tunnel token. Paste the raw token or the cloudflared install/run command.");
  }

  const extracted = match[1] || match[2] || match[3] || "";
  const valid = validateExtractedToken(extracted);
  if (!valid) {
    throw new Error("Invalid Cloudflare Tunnel token extracted from command.");
  }
  return valid;
}

function sanitizeTunnelOutput(line, token = "") {
  let text = String(line ?? "");
  if (typeof token === "string" && token.length > 0) {
    text = text.split(token).join("[redacted]");
  }
  text = text.replace(JWT_LIKE_PATTERN, "[redacted]");
  text = text.replace(/(TUNNEL_TOKEN=)\S+/giu, "$1[redacted]");
  text = text.replace(/(--token(?:=|\s+))\S+/giu, "$1[redacted]");
  return text;
}

function validateLocalUrl(localUrl) {
  if (typeof localUrl !== "string" || !localUrl.trim()) {
    throw new Error("A loopback local URL (http://127.0.0.1:<port>) is required.");
  }
  let url;
  try {
    url = new URL(localUrl.trim());
  } catch {
    throw new Error("Local URL must be a valid http://127.0.0.1:<port> address.");
  }
  const port = Number(url.port);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    throw new Error("Local URL must be a loopback address like http://127.0.0.1:41234 with no path or query.");
  }
  return `http://127.0.0.1:${port}`;
}

function validatePublicOrigin(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("A public HTTPS origin (for example https://phone.example.com) is required.");
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Public origin must be a valid https:// URL without a path or query.");
  }
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    throw new Error("Public origin must be an https:// origin with no path, query, or credentials.");
  }
  return url.origin;
}

function attachLineReader(stream, onLine) {
  if (!stream || typeof stream.on !== "function") return () => {};
  let buffer = "";
  const handleData = (chunk) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const lines = buffer.split(/\r?\n/u);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.length > 0) onLine(line);
    }
    if (buffer.length > 0) {
      // Only flush a partial line early when a complete marker is terminated by a delimiter.
      if (
        /(?<![a-z0-9.-])https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com[\s|"'`)\]}]/iu.test(buffer) ||
        /Registered tunnel connection/iu.test(buffer)
      ) {
        const pending = buffer;
        buffer = "";
        onLine(pending);
      } else if (buffer.length > 16_384) {
        buffer = buffer.slice(-8_192);
      }
    }
  };
  const handleEnd = () => {
    if (buffer.length > 0) {
      const pending = buffer;
      buffer = "";
      onLine(pending);
    }
  };
  stream.on("data", handleData);
  stream.on("end", handleEnd);
  return () => {
    stream.off?.("data", handleData);
    stream.off?.("end", handleEnd);
  };
}

class CloudflareTunnelManager {
  constructor(options = {}) {
    this.resourcesPath = options.resourcesPath || "";
    this.spawnImpl = options.spawnImpl || spawn;
    this.findBinaryImpl = options.findBinaryImpl || findCloudflaredBinary;
    this.quickReadyTimeoutMs = Number.isFinite(options.quickReadyTimeoutMs) && options.quickReadyTimeoutMs > 0
      ? options.quickReadyTimeoutMs
      : 20_000;
    this.namedReadyTimeoutMs = Number.isFinite(options.namedReadyTimeoutMs) && options.namedReadyTimeoutMs > 0
      ? options.namedReadyTimeoutMs
      : 15_000;
    this.namedLivenessWindowMs = Number.isFinite(options.namedLivenessWindowMs) && options.namedLivenessWindowMs > 0
      ? options.namedLivenessWindowMs
      : 1_500;
    this.stopGraceMs = Number.isFinite(options.stopGraceMs) && options.stopGraceMs >= 0
      ? options.stopGraceMs
      : 2_000;
    this.onOriginReady = typeof options.onOriginReady === "function" ? options.onOriginReady : null;
    this.onStateChange = typeof options.onStateChange === "function" ? options.onStateChange : null;
    this.envSource = options.env || process.env;

    this._mode = "off";
    this._state = "stopped";
    this._publicOrigin = "";
    this._localUrl = "";
    this._binaryPath = null;
    this._lastError = "";
    this._pid = null;
    this._child = null;
    this._runId = 0;
    this._abortPendingStart = null;
    this._onStopCleanup = null;
    this._refreshBinary();
  }

  _refreshBinary() {
    try {
      const found = this.findBinaryImpl({ resourcesPath: this.resourcesPath });
      this._binaryPath = typeof found === "string" && found ? found : null;
    } catch {
      this._binaryPath = null;
    }
    return this._binaryPath;
  }

  _emitStateChange() {
    if (!this.onStateChange) return;
    try {
      this.onStateChange(this.status());
    } catch {
      // Observer errors must not break tunnel lifecycle management.
    }
  }

  status() {
    if (!this._binaryPath && this._state === "stopped") {
      this._refreshBinary();
    }
    return {
      mode: this._mode,
      state: this._state,
      publicOrigin: this._publicOrigin,
      localUrl: this._localUrl,
      binaryPath: this._binaryPath,
      binaryAvailable: Boolean(this._binaryPath),
      lastError: this._lastError,
      pid: this._pid,
    };
  }

  async _terminateChild(child) {
    if (!child) return;
    const exited = () => child.exitCode !== null && child.exitCode !== undefined
      || child.signalCode !== null && child.signalCode !== undefined;
    if (exited()) return;

    await new Promise((resolve) => {
      let finished = false;
      let graceTimer = null;
      let killFallbackTimer = null;

      const finish = () => {
        if (finished) return;
        finished = true;
        if (graceTimer) clearTimeout(graceTimer);
        if (killFallbackTimer) clearTimeout(killFallbackTimer);
        child.off?.("exit", finish);
        child.off?.("close", finish);
        resolve();
      };

      child.once("exit", finish);
      child.once("close", finish);

      try {
        child.kill("SIGTERM");
      } catch {
        finish();
        return;
      }

      graceTimer = setTimeout(() => {
        if (finished || exited()) {
          finish();
          return;
        }
        try {
          child.kill("SIGKILL");
        } catch {
          finish();
          return;
        }
        killFallbackTimer = setTimeout(finish, 250);
      }, this.stopGraceMs);
    });
  }

  async stop() {
    const hadState = this._state !== "stopped" || this._mode !== "off" || Boolean(this._child) || Boolean(this._lastError);
    const child = this._child;
    const abortPending = this._abortPendingStart;
    const stopCleanup = this._onStopCleanup;
    this._runId += 1;
    this._child = null;
    this._abortPendingStart = null;
    this._onStopCleanup = null;

    if (stopCleanup) stopCleanup();
    if (abortPending) {
      abortPending(new Error("Cloudflare Tunnel was stopped."));
    }

    if (child) {
      await this._terminateChild(child);
    }

    this._mode = "off";
    this._state = "stopped";
    this._publicOrigin = "";
    this._localUrl = "";
    this._lastError = "";
    this._pid = null;

    if (hadState) this._emitStateChange();
    return this.status();
  }

  async startQuick(localUrl) {
    const normalizedLocalUrl = validateLocalUrl(localUrl);
    const binaryPath = this._refreshBinary();
    if (!binaryPath) {
      if (!this._child) {
        this._mode = "off";
        this._state = "error";
        this._publicOrigin = "";
        this._localUrl = "";
        this._pid = null;
        this._lastError = "cloudflared binary was not found. Install cloudflared to use managed tunnels.";
        this._emitStateChange();
      }
      throw new Error("cloudflared binary was not found. Install cloudflared to use managed tunnels.");
    }

    if (this._child || this._abortPendingStart) {
      await this.stop();
    }

    const runId = ++this._runId;
    this._mode = "quick";
    this._state = "starting";
    this._publicOrigin = "";
    this._localUrl = normalizedLocalUrl;
    this._lastError = "";
    this._pid = null;
    this._emitStateChange();

    const args = ["tunnel", "--no-autoupdate", "--url", normalizedLocalUrl];
    let child;
    try {
      child = this.spawnImpl(binaryPath, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: buildTunnelEnv({}, this.envSource),
      });
    } catch (error) {
      const msg = sanitizeTunnelOutput(error?.message || "Failed to start cloudflared.");
      this._state = "error";
      this._publicOrigin = "";
      this._pid = null;
      this._lastError = msg;
      this._emitStateChange();
      throw new Error(msg);
    }

    this._child = child;
    this._pid = typeof child?.pid === "number" ? child.pid : null;

    return await new Promise((resolve, reject) => {
      let settled = false;
      const recentLines = [];
      let readyTimer = null;

      const recordLine = (line) => {
        const clean = sanitizeTunnelOutput(line).trim();
        if (!clean) return;
        recentLines.push(clean);
        if (recentLines.length > 10) recentLines.shift();
      };

      const clearTimers = () => {
        if (readyTimer) clearTimeout(readyTimer);
        readyTimer = null;
        if (this._abortPendingStart === abortStart) {
          this._abortPendingStart = null;
        }
      };

      const failStart = (rawMessage, { terminate = false } = {}) => {
        if (settled) return;
        settled = true;
        clearTimers();
        const message = sanitizeTunnelOutput(rawMessage);
        if (runId === this._runId) {
          this._state = "error";
          this._publicOrigin = "";
          this._pid = null;
          this._lastError = message;
          if (this._child === child) this._child = null;
          this._emitStateChange();
        }
        const rejectWithError = () => reject(new Error(message));
        if (terminate) {
          void this._terminateChild(child).finally(rejectWithError);
        } else {
          rejectWithError();
        }
      };

      const abortStart = (error) => {
        if (settled) return;
        settled = true;
        clearTimers();
        reject(error);
      };
      this._abortPendingStart = abortStart;

      const handleLine = (line) => {
        if (runId !== this._runId) return;
        recordLine(line);
        if (settled) return;
        const origin = extractQuickTunnelOrigin(line);
        if (!origin) return;
        settled = true;
        clearTimers();
        this._publicOrigin = origin;
        this._state = "running";
        this._lastError = "";
        this._pid = typeof child?.pid === "number" ? child.pid : this._pid;
        const snapshot = this.status();
        this._emitStateChange();
        Promise.resolve()
          .then(() => this.onOriginReady?.(origin, snapshot))
          .catch(() => {})
          .finally(() => resolve(this.status()));
      };

      attachLineReader(child.stdout, handleLine);
      attachLineReader(child.stderr, handleLine);

      readyTimer = setTimeout(() => {
        failStart("Timed out waiting for Cloudflare Quick Tunnel URL.", { terminate: true });
      }, this.quickReadyTimeoutMs);

      child.once("error", (error) => {
        if (runId !== this._runId) return;
        const msg = sanitizeTunnelOutput(error?.message || "Failed to start cloudflared.");
        if (!settled) {
          failStart(msg);
          return;
        }
        this._state = "error";
        this._publicOrigin = "";
        this._pid = null;
        this._lastError = msg;
        if (this._child === child) this._child = null;
        this._emitStateChange();
      });

      child.once("exit", (code, signal) => {
        if (runId !== this._runId) return;
        const detail = recentLines.at(-1) || (signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`);
        const msg = sanitizeTunnelOutput(`Cloudflare Quick Tunnel exited unexpectedly (${detail}).`);
        if (!settled) {
          failStart(msg);
          return;
        }
        this._state = "error";
        this._publicOrigin = "";
        this._pid = null;
        this._lastError = msg;
        if (this._child === child) this._child = null;
        this._emitStateChange();
      });
    });
  }

  async startNamed({ localUrl = "", token, publicOrigin } = {}) {
    const normalizedOrigin = validatePublicOrigin(publicOrigin);
    const cleanToken = extractTunnelToken(token);
    const normalizedLocalUrl = localUrl ? validateLocalUrl(localUrl) : "";
    const binaryPath = this._refreshBinary();
    if (!binaryPath) {
      if (!this._child) {
        this._mode = "off";
        this._state = "error";
        this._publicOrigin = "";
        this._localUrl = "";
        this._pid = null;
        this._lastError = "cloudflared binary was not found. Install cloudflared to use managed tunnels.";
        this._emitStateChange();
      }
      throw new Error("cloudflared binary was not found. Install cloudflared to use managed tunnels.");
    }

    if (this._child || this._abortPendingStart) {
      await this.stop();
    }

    const runId = ++this._runId;
    this._mode = "named";
    this._state = "starting";
    this._publicOrigin = "";
    this._localUrl = normalizedLocalUrl;
    this._lastError = "";
    this._pid = null;
    this._emitStateChange();

    const args = ["tunnel", "--no-autoupdate", "run"];
    let child;
    try {
      child = this.spawnImpl(binaryPath, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: buildTunnelEnv({ TUNNEL_TOKEN: cleanToken }, this.envSource),
      });
    } catch (error) {
      const msg = sanitizeTunnelOutput(error?.message || "Failed to start cloudflared.", cleanToken);
      this._state = "error";
      this._publicOrigin = "";
      this._pid = null;
      this._lastError = msg;
      this._emitStateChange();
      throw new Error(msg);
    }

    this._child = child;
    this._pid = typeof child?.pid === "number" ? child.pid : null;

    return await new Promise((resolve, reject) => {
      let settled = false;
      let tokenForRedaction = cleanToken;
      this._onStopCleanup = () => { tokenForRedaction = ""; };
      const recentLines = [];
      let readyTimer = null;
      let livenessTimer = null;

      const redact = (value) => sanitizeTunnelOutput(value, tokenForRedaction);

      const recordLine = (line) => {
        const clean = redact(line).trim();
        if (!clean) return;
        recentLines.push(clean);
        if (recentLines.length > 10) recentLines.shift();
      };

      const clearTimers = () => {
        if (readyTimer) clearTimeout(readyTimer);
        if (livenessTimer) clearTimeout(livenessTimer);
        readyTimer = null;
        livenessTimer = null;
        if (this._abortPendingStart === abortStart) {
          this._abortPendingStart = null;
        }
      };

      const markReady = () => {
        if (settled || runId !== this._runId) return;
        settled = true;
        clearTimers();
        this._publicOrigin = normalizedOrigin;
        this._state = "running";
        this._lastError = "";
        this._pid = typeof child?.pid === "number" ? child.pid : this._pid;
        const snapshot = this.status();
        this._emitStateChange();
        Promise.resolve()
          .then(() => this.onOriginReady?.(normalizedOrigin, snapshot))
          .catch(() => {})
          .finally(() => resolve(this.status()));
      };

      const failStart = (rawMessage, { terminate = false } = {}) => {
        if (settled) return;
        settled = true;
        clearTimers();
        const message = redact(rawMessage);
        if (runId === this._runId) {
          this._state = "error";
          this._publicOrigin = "";
          this._pid = null;
          this._lastError = message;
          if (this._child === child) this._child = null;
          this._emitStateChange();
        }
        const rejectWithError = () => {
          tokenForRedaction = "";
          reject(new Error(message));
        };
        if (terminate) {
          void this._terminateChild(child).finally(rejectWithError);
        } else {
          rejectWithError();
        }
      };

      const abortStart = (error) => {
        if (settled) return;
        settled = true;
        clearTimers();
        tokenForRedaction = "";
        reject(error);
      };
      this._abortPendingStart = abortStart;

      const handleLine = (line) => {
        if (runId !== this._runId) return;
        recordLine(line);
        if (settled) return;
        if (/Registered tunnel connection/iu.test(line)) {
          markReady();
        }
      };

      attachLineReader(child.stdout, handleLine);
      attachLineReader(child.stderr, handleLine);

      livenessTimer = setTimeout(() => {
        if (settled || runId !== this._runId) return;
        const exited = child.exitCode !== null && child.exitCode !== undefined
          || child.signalCode !== null && child.signalCode !== undefined;
        if (!exited) markReady();
      }, this.namedLivenessWindowMs);

      readyTimer = setTimeout(() => {
        failStart("Timed out waiting for Cloudflare Named Tunnel to connect.", { terminate: true });
      }, this.namedReadyTimeoutMs);

      child.once("error", (error) => {
        if (runId !== this._runId) return;
        const msg = redact(error?.message || "Failed to start cloudflared.");
        if (!settled) {
          failStart(msg);
          return;
        }
        tokenForRedaction = "";
        this._state = "error";
        this._publicOrigin = "";
        this._pid = null;
        this._lastError = msg;
        if (this._child === child) this._child = null;
        this._emitStateChange();
      });

      child.once("exit", (code, signal) => {
        if (runId !== this._runId) {
          tokenForRedaction = "";
          return;
        }
        const detail = recentLines.at(-1) || (signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`);
        const msg = redact(`Cloudflare Named Tunnel exited unexpectedly (${detail}).`);
        if (!settled) {
          failStart(msg);
          return;
        }
        tokenForRedaction = "";
        this._state = "error";
        this._publicOrigin = "";
        this._pid = null;
        this._lastError = msg;
        if (this._child === child) this._child = null;
        this._emitStateChange();
      });
    });
  }
}

module.exports = {
  CloudflareTunnelManager,
  findCloudflaredBinary,
  extractQuickTunnelOrigin,
  extractTunnelToken,
  sanitizeTunnelOutput,
};
