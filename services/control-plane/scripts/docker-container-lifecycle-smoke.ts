import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-container-lifecycle-smoke-"));
const repoRoot = path.resolve(process.cwd(), "..", "..");
const evidencePath = path.join(repoRoot, "output", "harness-rereview-20260922", "docker-container-lifecycle-smoke.json");
process.env.MY_MATE_DATA_DIR = path.join(root, "data");
process.env.MY_MATE_STORAGE_BACKEND = "file";
process.env.MY_MATE_RUNTIME_WORKER_IMAGE = "sha256:5c79e9107679d187885627222227e17212dbabc15e04b75ce1d83d2d6d321f3c";
const execFileAsync = promisify(execFile);
const FIXED_RUNTIME_IMAGE = "sha256:5c79e9107679d187885627222227e17212dbabc15e04b75ce1d83d2d6d321f3c";

function relevantContainers(): string[] {
  return execFileSync("docker", ["ps", "-a", "--format", "{{.Names}}"], { encoding: "utf8", windowsHide: true })
    .split(/\r?\n/u)
    .filter((name) => /^my-mate-(skill|artifact)-/u.test(name));
}

function sameNames(before: string[], after: string[]): boolean {
  return before.length === after.length && before.every((name) => after.includes(name));
}

async function waitForRunningReady(before: string[], marker: string): Promise<string> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const name = relevantContainers().find((candidate) => !before.includes(candidate));
    if (name) {
      const running = execFileSync("docker", ["inspect", "--format", "{{.State.Running}}", name], { encoding: "utf8", windowsHide: true }).trim() === "true";
      const logs = execFileSync("docker", ["logs", name], { encoding: "utf8", windowsHide: true });
      if (running && logs.includes(marker)) return name;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Container did not become running with ${marker}.`);
}

const report: Record<string, unknown> = {
  schema_version: 1,
  kind: "docker_container_lifecycle_smoke",
  scope: "Production runSkillScript timeout and abort with a SIGTERM-ignoring Runtime Worker script, production runArtifactWorker normal completion, and Artifact abort through a per-call replacement-image fixture.",
  started_at: new Date().toISOString(),
  checks: [],
};
const check = (name: string, passed: boolean, detail: unknown) => (report.checks as unknown[]).push({ name, passed, detail });

try {
  const { RUNTIME_WORKER_IMAGE, ARTIFACT_WORKER_IMAGE } = await import("../src/config.js");
  const imageId = execFileSync("docker", ["image", "inspect", RUNTIME_WORKER_IMAGE, "--format", "{{.Id}}"], { encoding: "utf8", windowsHide: true }).trim();
  check("runtime_worker_fixed_image", imageId === "sha256:5c79e9107679d187885627222227e17212dbabc15e04b75ce1d83d2d6d321f3c", { image: RUNTIME_WORKER_IMAGE, imageId });

  const { createSession } = await import("../src/session-store.js");
  const { registerWorkspaceBinding } = await import("../src/workspace-binding-store.js");
  const { getSkillHost } = await import("../src/skill-host.js");
  const { grantCapabilityScopes } = await import("../src/capability-grant-store.js");
  const { runSkillScript } = await import("../src/skill-script-runner.js");
  const { runArtifactWorker } = await import("../src/artifact-worker-runner.js");
  const workspace = path.join(root, "workspace");
  const skillRoot = path.join(root, "sigterm-ignoring-skill");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(skillRoot, { recursive: true });
  fs.writeFileSync(path.join(skillRoot, "SKILL.md"), "# Lifecycle smoke\n", "utf8");
  fs.writeFileSync(path.join(skillRoot, "run.mjs"), "console.log('skill-ready');process.on('SIGTERM',()=>{});setInterval(()=>{},1000);\n", "utf8");
  fs.writeFileSync(path.join(skillRoot, "my-mate.skill.json"), JSON.stringify({
    schema_version: 1, id: "container-lifecycle-smoke", name: "Container lifecycle smoke", version: "1.0.0",
    description: "Smoke fixture.", category: "test", risk_level: "T0", allowed_tools: [], required_capabilities: [],
    permission_scopes: [], activation_keywords: [], resources: [], enabled_by_default: false, trust_level: "workspace",
    scripts: [{ id: "ignore-sigterm", runtime: "node", entrypoint: "run.mjs", workspace_access: "read", timeout_seconds: 2 }],
  }), "utf8");
  const session = createSession({ initial_message: "Container lifecycle smoke", created_by: "smoke" });
  registerWorkspaceBinding({ workspaceId: session.workspace_id || "default", sessionId: session.session_id, desktopInstanceId: "smoke", capabilityId: "smoke", rootPath: workspace, access: "sandbox-write", scope: "session" });
  const host = getSkillHost();
  host.install("default", skillRoot);
  const packageItem = host.getPackage("default", "container-lifecycle-smoke")!;
  grantCapabilityScopes({ workspace_id: "default", subject_kind: "skill", subject_id: "container-lifecycle-smoke", version: packageItem.status.version, digest: packageItem.packageDigest }, packageItem.status.permission_scopes, "smoke");
  host.load({ workspaceId: "default", session, skillId: "container-lifecycle-smoke", actionId: null });

  const beforeSkill = relevantContainers();
  let skillError: unknown = null;
  try {
    await runSkillScript({ session, skillId: "container-lifecycle-smoke", scriptId: "ignore-sigterm", arguments: {}, idempotencyKey: "container-lifecycle-timeout" });
  } catch (error) {
    skillError = error;
  }
  const afterSkill = relevantContainers();
  check("skill_timeout_force_removes_sigterm_ignoring_container", (skillError as { code?: string } | null)?.code === "skill_script_execution_failed" && sameNames(beforeSkill, afterSkill), {
    error_code: (skillError as { code?: string } | null)?.code || null,
    before: beforeSkill,
    after: afterSkill,
  });

  const beforeAbort = relevantContainers();
  const abort = new AbortController();
  let abortError: unknown = null;
  let skillAbortRunningName: string | null = null;
  let skillAbortReady = false;
  const skillExecution = runSkillScript({ session, skillId: "container-lifecycle-smoke", scriptId: "ignore-sigterm", arguments: {}, idempotencyKey: "container-lifecycle-abort", signal: abort.signal })
    .then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));
  try {
    skillAbortRunningName = await waitForRunningReady(beforeAbort, "skill-ready");
    skillAbortReady = true;
    abort.abort(Object.assign(new Error("smoke cancellation"), { code: "ABORT_ERR" }));
    const outcome = await skillExecution;
    if (outcome.ok) check("skill_abort_started_before_cancellation", false, { running_name: skillAbortRunningName, reason: "Skill execution unexpectedly completed." });
    else abortError = outcome.error;
  } catch (error) {
    abortError = error;
  } finally {
    abort.abort(Object.assign(new Error("smoke cleanup cancellation"), { code: "ABORT_ERR" }));
    const outcome = await skillExecution;
    if (!outcome.ok && !abortError) abortError = outcome.error;
  }
  const afterAbort = relevantContainers();
  check("skill_abort_force_removes_sigterm_ignoring_container", skillAbortReady && (abortError as { code?: string } | null)?.code === "skill_script_execution_failed" && sameNames(beforeAbort, afterAbort), {
    error_code: (abortError as { code?: string } | null)?.code || null,
    ready: skillAbortReady,
    running_name_before_abort: skillAbortRunningName,
    before: beforeAbort,
    after: afterAbort,
  });

  const beforeArtifact = relevantContainers();
  const artifact = await runArtifactWorker({ outputName: "container-lifecycle.pdf", content: "# Container lifecycle smoke\n\nArtifact worker completed." });
  const afterArtifact = relevantContainers();
  check("artifact_worker_normal_completion_force_removes_container", artifact.content.subarray(0, 5).toString("ascii") === "%PDF-" && sameNames(beforeArtifact, afterArtifact), {
    sha256: artifact.sha256,
    before: beforeArtifact,
    after: afterArtifact,
  });

  const beforeArtifactAbort = relevantContainers();
  const artifactAbort = new AbortController();
  let artifactAbortError: unknown = null;
  let artifactAbortRunningName: string | null = null;
  let artifactAbortReady = false;
  const artifactExecution = runArtifactWorker({ outputName: "container-lifecycle-abort.pdf", content: "fixture", signal: artifactAbort.signal }, {
    execDocker: async (executable, args, options) => {
      if (args[0] !== "create") return await execFileAsync(executable, args, options as never);
      const imageIndex = args.lastIndexOf(ARTIFACT_WORKER_IMAGE);
      if (imageIndex < 0) throw new Error("Artifact smoke fixture could not locate the configured image.");
      const fixtureArgs = [...args];
      fixtureArgs.splice(imageIndex, 1, "--entrypoint", "node", FIXED_RUNTIME_IMAGE, "-e", "console.log('artifact-ready');process.on('SIGTERM',()=>{});setInterval(()=>{},1000)");
      return await execFileAsync(executable, fixtureArgs, options as never);
    },
  }).then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));
  try {
    artifactAbortRunningName = await waitForRunningReady(beforeArtifactAbort, "artifact-ready");
    artifactAbortReady = true;
    artifactAbort.abort(Object.assign(new Error("smoke cancellation"), { code: "ABORT_ERR" }));
    const outcome = await artifactExecution;
    if (outcome.ok) check("artifact_worker_abort_started_before_cancellation", false, { running_name: artifactAbortRunningName, reason: "Artifact execution unexpectedly completed." });
    else artifactAbortError = outcome.error;
  } catch (error) {
    artifactAbortError = error;
  } finally {
    artifactAbort.abort(Object.assign(new Error("smoke cleanup cancellation"), { code: "ABORT_ERR" }));
    const outcome = await artifactExecution;
    if (!outcome.ok && !artifactAbortError) artifactAbortError = outcome.error;
  }
  const afterArtifactAbort = relevantContainers();
  check("artifact_worker_abort_force_removes_sigterm_ignoring_container", artifactAbortReady && (artifactAbortError as { code?: string } | null)?.code === "artifact_worker_execution_failed" && sameNames(beforeArtifactAbort, afterArtifactAbort), {
    fixture_image: FIXED_RUNTIME_IMAGE,
    error_code: (artifactAbortError as { code?: string } | null)?.code || null,
    ready: artifactAbortReady,
    running_name_before_abort: artifactAbortRunningName,
    before: beforeArtifactAbort,
    after: afterArtifactAbort,
  });
} catch (error) {
  check("smoke_execution", false, error instanceof Error ? error.message : String(error));
} finally {
  report.finished_at = new Date().toISOString();
  report.passed = (report.checks as Array<{ passed: boolean }>).every((item) => item.passed);
  fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
  fs.writeFileSync(evidencePath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  fs.rmSync(root, { recursive: true, force: true });
  if (!report.passed) process.exitCode = 1;
}
