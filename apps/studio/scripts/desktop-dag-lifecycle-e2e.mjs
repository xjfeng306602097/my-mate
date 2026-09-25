import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

// Run the smallest existing source-Electron DAG journey under a dedicated
// lifecycle envelope. The child drives Chromium through CDP and asserts durable
// Gateway state; this wrapper only owns isolation and the evidence bundle.
const root = path.resolve(import.meta.dirname, "../../..");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const output = path.join(root, "output/lifecycle-adversarial/electron", stamp);
const ports = [22460, 22461, 22462, 22463];
const childScript = path.join(root, "apps/studio/scripts/desktop-dag-file-contract-e2e.mjs");

async function assertPortsAvailable() {
  for (const port of ports) await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", () => reject(new Error(`Port ${port} is already in use; lifecycle E2E refuses to attach to another Desktop instance.`)));
    server.listen(port, "127.0.0.1", () => server.close(resolve));
  });
}

async function main() {
  await mkdir(output, { recursive: true });
  await assertPortsAvailable();
  const startedAt = new Date().toISOString();
  const child = spawn(process.execPath, [childScript], {
    cwd: root,
    env: { ...process.env, MY_MATE_DAG_FILE_PORT_BASE: "22460" },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  let stdout = "";
  child.stdout.on("data", (chunk) => { log += String(chunk); stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { log += String(chunk); });
  const exitCode = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  await writeFile(path.join(output, "desktop.log"), log, "utf8");
  // Bind evidence to this child process's explicit result, never to whichever
  // directory happens to be newest after another concurrent acceptance run.
  const childResult = JSON.parse(stdout.trim());
  const childEvidencePath = path.resolve(childResult.evidence);
  const relative = path.relative(path.join(root, "output/desktop-dag-file-contract-e2e"), childEvidencePath);
  assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
  const childOutput = path.dirname(childEvidencePath);
  const childEvidence = JSON.parse(await readFile(childEvidencePath, "utf8"));
  assert.equal(childEvidence.port_base, ports[0]);
  await cp(childOutput, path.join(output, "child-evidence"), { recursive: true });
  const result = {
    ok: exitCode === 0 && Boolean(childEvidence?.ok),
    scope: "Real source Electron Chromium input with a local deterministic Provider, disposable profile/workspace, and isolated managed services.",
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    ports: { control_plane: 22460, gateway: 22461, studio: 22462, cdp: 22463 },
    child_evidence: childOutput ? path.join(output, "child-evidence", "evidence.json") : null,
    verified: childEvidence?.ok ? (childEvidence.steps || []).filter((step) => step?.ok).map((step) => step.name) : [],
    gaps: [
      "This focused fixture does not create a human gate, so it does not claim gate pause/resume through the UI.",
      "MY_MATE_DESKTOP_E2E_AUTO_APPROVE is used by the child fixture; native authorization approval is not verified.",
      "Cancellation, process restart, lease fencing and budget recovery are separate matrix scenarios, not assertions in this focused UI journey.",
    ],
    child_summary: childEvidence ? { ok: childEvidence.ok, steps: childEvidence.steps, blocked_result: childEvidence.blocked_result, writer_result: childEvidence.writer_result } : null,
  };
  await writeFile(path.join(output, "evidence.json"), `${JSON.stringify(result, null, 2)}\n`, "utf8");
  assert.equal(result.ok, true, `Lifecycle child failed; inspect ${path.join(output, "desktop.log")}`);
  console.log(JSON.stringify({ ok: result.ok, evidence: path.join(output, "evidence.json") }, null, 2));
}

await main();
