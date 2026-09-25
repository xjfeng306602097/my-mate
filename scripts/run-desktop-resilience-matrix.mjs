import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const repoRoot = path.resolve(import.meta.dirname, "..");
const controlPlaneRoot = path.join(repoRoot, "services", "control-plane");
const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
const outputDir = path.join(repoRoot, "output", "desktop-resilience-matrix", stamp);
const skipDesktopUi = process.env.MY_MATE_DESKTOP_RESILIENCE_SKIP_UI === "1";
const testArgs = ["--experimental-sqlite", "--import", "tsx", "--test", "--test-force-exit", "--test-concurrency=1"];

async function run(name, args, options = {}) {
  const logFile = path.join(outputDir, `${name}.log`);
  fs.writeFileSync(logFile, "", "utf8");
  console.log(`[START] ${name}`);
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd || repoRoot,
      env: { ...process.env, ...(options.environment || {}) },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const append = (chunk) => {
      fs.appendFileSync(logFile, chunk);
      output = (output + String(chunk)).slice(-20_000);
    };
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
  console.log(`[${result.ok ? "PASS" : "FAIL"}] ${name}`);
  return { ...result, log_file: logFile };
}

fs.mkdirSync(outputDir, { recursive: true });
const scenarios = [];

if (!skipDesktopUi) {
  scenarios.push(await run(
    "desktop_workflow_human_gate",
    ["apps/studio/scripts/desktop-human-gate-state-e2e.mjs"],
    { environment: { MY_MATE_HUMAN_GATE_E2E_PORT_BASE: "24560", MY_MATE_E2E_PACKAGED: "0", MY_MATE_E2E_DESKTOP_EXECUTABLE: "" } },
  ));
  scenarios.push(await run(
    "desktop_conversation_disconnect_refresh_restart_and_concurrent_continue",
    ["apps/studio/scripts/desktop-conversation-resilience-isolated-e2e.mjs"],
  ));
  scenarios.push(await run(
    "desktop_parallel_dag_switch_and_file_preview",
    ["apps/studio/scripts/desktop-dag-lifecycle-e2e.mjs"],
  ));
}

scenarios.push(await run(
  "delegation_recovery_parallel_gate_and_cancellation",
  [...testArgs, "test/delegation-role-correction.test.ts", "test/conversation-approval-claim.test.ts", "test/agent-dag-lifecycle-adversarial.test.ts"],
  { cwd: controlPlaneRoot },
));
scenarios.push(await run(
  "dag_process_restart_and_accepted_receipt_recovery",
  [...testArgs, "test/agent-dag-restart-process.test.ts", "test/agent-dag-runtime-worker-accepted-recovery.test.ts", "test/agent-dag-budget-relational-primary-envelope.test.ts"],
  { cwd: controlPlaneRoot },
));

scenarios.push(await run(
  "workspace_write_and_human_approval",
  [...testArgs, "test/workspace-binding.test.ts", "test/conversation-coding-workspace.test.ts", "test/windows-guarded-write.test.ts", "test/workspace-path-guard.test.ts"],
  { cwd: controlPlaneRoot, environment: { MY_MATE_ENABLE_LEGACY_RUN_CREATION: "1" } },
));
scenarios.push(await run(
  "retry_and_idempotent_side_effect_recovery",
  [...testArgs, "test/agent-dag-routing.test.ts"],
  { cwd: controlPlaneRoot, environment: { MY_MATE_ENABLE_LEGACY_RUN_CREATION: "1" } },
));
scenarios.push(await run(
  "network_interruption_and_sequence_resume",
  [...testArgs, "test/conversation-websocket.test.ts", "test/conversation-event-store.test.ts"],
  { cwd: controlPlaneRoot, environment: { MY_MATE_ENABLE_LEGACY_RUN_CREATION: "1" } },
));
scenarios.push(await run(
  "multi_instance_lease_fencing",
  [...testArgs, "test/agent-dag-lease-fencing.test.ts", "test/agent-orchestration.test.ts"],
  { cwd: controlPlaneRoot, environment: { MY_MATE_ENABLE_LEGACY_RUN_CREATION: "1" } },
));
scenarios.push(await run(
  "controlled_loop_budget_exhaustion",
  [...testArgs, "test/agent-dag-controlled-loop.test.ts"],
  { cwd: controlPlaneRoot, environment: { MY_MATE_ENABLE_LEGACY_RUN_CREATION: "1" } },
));

const report = {
  started_at: stamp,
  desktop_ui_required: !skipDesktopUi,
  desktop_e2e_evidence_directories: ["desktop-human-gate-state-e2e", "desktop-resilience-isolated-e2e", "lifecycle-adversarial/electron"].map((directory) => path.join(repoRoot, "output", directory)),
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
