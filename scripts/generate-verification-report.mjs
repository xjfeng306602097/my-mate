import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateCommandEvidence } from "./verification-evidence.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = path.resolve(root, process.env.MY_MATE_VERIFICATION_REPORT_DIR || "output/verification");
const generatedAt = new Date().toISOString();
const resultPath = path.resolve(root, process.env.MY_MATE_VERIFICATION_RESULTS_FILE || path.join("output", "verification", "command-results.json"));
const desktopEvidencePath = path.join(root, "output", "desktop-workflow-production-e2e", "incident-evidence.json");
const conversationResiliencePointerPath = path.join(root, "output", "desktop-conversation-resilience-e2e", "latest.json");

function readCommandResults() {
  if (!existsSync(resultPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(resultPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.commands)) return null;
    return {
      status: parsed.status === "passed" && validateCommandEvidence(parsed, root) ? "passed" : "failed",
      source_binding: parsed.source_binding || null,
      source_stable: validateCommandEvidence(parsed, root),
      scope: parsed.scope || "unknown",
      commands: parsed.commands.map((item) => ({
        name: typeof item?.name === "string" ? item.name : "unknown",
        command: typeof item?.command === "string" ? item.command : "unknown",
        status: ["passed", "failed"].includes(String(item?.status)) ? item.status : "unknown",
        exit_code: Number.isInteger(item?.exit_code) ? item.exit_code : null,
        duration_ms: Number.isFinite(item?.duration_ms) ? item.duration_ms : null,
        started_at: typeof item?.started_at === "string" ? item.started_at : null,
        finished_at: typeof item?.finished_at === "string" ? item.finished_at : null,
        evidence: item?.evidence || null,
      })),
    };
  } catch {
    return null;
  }
}

function readDesktopE2E() {
  if (!existsSync(desktopEvidencePath)) {
    return { status: "not_run", evidence_file: path.relative(root, desktopEvidencePath).replaceAll("\\", "/") };
  }
  try {
    const evidence = JSON.parse(readFileSync(desktopEvidencePath, "utf8"));
    const finalSummary = Array.isArray(evidence?.steps)
      ? evidence.steps.find((step) => step?.name === "incident_final_summary")
      : null;
    const completed = evidence?.ok === true &&
      typeof evidence?.completed_at === "string" &&
      finalSummary?.completion_contract_status === "satisfied";
    return {
      status: completed ? "historical_unbound" : "failed",
      evidence_file: path.relative(root, desktopEvidencePath).replaceAll("\\", "/"),
      scenario: "production-incident",
      started_at: typeof evidence?.started_at === "string" ? evidence.started_at : null,
      completed_at: typeof evidence?.completed_at === "string" ? evidence.completed_at : null,
      agent_dag_id: typeof evidence?.dag_id === "string" ? evidence.dag_id : null,
      completion_contract_status: typeof finalSummary?.completion_contract_status === "string"
        ? finalSummary.completion_contract_status
        : null,
    };
  } catch {
    return { status: "failed", evidence_file: path.relative(root, desktopEvidencePath).replaceAll("\\", "/") };
  }
}

function readConversationResilienceE2E() {
  if (!existsSync(conversationResiliencePointerPath)) {
    return { status: "not_run", evidence_file: "output/desktop-conversation-resilience-e2e/latest.json" };
  }
  try {
    const pointer = JSON.parse(readFileSync(conversationResiliencePointerPath, "utf8"));
    const evidencePath = typeof pointer?.evidence_file === "string" ? pointer.evidence_file : "";
    if (!evidencePath || !existsSync(evidencePath)) {
      return { status: "failed", evidence_file: path.relative(root, evidencePath || conversationResiliencePointerPath).replaceAll("\\", "/") };
    }
    const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
    const phases = Array.isArray(evidence?.phases) ? evidence.phases : [];
    const required = new Set([
      "websocket_disconnect_and_reconnect",
      "renderer_refresh_replayed_session",
      "physical_desktop_service_restart",
      "concurrent_continue_fenced",
      "single_resumed_turn_completed",
    ]);
    const passed = evidence?.ok === true && required.size === phases.filter((phase) => phase?.ok === true && required.has(phase?.name)).length;
    return {
      status: passed ? "historical_unbound" : "failed",
      evidence_file: path.relative(root, evidencePath).replaceAll("\\", "/"),
      started_at: typeof evidence?.started_at === "string" ? evidence.started_at : null,
      completed_at: typeof evidence?.completed_at === "string" ? evidence.completed_at : null,
      session_id: typeof evidence?.session_id === "string" ? evidence.session_id : null,
      screenshot_count: Array.isArray(evidence?.screenshots) ? evidence.screenshots.length : 0,
    };
  } catch {
    return { status: "failed", evidence_file: "output/desktop-conversation-resilience-e2e/latest.json" };
  }
}

function git(...args) {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return "unavailable";
  }
}

function walk(directory) {
  const results = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (["node_modules", "dist", ".git", "tmp", "output"].includes(entry.name)) continue;
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) results.push(...walk(target));
    else if (/\.(?:test\.(?:ts|mjs|js)|spec\.(?:ts|mjs|js))$/u.test(entry.name)) results.push(target);
  }
  return results;
}

const testFiles = walk(root);
const testCount = testFiles.reduce((total, file) => {
  const source = readFileSync(file, "utf8");
  return total + (source.match(/\b(?:test|it)\s*\(/gu) || []).length;
}, 0);
const commandResults = readCommandResults();
const desktopE2E = readDesktopE2E();
const conversationResilienceE2E = readConversationResilienceE2E();
const commands = commandResults?.commands.map((item) => item.command) || ["npm run check", "npm test"];
const report = {
  schema_version: 1,
  generated_at: generatedAt,
  git: {
    sha: git("rev-parse", "HEAD"),
    branch: git("branch", "--show-current"),
    dirty: git("status", "--porcelain") !== "",
  },
  runtime: {
    node: process.version,
    platform: process.platform,
    architecture: process.arch,
  },
  verification: {
    status: commandResults?.status || "not_run",
    source_binding: commandResults?.source_binding || null,
    source_stable: commandResults?.source_stable || false,
    scope: commandResults?.scope || "unknown",
    commands,
    command_results: commandResults?.commands || [],
    discovered_test_files: testFiles.length,
    discovered_test_cases: testCount,
  },
  desktop_e2e: desktopE2E,
  conversation_resilience_e2e: conversationResilienceE2E,
};

mkdirSync(outputDir, { recursive: true });
writeFileSync(path.join(outputDir, "verification-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
writeFileSync(path.join(outputDir, "verification-report.md"), [
  "# Verification Report",
  "",
  `- Generated: ${generatedAt}`,
  `- Commit: ${report.git.sha}`,
  `- Branch: ${report.git.branch || "detached"}`,
  `- Dirty worktree: ${report.git.dirty ? "yes" : "no"}`,
  `- Node: ${report.runtime.node}`,
  `- Platform: ${report.runtime.platform}/${report.runtime.architecture}`,
  `- Test files discovered: ${testFiles.length}`,
  `- Test cases discovered: ${testCount}`,
  `- Verification status: ${report.verification.status}`,
  "",
  "## Commands",
  "",
  ...(report.verification.command_results.length
    ? report.verification.command_results.map((command) => `- \`${command.command}\`: ${command.status} (exit ${command.exit_code ?? "unknown"}, ${command.duration_ms ?? "unknown"} ms)`)
    : commands.map((command) => `- \`${command}\`: not run by this report command`)),
  "",
  "## Desktop E2E",
  "",
  `- Production incident workflow: ${desktopE2E.status}`,
  `- Evidence: \`${desktopE2E.evidence_file}\``,
  ...(desktopE2E.scenario ? [`- Scenario: ${desktopE2E.scenario}`] : []),
  ...(desktopE2E.started_at ? [`- Started: ${desktopE2E.started_at}`] : []),
  ...(desktopE2E.completed_at ? [`- Completed: ${desktopE2E.completed_at}`] : []),
  ...(desktopE2E.agent_dag_id ? [`- AgentDag: ${desktopE2E.agent_dag_id}`] : []),
  ...(desktopE2E.completion_contract_status ? [`- Completion contract: ${desktopE2E.completion_contract_status}`] : []),
  "",
  "## Conversation Recovery E2E",
  "",
  `- Electron disconnect, refresh, restart, and concurrent Continue: ${conversationResilienceE2E.status}`,
  `- Evidence: \`${conversationResilienceE2E.evidence_file}\``,
  ...(conversationResilienceE2E.started_at ? [`- Started: ${conversationResilienceE2E.started_at}`] : []),
  ...(conversationResilienceE2E.completed_at ? [`- Completed: ${conversationResilienceE2E.completed_at}`] : []),
  ...(conversationResilienceE2E.session_id ? [`- Session: ${conversationResilienceE2E.session_id}`] : []),
  ...(Number.isInteger(conversationResilienceE2E.screenshot_count) ? [`- Screenshot evidence: ${conversationResilienceE2E.screenshot_count}`] : []),
  "",
].join("\n"), "utf8");

console.log(JSON.stringify({ ok: true, output_dir: outputDir, test_files: testFiles.length, test_cases: testCount }));
