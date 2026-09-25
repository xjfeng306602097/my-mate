import { applyHistoricalAgentDagReviewRepair, planHistoricalAgentDagReviewRepair } from "../src/agent-dag-review-repair.js";

const args = process.argv.slice(2);
const valueAfter = (flag: string): string | null => {
  const index = args.indexOf(flag);
  return index < 0 ? null : args[index + 1] || null;
};
const workspaceId = valueAfter("--workspace") || "default";
const dagId = valueAfter("--dag");
const reviewerNodeId = valueAfter("--reviewer");
const resultIds = args.filter((value, index) => args[index - 1] === "--result");
if (!dagId || !reviewerNodeId || !resultIds.length) throw new Error("Usage: --dag <id> --reviewer <node-id> --result <result-id> [--result <result-id>] [--workspace <id>] [--apply]");
const plan = planHistoricalAgentDagReviewRepair({ workspaceId, dagId, reviewerNodeId, resultIds });
if (!args.includes("--apply")) {
  process.stdout.write(`${JSON.stringify({ mode: "dry-run", plan }, null, 2)}\n`);
} else {
  process.stdout.write(`${JSON.stringify({ mode: "prepared", plan: applyHistoricalAgentDagReviewRepair({ plan, actor: "cli:repair-historical-dag-review" }) }, null, 2)}\n`);
}
