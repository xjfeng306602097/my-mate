import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolveRuntimeWorkerImage,
  runtimeWorkerReleaseVersion,
} from "./runtime-worker-release.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    encoding: "utf-8",
    windowsHide: true,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || `${command} failed.`);
  }
  return result.stdout.trim();
}

const dockerBin = process.env.MY_MATE_RUNTIME_DOCKER_BIN || "docker";
const image = resolveRuntimeWorkerImage();
const inspected = JSON.parse(run(dockerBin, ["image", "inspect", image]))[0];
const labels = inspected?.Config?.Labels || {};
const environment = new Map(
  (inspected?.Config?.Env || []).map((entry) => {
    const separator = entry.indexOf("=");
    return separator < 0
      ? [entry, ""]
      : [entry.slice(0, separator), entry.slice(separator + 1)];
  }),
);
const expectedRevision = run("git", ["rev-parse", "--verify", "HEAD"]);
const failures = [];

function expect(label, actual, expected) {
  if (actual !== expected) failures.push(`${label}: expected ${expected}, received ${actual ?? "<missing>"}`);
}

expect("OCI version", labels["org.opencontainers.image.version"], runtimeWorkerReleaseVersion);
expect("My Mate Worker version", labels["io.my-mate.runtime-worker.version"], runtimeWorkerReleaseVersion);
expect("OCI revision", labels["org.opencontainers.image.revision"], expectedRevision);
expect("Worker protocol", labels["io.my-mate.runtime-protocol"], "my_mate_runtime_v1");
expect("Worker version env", environment.get("MY_MATE_RUNTIME_WORKER_VERSION"), runtimeWorkerReleaseVersion);
expect("Worker image env", environment.get("MY_MATE_RUNTIME_WORKER_IMAGE"), image);
expect("Native sandbox policy", environment.get("MY_MATE_NATIVE_SANDBOX"), "landlock");

const sandboxEntrypoint = "/usr/local/bin/my-mate-sandbox";
const nativeSandbox = JSON.parse(run(dockerBin, [
  "run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL",
  "--security-opt", "no-new-privileges", "--entrypoint", sandboxEntrypoint, image, "--probe",
]));
if (nativeSandbox.implementation !== "landlock" || nativeSandbox.available !== true || nativeSandbox.abi < 3) {
  failures.push(`Required filesystem sandbox is unavailable: ${JSON.stringify(nativeSandbox)}`);
}

const pythonToolchain = JSON.parse(run(dockerBin, [
  "run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL",
  "--security-opt", "no-new-privileges", "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
  "--entrypoint", "python3", image, "-c",
  "import json, pathlib, subprocess, sys, tempfile, venv; " +
    "directory = tempfile.TemporaryDirectory(); " +
    "venv.create(directory.name, with_pip=True, symlinks=True); " +
    "pip = subprocess.check_output([str(pathlib.Path(directory.name) / 'bin/python'), '-m', 'pip', '--version'], text=True).strip(); " +
    "print(json.dumps({'python': sys.version.split()[0], 'venv_pip': pip})); directory.cleanup()",
], { timeout: 30_000 }));

const codexEntrypoint = "/app/services/runtime-worker/node_modules/.bin/codex";
const codexVersion = run(dockerBin, [
  "run", "--rm", "--entrypoint", codexEntrypoint, image, "--version",
]);
if (!/^codex-cli \d+\.\d+\.\d+/.test(codexVersion)) {
  failures.push(`Codex Agent Harness binary is invalid: ${codexVersion || "<empty>"}`);
}

const initializeRequest = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    clientInfo: {
      name: "my_mate_runtime_worker_image_verify",
      title: "My Mate Runtime Worker Image Verify",
      version: runtimeWorkerReleaseVersion,
    },
    capabilities: { experimentalApi: true },
  },
};
async function initializeCodex() {
  const container = `my-mate-image-verify-${randomUUID()}`;
  const child = spawn(dockerBin, [
    "run", "--rm", "--name", container, "--network", "none", "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges", "--workdir", "/workspace", "-i", "--entrypoint", sandboxEntrypoint,
    image, "--workspace", "/workspace", "--", codexEntrypoint, "app-server", "--stdio",
  ], { cwd: repoRoot, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let timer;
  let stderr = "";
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Codex app-server initialization timed out.")), 30_000);
      child.once("error", reject);
      child.once("close", code => reject(new Error(`Codex app-server exited before initialization (${code}): ${stderr}`)));
      child.stdin.on("error", reject);
      child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-8_000); });
      let pending = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", chunk => {
        pending += chunk;
        if (pending.length > 1024 * 1024) return reject(new Error("Codex initialization output exceeded its limit."));
        let newline;
        while ((newline = pending.indexOf("\n")) !== -1) {
          const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
          try {
            const response = JSON.parse(line);
            if (response?.id === initializeRequest.id) resolve(response);
          } catch {}
        }
      });
      // EOF may stop app-server before its async initialize handler replies.
      child.stdin.write(`${JSON.stringify(initializeRequest)}\n`);
    });
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    const cleanup = spawnSync(dockerBin, ["rm", "--force", container], { encoding: "utf8", windowsHide: true, timeout: 15_000 });
    if (child.exitCode === null) child.kill();
    if (cleanup.error || (cleanup.status !== 0 && !/no such container/iu.test(`${cleanup.stderr}${cleanup.stdout}`))) {
      throw new Error(`Image verification container cleanup failed: ${cleanup.error || cleanup.stderr || cleanup.stdout}`);
    }
  }
}
const initializeResponse = await initializeCodex();
if (!initializeResponse?.result || initializeResponse.error) {
  failures.push(`Codex app-server initialization failed: ${JSON.stringify(initializeResponse).slice(-500)}`);
}

const created = labels["org.opencontainers.image.created"];
if (!created || Number.isNaN(Date.parse(created))) failures.push("OCI created label is missing or invalid.");
const source = labels["org.opencontainers.image.source"];
if (!source || source === "unknown") failures.push("OCI source label is missing.");
if (!inspected?.Id?.startsWith("sha256:")) failures.push("Docker image content ID is missing.");

if (failures.length > 0) {
  throw new Error(`Runtime Worker image verification failed:\n- ${failures.join("\n- ")}`);
}

process.stdout.write(
  `${JSON.stringify({
    image,
    image_id: inspected.Id,
    version: runtimeWorkerReleaseVersion,
    revision: expectedRevision,
    created,
    source,
    python_toolchain: pythonToolchain,
    native_sandbox: nativeSandbox,
    agent_harness: {
      codex_version: codexVersion,
      app_server_initialize: initializeResponse?.result ? "passed" : "failed",
    },
  })}\n`,
);
