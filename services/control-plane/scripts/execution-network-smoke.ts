import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Owned Docker fixtures only: neither paid Providers nor production data are used.
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-network-smoke-"));
process.env.MY_MATE_DATA_DIR = path.join(temporary, "data");
process.env.MY_MATE_STORAGE_BACKEND = "file-json";
process.env.MY_MATE_EXECUTION_PROFILE = "restricted";
const fixture = `my-mate-network-probe-${randomUUID()}`;
const output = path.resolve(process.env.MY_MATE_NETWORK_SMOKE_OUTPUT || path.join(import.meta.dirname, "../../../output/execution-network-smoke/result.json"));
const report: { ok: boolean; checks: string[]; error?: string; cleanup_error?: string } = { ok: false, checks: [] };
const docker = (args: string[]) => execFileSync("docker", args, { encoding: "utf8", windowsHide: true, timeout: 30_000 }).trim();
let fixtureCreated = false;
try {
  docker(["info", "--format", "{{.ServerVersion}}"]);
  const { RUNTIME_WORKER_IMAGE } = await import("../src/config.js");
  docker(["run", "-d", "--name", fixture, "--label", "my-mate.runtime=network-acceptance-fixture", "--network", "bridge", "--entrypoint", "node", RUNTIME_WORKER_IMAGE, "-e", "const h=require('http');for(const p of [18080,18081])h.createServer((q,s)=>s.end('fixture-ok')).listen(p,'0.0.0.0')"]);
  fixtureCreated = true;
  const ip = docker(["inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", fixture]);
  assert.match(ip, /^\d+\.\d+\.\d+\.\d+$/u);
  process.env.MY_MATE_EXECUTION_EGRESS_ALLOWLIST = `${ip}:18080`;
  const allowed = `http://${ip}:18080`, denied = `http://${ip}:18081`;
  const { createSession } = await import("../src/session-store.js");
  const { registerWorkspaceBinding } = await import("../src/workspace-binding-store.js");
  const { runConversationWorkspaceCommand } = await import("../src/conversation-coding-workspace.js");
  const { startWorkspaceService, stopWorkspaceService } = await import("../src/workspace-service-runner.js");
  const { runSkillScript } = await import("../src/skill-script-runner.js");
  const { getSkillHost } = await import("../src/skill-host.js");
  const { grantCapabilityScopes } = await import("../src/capability-grant-store.js");
  const workspace = path.join(temporary, "workspace"); fs.mkdirSync(workspace);
  const session = createSession({ title: "Restricted network acceptance" });
  registerWorkspaceBinding({ workspaceId: "default", sessionId: session.session_id, desktopInstanceId: "network-smoke", capabilityId: "network-smoke", rootPath: workspace, access: "sandbox-write", scope: "session" });
  const probe = `await fetch('${allowed}',{signal:AbortSignal.timeout(3000)}).then(r=>r.text()).then(t=>{if(t!=='fixture-ok')throw Error('allow failed')});for(const u of ['${denied}','http://169.254.169.254']){let blocked=false;try{await fetch(u,{signal:AbortSignal.timeout(1500)})}catch{blocked=true}if(!blocked)throw Error('egress escaped')}console.log('restricted-ok')`;
  const command = await runConversationWorkspaceCommand({ session, idempotencyKey: "restricted-probe", command: "node", network: "public", args: ["--input-type=module", "-e", probe] });
  assert.equal(command.ok, true, JSON.stringify(command)); report.checks.push("command_allowed_destination_and_blocked_port_metadata");
  const skillRoot = path.join(temporary, "skill"); fs.mkdirSync(skillRoot);
  fs.writeFileSync(path.join(skillRoot, "SKILL.md"), "# Restricted network probe\n");
  fs.writeFileSync(path.join(skillRoot, "probe.mjs"), probe);
  fs.writeFileSync(path.join(skillRoot, "my-mate.skill.json"), JSON.stringify({ schema_version: 1, id: "restricted-probe", name: "Restricted probe", version: "1.0.0", description: "Owned network fixture", category: "test", risk_level: "T1", allowed_tools: [], required_capabilities: [], permission_scopes: ["network.public.read"], activation_keywords: [], resources: [], enabled_by_default: false, trust_level: "workspace", scripts: [{ id: "probe", runtime: "node", entrypoint: "probe.mjs", workspace_access: "read", network: "public" }] }));
  const host = getSkillHost(); host.install("default", skillRoot); const installed = host.getPackage("default", "restricted-probe")!;
  grantCapabilityScopes({ workspace_id: "default", subject_kind: "skill", subject_id: "restricted-probe", version: installed.status.version, digest: installed.packageDigest }, installed.status.permission_scopes, "network-smoke");
  host.load({ workspaceId: "default", session, skillId: "restricted-probe", actionId: null });
  const skill = await runSkillScript({ session, skillId: "restricted-probe", scriptId: "probe", arguments: {}, idempotencyKey: "skill-network" });
  assert.equal(skill.ok, true); report.checks.push("skill_allowed_destination_and_blocked_port_metadata");
  // The service executes the same probes before serving: readiness proves its public path is constrained too.
  const service = await startWorkspaceService({ session, idempotencyKey: "restricted-service", command: "node", args: ["--input-type=module", "-e", `${probe};const h=await import('node:http');h.createServer((q,s)=>s.end('service-ok')).listen(3000,'0.0.0.0')`], port: 3000 });
  try { assert.equal(await (await fetch(String(service.url))).text(), "service-ok"); report.checks.push("service_constrained_egress_and_loopback_preview"); }
  finally { await stopWorkspaceService({ session, serviceId: String(service.service_id) }); }
  report.ok = true;
} catch (error) { report.error = error instanceof Error ? error.message : String(error); process.exitCode = 1; }
finally {
  if (fixtureCreated) { try { docker(["rm", "--force", fixture]); } catch (error) { report.ok = false; report.cleanup_error = String(error); process.exitCode = 1; } }
  fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
}
console.log(JSON.stringify({ ...report, output }));
