import { getAgentDag, planSkippedHumanApprovalEndRepair, repairSkippedHumanApprovalEnd } from "../src/agent-orchestration-store.js";

const args = process.argv.slice(2);
const valueAfter = (flag: string) => args[args.indexOf(flag) + 1];
const dagId = args.includes("--dag") ? valueAfter("--dag") : null;
const workspaceId = args.includes("--workspace") ? valueAfter("--workspace")! : "default";
if (!dagId) throw new Error("Usage: --dag <id> [--workspace <id>] [--apply]");
const dag = getAgentDag(workspaceId, dagId);
if (!dag) throw new Error("DAG not found.");
const plan = planSkippedHumanApprovalEndRepair(dag);
if (!plan) throw new Error("No uniquely proven human-approval End condition defect was found.");
if (args.includes("--apply")) {
  const repaired = repairSkippedHumanApprovalEnd({ workspaceId, dagId, actor: "cli:repair-skipped-human-end" });
  process.stdout.write(`${JSON.stringify({ mode: "prepared", dag_id: dagId, status: repaired.status, plan, requires_explicit_resume: true })}\n`);
} else {
  process.stdout.write(`${JSON.stringify({ mode: "dry-run", dag_id: dagId, status: dag.status, plan })}\n`);
}
