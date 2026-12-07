import { isRequiredWebSource, userAllowsResearchGaps } from "./agent-task-web-contract.js";
import { assessResearchFindings, researchRequirements, type ResearchRequirement } from "./research-findings.js";
import type { ConversationActionRecord } from "./types.js";
import { isPlainObject, parseTerminalJsonObject } from "./utils.js";

export function requestsStructuredResearchFindings(request: string): boolean {
  return /\b(?:return|submit|output|provide|produce|include|report|deliver|generate)\b[^.;!?\n]{0,100}\bresearch_findings\b|(?:返回|输出|提交|提供|给出|包括|包含|生成|交付)[^。；！？\n]{0,100}\bresearch_findings\b/iu.test(request);
}

function canonicalSource(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
    url.hash = "";
    return url.href;
  } catch { return null; }
}

/** Direct turns share the workflow research validator and its durable read receipts. */
export function structuredResearchDeliveryIssue(request: string, reply: string, actions: ConversationActionRecord[]): string | null {
  if (!requestsStructuredResearchFindings(request)) return null;
  const rows = parseTerminalJsonObject(reply)?.research_findings;
  if (!Array.isArray(rows) || !rows.length || rows.length > 40 || rows.some(row => !isPlainObject(row) ||
    typeof row.id !== "string" || !/^[a-z][a-z0-9_-]{0,79}$/u.test(row.id))) {
    return "The requested research_findings delivery needs a nonempty JSON array with one row per requested ID.";
  }
  let requirements: ResearchRequirement[];
  try {
    requirements = researchRequirements(parseTerminalJsonObject(request) || undefined);
  } catch {
    return "The requested research requirements are invalid. Correct them before accepting the research delivery.";
  }
  if (!requirements.length) {
    const required = !userAllowsResearchGaps(request);
    requirements = rows.map(row => ({ id: row.id, scope: row.id, metric: row.id, period: "latest", required }));
  }
  const assessment = assessResearchFindings(requirements, rows, actions);
  if (assessment.issues.length) return `Research delivery has unverified items. ${assessment.issues.slice(0, 5).join(" ")}`;

  const declared = request.match(/https?:\/\/[^\s<>"`。，；、]+/gu) || [];
  const requiredSources = new Set(declared.filter(url => isRequiredWebSource(request, url))
    .map(url => canonicalSource(url.replace(/[)\],.;]+$/u, ""))).filter(Boolean));
  const citedSources = new Set(assessment.findings.filter(finding => finding.status === "verified")
    .map(finding => canonicalSource(finding.source_url)));
  if ([...requiredSources].some(url => !citedSources.has(url))) {
    return "The research delivery is missing a verified finding tied to a required original source.";
  }
  if (!assessment.findings.some(finding => finding.status === "verified")) {
    return "The submitted research findings contain no verified source evidence.";
  }
  return null;
}

export function requestsWorkspaceTestReceipt(request: string): boolean {
  const positive = request.replace(/\b(?:do not|don't|without|never)\s+(?:re-?)?(?:run|running|execute|executing)\b[^.;!?\n]*/giu, "")
    .replace(/(?:不要|无需|不用|不必|禁止|不得)\s*(?:再)?(?:运行|执行|跑)[^。；！？\n]*/gu, "");
  return /\b(?:run|rerun|execute)\s+(?:(?:the|all|existing|project|unit|public|integration|regression)\s+){0,7}tests?\b|\btest\s+(?:results|receipts|evidence)\b|(?:运行|执行|跑(?:一遍|一轮)?)\s*(?:(?:现有|已有|全部|项目|相关|公开|单元|回归|集成|全量|这套)\s*){0,5}(?:测试|单测)|测试(?:结果|回执|证据)/iu.test(positive);
}

function executedTest(action: ConversationActionRecord): boolean {
  if (action.tool_name !== "workspace_run_command") return false;
  const command = String(action.arguments.command || "").toLowerCase().replace(/\.(?:exe|cmd)$/u, "");
  const args = Array.isArray(action.arguments.args) ? action.arguments.args.map(String) : [];
  if (command === "node" || command === "deno") return command === "node" ? args.includes("--test") : args[0] === "test";
  if (command === "python" || command === "python3") return args[0] === "-m" && ["pytest", "unittest"].includes(args[1] || "");
  if (["npm", "pnpm", "yarn", "bun"].includes(command)) {
    const task = args[0] === "run" ? args[1] : args[0];
    return /^test(?::|$)/u.test(task || "");
  }
  if (["cargo", "go", "dotnet", "mvn", "gradle", "gradlew"].includes(command)) return /^(?:test|verify)$/u.test(args[0] || "");
  return ["pytest", "vitest", "jest", "mocha", "rspec", "ctest"].includes(command);
}

/** A passing test from before the staged edit cannot verify its final contents. */
export function workspaceDeliveryIssue(request: string, actions: ConversationActionRecord[]): string | null {
  if (!requestsWorkspaceTestReceipt(request)) return null;
  const latestWrite = actions.filter(action => action.status === "succeeded" && action.result?.ok === true &&
    action.result.idempotent_replay !== true &&
    ["workspace_apply_patch", "workspace_apply_operations"].includes(action.tool_name))
    .sort((a, b) => (b.completed_at || b.created_at).localeCompare(a.completed_at || a.created_at) || b.action_id.localeCompare(a.action_id))[0];
  if (!latestWrite) return null;
  const transaction = latestWrite.result?.transaction_id;
  const writeFinished = latestWrite.completed_at || latestWrite.created_at;
  const lastTest = actions.filter(action => executedTest(action) && action.result?.transaction_id === transaction && action.result?.idempotent_replay !== true &&
      (action.created_at > writeFinished || action.created_at === writeFinished && action.action_id > latestWrite.action_id))
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.action_id.localeCompare(a.action_id))[0];
  if (typeof transaction !== "string" || !lastTest || lastTest.status !== "succeeded" || lastTest.result?.ok !== true ||
    lastTest.result.exit_code !== 0) {
    return "The staged workspace changes have no passing test receipt from after the final edit. Run the requested tests on the staged changes before completing the task.";
  }
  return null;
}
