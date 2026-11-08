import fs from "node:fs";
import { getAgentDag, listAgentDagGates } from "../src/agent-orchestration-store.js";
import { listWorkflowAgentRuns } from "../src/agent-runtime-store.js";
import { agentDagTraceProjection } from "../src/agent-dag-trace.js";
import { reconcileAgentInvoice } from "../src/agent-cost-reconciliation.js";

const [dagId, workspaceId, invoiceFile, outputFile] = process.argv.slice(2);
if (!dagId || !workspaceId || !invoiceFile || !outputFile) throw new Error("Usage: reconcile-agent-invoice.ts <dag-id> <workspace-id> <invoice.json> <new-output.json>");
const dag = getAgentDag(workspaceId, dagId);
if (!dag) throw new Error("DAG not found in this Workspace");
const trace = agentDagTraceProjection({ dag, runs: listWorkflowAgentRuns(workspaceId, dagId), gates: listAgentDagGates(workspaceId, dagId), actions: [] });
const report = reconcileAgentInvoice({ receiptIds: trace.aggregate_receipt_run_ids,
  reportedCosts: trace.aggregate_receipt_run_ids.map(id => trace.receipts.find(receipt => receipt.agent_run_id === id)!.usage.provider_reported_cost),
  invoice: JSON.parse(fs.readFileSync(invoiceFile, "utf8")) });
fs.writeFileSync(outputFile, JSON.stringify({ dag_id: dagId, workspace_id: workspaceId, ...report }, null, 2), { flag: "wx" });
console.log(JSON.stringify({ status: report.status, output: outputFile }));
process.exitCode = report.status === "matched" ? 0 : 1;
