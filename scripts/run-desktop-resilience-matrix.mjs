import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const repoRoot = path.resolve(import.meta.dirname, "..");
const controlPlaneRoot = path.join(repoRoot, "services", "control-plane");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const outputDir = path.join(repoRoot, "output", "desktop-resilience-matrix", stamp);
const skipDesktopUi = process.env.MY_MATE_DESKTOP_RESILIENCE_SKIP_UI === "1";

function run(name, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd || repoRoot,
      env: { ...process.env, ...(options.environment || {}) },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const append = (chunk) => { output += String(chunk); };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.once("error", (error) => resolve({ name, ok: false, error: error.message, output }));
    child.once("exit", (code, signal) => resolve({
      name,
      ok: code === 0,
      code,
      signal,
      output: output.slice(-20_000),
    }));
  });
}

fs.mkdirSync(outputDir, { recursive: true });
const scenarios = [];

if (!skipDesktopUi) {
  scenarios.push(await run(
    "desktop_workflow_human_gate",
    ["apps/studio/scripts/desktop-workflow-e2e.mjs"],
    { environment: { MY_MATE_DESKTOP_WORKFLOW_SCENARIO: "production-incident" } },
  ));
  scenarios.push(await run(
    "desktop_conversation_disconnect_refresh_restart_and_concurrent_continue",
    ["apps/studio/scripts/desktop-conversation-resilience-e2e.mjs"],
  ));
}

scenarios.push(await run(
  "workspace_write_and_human_approval",
  ["--experimental-sqlite", "--import", "tsx", "--test", "test/workspace-binding.test.ts", "test/conversation-coding-workspace.test.ts"],
  { cwd: controlPlaneRoot, environment: { MY_MATE_ENABLE_LEGACY_RUN_CREATION: "1" } },
));
scenarios.push(await run(
  "retry_and_idempotent_side_effect_recovery",
  ["--experimental-sqlite", "--import", "tsx", "--test", "test/agent-dag-routing.test.ts", "test/conversation-coding-workspace.test.ts"],
  { cwd: controlPlaneRoot, environment: { MY_MATE_ENABLE_LEGACY_RUN_CREATION: "1" } },
));
scenarios.push(await run(
  "network_interruption_and_sequence_resume",
  ["--experimental-sqlite", "--import", "tsx", "--test", "test/conversation-websocket.test.ts", "test/conversation-event-store.test.ts"],
  { cwd: controlPlaneRoot, environment: { MY_MATE_ENABLE_LEGACY_RUN_CREATION: "1" } },
));
scenarios.push(await run(
  "multi_instance_lease_fencing",
  ["--experimental-sqlite", "--import", "tsx", "--test", "test/agent-dag-lease-fencing.test.ts", "test/agent-orchestration.test.ts"],
  { cwd: controlPlaneRoot, environment: { MY_MATE_ENABLE_LEGACY_RUN_CREATION: "1" } },
));
scenarios.push(await run(
  "controlled_loop_budget_exhaustion",
  ["--experimental-sqlite", "--import", "tsx", "--test", "test/agent-dag-controlled-loop.test.ts"],
  { cwd: controlPlaneRoot, environment: { MY_MATE_ENABLE_LEGACY_RUN_CREATION: "1" } },
));

const report = {
  started_at: stamp,
  desktop_ui_required: !skipDesktopUi,
  desktop_e2e_evidence_directory: path.join(repoRoot, "output", "desktop-workflow-production-e2e"),
  scenarios,
  ok: scenarios.every((scenario) => scenario.ok),
};
fs.writeFileSync(path.join(outputDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
fs.writeFileSync(
  path.join(outputDir, "report.md"),
  `# Desktop Resilience Matrix\n\n- Desktop UI required: ${report.desktop_ui_required}\n- Result: ${report.ok ? "passed" : "failed"}\n\n${scenarios.map((scenario) => `- ${scenario.ok ? "PASS" : "FAIL"} ${scenario.name}`).join("\n")}\n`,
  "utf8",
);
console.log(JSON.stringify({ ok: report.ok, output_dir: outputDir, scenarios: scenarios.map(({ name, ok }) => ({ name, ok })) }, null, 2));
process.exitCode = report.ok ? 0 : 1;
