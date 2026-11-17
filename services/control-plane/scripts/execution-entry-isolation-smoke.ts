import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-entry-isolation-"));
const reportPath = path.resolve(import.meta.dirname, "../../../output/harness-continuation-20260924/entry-isolation.json");
process.env.MY_MATE_DATA_DIR = path.join(root, "data");
process.env.MY_MATE_STORAGE_BACKEND = "file-json";
process.env.NODE_ENV = "production";
process.env.MY_MATE_EXECUTION_ALLOW_UNRESTRICTED_EGRESS = "0";
process.env.HARNESS_PROVIDER_SECRET = "host-only-canary-not-a-real-credential";
const execute = promisify(execFile);
const checks: Record<string, unknown>[] = [];
function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : undefined;
}
const server = http.createServer((_req, res) => res.end("reachable"));
await new Promise<void>(resolve => server.listen(0, "0.0.0.0", resolve));
const port = (server.address() as { port: number }).port;
const url = `http://host.docker.internal:${port}`;
const probe = `fetch(${JSON.stringify(url)},{signal:AbortSignal.timeout(1500)}).then(()=>false,()=>true).then(networkDenied=>console.log(JSON.stringify({networkDenied,hostCredentialAbsent:!process.env.HARNESS_PROVIDER_SECRET})))`;
try {
  const { RUNTIME_WORKER_IMAGE, ARTIFACT_WORKER_IMAGE } = await import("../src/config.js");
  await execute("docker", ["run", "--rm", "--network", "bridge", "--entrypoint", "node", RUNTIME_WORKER_IMAGE, "-e", `fetch(${JSON.stringify(url)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))`], { timeout: 15000, windowsHide: true });
  checks.push({ name: "reachable_network_baseline", passed: true });
  const { createSession } = await import("../src/session-store.js");
  const { registerWorkspaceBinding } = await import("../src/workspace-binding-store.js");
  const { runConversationWorkspaceCommand } = await import("../src/conversation-coding-workspace.js");
  const { startWorkspaceService, stopWorkspaceService } = await import("../src/workspace-service-runner.js");
  const { runSkillScript } = await import("../src/skill-script-runner.js");
  const { runArtifactWorker } = await import("../src/artifact-worker-runner.js");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "probe.mjs"), probe);
  const session = createSession({ initial_message: "Execution entry isolation acceptance" });
  registerWorkspaceBinding({ workspaceId: "default", sessionId: session.session_id, desktopInstanceId: "isolation-smoke", capabilityId: "isolation-smoke", rootPath: workspace, access: "sandbox-write", scope: "session" });
  const command = await runConversationWorkspaceCommand({ session, idempotencyKey: "offline-command", command: "node", args: ["probe.mjs"], network: "none" });
  assert.equal(command.ok, true, JSON.stringify(command));
  const commandProbe = JSON.parse(String(command.stdout));
  assert.deepEqual(commandProbe, { networkDenied: true, hostCredentialAbsent: true });
  checks.push({ name: "command_network_none_and_host_credential", passed: true, ...commandProbe });
  for (const [name, invoke] of [
    ["command_public", () => runConversationWorkspaceCommand({ session, idempotencyKey: "public-command", command: "node", args: ["probe.mjs"], network: "public" })],
    ["service_public", () => startWorkspaceService({ session, idempotencyKey: "public-service", command: "node", args: ["probe.mjs"], port: 3000 })],
  ] as const) {
    await assert.rejects(invoke, (error: unknown) => errorCode(error) === "unrestricted_egress_not_authorized");
    checks.push({ name, passed: true, enforcement: "production_admission_denied" });
  }
  const { getSkillHost } = await import("../src/skill-host.js");
  const { grantCapabilityScopes } = await import("../src/capability-grant-store.js");
  const skillRoot = path.join(root, "skill");
  fs.mkdirSync(skillRoot);
  fs.writeFileSync(path.join(skillRoot, "SKILL.md"), "# Isolated network probe\n");
  fs.writeFileSync(path.join(skillRoot, "probe.mjs"), probe);
  fs.writeFileSync(path.join(skillRoot, "my-mate.skill.json"), JSON.stringify({
    schema_version: 1, id: "entry-isolation", name: "Entry isolation", version: "1.0.0", description: "Acceptance probe", category: "test", risk_level: "T0", allowed_tools: [], required_capabilities: [], permission_scopes: [], activation_keywords: [], resources: [], enabled_by_default: false, trust_level: "workspace",
    scripts: ["none", "public"].map(network => ({ id: network, runtime: "node", entrypoint: "probe.mjs", workspace_access: "read", timeout_seconds: 10, network })),
  }));
  const host = getSkillHost();
  host.install("default", skillRoot);
  const pkg = host.getPackage("default", "entry-isolation")!;
  grantCapabilityScopes({ workspace_id: "default", subject_kind: "skill", subject_id: "entry-isolation", version: pkg.status.version, digest: pkg.packageDigest }, pkg.status.permission_scopes, "acceptance");
  host.load({ workspaceId: "default", session, skillId: "entry-isolation", actionId: null });
  const skill = await runSkillScript({ session, skillId: "entry-isolation", scriptId: "none", arguments: {}, idempotencyKey: "offline-skill" });
  assert.deepEqual(skill.output, { networkDenied: true, hostCredentialAbsent: true });
  checks.push({ name: "skill_network_none_and_host_credential", passed: true, ...skill.output as object });
  await assert.rejects(() => runSkillScript({ session, skillId: "entry-isolation", scriptId: "public", arguments: {}, idempotencyKey: "public-skill" }), (error: unknown) => errorCode(error) === "unrestricted_egress_not_authorized");
  checks.push({ name: "skill_public", passed: true, enforcement: "production_admission_denied" });

  // Instrument the real Artifact container before its normal worker starts.
  // Preserve the image, mounts, credentials, and all production security args.
  let artifactProbe: unknown;
  let artifactOutput = "";
  const python = `import json,os,urllib.request\ntry:\n urllib.request.urlopen('${url}',timeout=1.5); denied=False\nexcept Exception:\n denied=True\nopen('/output/isolation.json','w').write(json.dumps({'networkDenied':denied,'hostCredentialAbsent':not bool(os.environ.get('HARNESS_PROVIDER_SECRET'))}))\nos.execvp('python',['python','/app/worker.py'])`;
  const artifact = await runArtifactWorker({ outputName: "isolation.pdf", content: "Network isolation acceptance" }, {
    execDocker: async (bin, args, options) => {
      const actual = [...args];
      if (args[0] === "create") {
        const mount = args.find(value => value.startsWith("type=bind,source=") && value.endsWith(",target=/output"))!;
        artifactOutput = mount.slice("type=bind,source=".length, -",target=/output".length);
        actual.splice(actual.lastIndexOf(ARTIFACT_WORKER_IMAGE), 1, "--entrypoint", "python", ARTIFACT_WORKER_IMAGE, "-c", python);
      }
      const result = await execute(bin, actual, options as never);
      if (artifactOutput && fs.existsSync(path.join(artifactOutput, "isolation.json"))) artifactProbe = JSON.parse(fs.readFileSync(path.join(artifactOutput, "isolation.json"), "utf8"));
      return result;
    },
  });
  assert.deepEqual(artifactProbe, { networkDenied: true, hostCredentialAbsent: true });
  checks.push({ name: "artifact_network_none_and_host_credential", passed: true, probe_instrumented: true, sha256: artifact.sha256, ...artifactProbe as object });

  // The Service currently supports unrestricted networking only. Its default
  // production admission was tested above; launch in development solely to
  // verify host credential isolation, without claiming an egress boundary.
  process.env.NODE_ENV = "development";
  const service = await startWorkspaceService({ session, idempotencyKey: "service-credential", command: "node", args: ["-e", "require('http').createServer((q,r)=>r.end(JSON.stringify({hostCredentialAbsent:!process.env.HARNESS_PROVIDER_SECRET}))).listen(3000,'0.0.0.0')"], port: 3000 });
  try {
    let result: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 20; attempt++) {
      try { result = await fetch(String(service.url)).then(r => r.json()); break; } catch { await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    assert.equal(result?.hostCredentialAbsent, true);
    checks.push({ name: "service_host_credential", passed: true, mode: "development_unrestricted", ...result });
  } finally { await stopWorkspaceService({ session, serviceId: String(service.service_id) }); }
} catch (error) {
  checks.push({ name: "execution", passed: false, error: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
} finally {
  server.close();
  const report = { at: new Date().toISOString(), passed: checks.every(item => item.passed), checks,
    limitations: ["Public allowlists are not implemented for Command, Skill, or Service; production public execution fails closed unless an operator acknowledges unrestricted egress.", "Host environment canary isolation is not evidence of short-lived Provider credential revocation."] };
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  fs.rmSync(root, { recursive: true, force: true });
}
