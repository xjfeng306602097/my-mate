import { planAggregationFailureRecovery, repairAggregationFailureDags } from "../src/agent-orchestration-store.js";

const args = process.argv.slice(2);
const knownFlags = new Set(["--apply", "--workspace", "--dag"]);
for (const [index, arg] of args.entries()) {
  if (arg.startsWith("--") && !knownFlags.has(arg)) throw new Error(`Unknown flag: ${arg}`);
  if (!arg.startsWith("--") && !["--workspace", "--dag"].includes(args[index - 1] || "")) throw new Error(`Unexpected argument: ${arg}`);
}
const valueAfter = (flag: string): string | null => {
  const index = args.indexOf(flag);
  if (index < 0) return null;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value.`);
  return value;
};
const workspaceId = valueAfter("--workspace") || undefined;
const dagId = valueAfter("--dag") || undefined;
const apply = args.includes("--apply");

let plan = planAggregationFailureRecovery(workspaceId);
if (dagId) plan = plan.filter((candidate) => candidate.dag_id === dagId);

if (!apply) {
  process.stdout.write(`${JSON.stringify({ mode: "dry-run", workspace_id: workspaceId || null, dag_id: dagId || null, candidates: plan }, null, 2)}\n`);
  process.exitCode = 0;
} else {
  const repaired = repairAggregationFailureDags({ workspaceId, dagId, dryRun: false, actor: "cli:repair-aggregation-failures" });
  const repairedIds = new Set(repaired.map((candidate) => candidate.dag_id));
  const skipped = plan.filter((candidate) => !repairedIds.has(candidate.dag_id));
  process.stdout.write(`${JSON.stringify({ mode: "apply", workspace_id: workspaceId || null, dag_id: dagId || null, repaired, skipped }, null, 2)}\n`);
  if (skipped.length) process.exitCode = 1;
}
