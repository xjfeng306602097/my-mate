import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-execution-contract-smoke-"));
const evidenceDirectory = path.resolve(process.cwd(), "..", "..", "output", "harness-closure-20260922");
const evidencePath = path.join(evidenceDirectory, "execution-permission-smoke.json");
process.env.MY_MATE_DATA_DIR = path.join(root, "data");
process.env.MY_MATE_STORAGE_BACKEND = "file";
const report: Record<string, unknown> = { schema_version: 1, kind: "execution_permission_smoke", started_at: new Date().toISOString(), root, checks: [] };
const check = (name: string, passed: boolean, detail: unknown) => (report.checks as unknown[]).push({ name, passed, detail });

try {
  const { RUNTIME_WORKER_IMAGE } = await import("../src/config.js");
  const imageId = execFileSync("docker", ["image", "inspect", RUNTIME_WORKER_IMAGE, "--format", "{{.Id}}"], { encoding: "utf8", windowsHide: true }).trim();
  report.image = { name: RUNTIME_WORKER_IMAGE, id: imageId };
  const { createSession } = await import("../src/session-store.js");
  const { registerWorkspaceBinding } = await import("../src/workspace-binding-store.js");
  const { getSkillHost } = await import("../src/skill-host.js");
  const { grantCapabilityScopes } = await import("../src/capability-grant-store.js");
  const { runSkillScript } = await import("../src/skill-script-runner.js");
  const { getConversationCodingTransaction, runConversationWorkspaceCommand } = await import("../src/conversation-coding-workspace.js");
  const workspace = path.join(root, "workspace"); fs.mkdirSync(workspace, { recursive: true });
  const session = createSession({ title: "Execution contract smoke", created_by: "smoke" });
  registerWorkspaceBinding({ workspaceId: session.workspace_id || "default", sessionId: session.session_id, desktopInstanceId: "smoke", capabilityId: "smoke", rootPath: workspace, access: "sandbox-write", scope: "session" });
  const write = await runConversationWorkspaceCommand({ session, idempotencyKey: "smoke-write", command: "sh", args: ["-c", "echo ok > generated.txt && test -w /tmp && test -w /home/node/.npm"], timeoutSeconds: 30 });
  check("command_scoped_write_tmp_cache", write.ok === true && fs.existsSync(path.join(getConversationCodingTransaction(session.session_id)!.sandbox_root, "generated.txt")), write);
  const rootWrite = await runConversationWorkspaceCommand({ session, idempotencyKey: "smoke-root-readonly", command: "sh", args: ["-c", "touch /etc/my-mate-smoke"], timeoutSeconds: 30 });
  check("command_root_readonly", rootWrite.ok === false, rootWrite);
  const offline = await runConversationWorkspaceCommand({ session, idempotencyKey: "smoke-network-none", command: "sh", args: ["-c", "node -e \"require('net').connect(80,'1.1.1.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),2000)\""], timeoutSeconds: 30 });
  check("command_network_none", offline.ok === false, offline);
  const skillRoot = path.join(root, "skill"); fs.mkdirSync(skillRoot, { recursive: true });
  fs.writeFileSync(path.join(skillRoot, "SKILL.md"), "# Smoke\n", "utf8");
  fs.writeFileSync(path.join(skillRoot, "run.mjs"), "import fs from 'node:fs'; import net from 'node:net'; const input=JSON.parse(fs.readFileSync(process.env.MY_MATE_SKILL_INPUT_FILE,'utf8')); if(input.probe!=='ok'||process.env.MY_MATE_SKILL_WORKSPACE!=='/workspace')process.exit(7); try{fs.writeFileSync('/etc/smoke','x');process.exit(9)}catch{} fs.writeFileSync('/workspace/skill.txt','ok'); const s=net.connect(80,'1.1.1.1'); s.on('connect',()=>process.exit(8)); s.on('error',()=>console.log(JSON.stringify({ok:true}))); setTimeout(()=>process.exit(0),300);", "utf8");
  fs.writeFileSync(path.join(skillRoot, "my-mate.skill.json"), JSON.stringify({ schema_version: 1, id: "contract-smoke", name: "Contract smoke", version: "1.0.0", description: "smoke", category: "test", risk_level: "T0", allowed_tools: [], required_capabilities: [], permission_scopes: [], activation_keywords: [], resources: [], enabled_by_default: false, trust_level: "workspace", scripts: [{ id: "run", runtime: "node", entrypoint: "run.mjs", workspace_access: "write" }] }), "utf8");
  const host = getSkillHost(); host.install("default", skillRoot); const skillPackage = host.getPackage("default", "contract-smoke")!; grantCapabilityScopes({ workspace_id: "default", subject_kind: "skill", subject_id: "contract-smoke", version: skillPackage.status.version, digest: skillPackage.packageDigest }, skillPackage.status.permission_scopes, "smoke"); host.load({ workspaceId: "default", session, skillId: "contract-smoke", actionId: null });
  const skill = await runSkillScript({ session, skillId: "contract-smoke", scriptId: "run", arguments: { probe: "ok" }, idempotencyKey: "smoke-skill", workspaceScopes: [{ read_globs: ["**/*"], write_globs: ["skill.txt"], deny_globs: [] }] });
  check("skill_input_scoped_write_root_readonly_network_none", skill.ok === true && (skill.changed_paths as string[]).includes("skill.txt"), skill);
  const artifact = spawnSync(process.execPath, ["scripts/artifact-worker-smoke.mjs"], { cwd: path.resolve(process.cwd(), "..", ".."), encoding: "utf8", windowsHide: true, timeout: 180_000 });
  check("artifact_worker_smoke", artifact.status === 0, { status: artifact.status, stdout: artifact.stdout, stderr: artifact.stderr });
} catch (error) {
  check("docker_runtime", false, error instanceof Error ? error.message : String(error));
} finally {
  report.finished_at = new Date().toISOString();
  report.passed = (report.checks as Array<{ passed: boolean }>).every((item) => item.passed);
  fs.mkdirSync(evidenceDirectory, { recursive: true });
  fs.writeFileSync(evidencePath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  report.evidence_path = evidencePath;
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  fs.rmSync(root, { recursive: true, force: true });
  if (!report.passed) process.exitCode = 1;
}
