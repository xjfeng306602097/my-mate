import fs from "node:fs";
import { getAgentDag, listAgentDagGates } from "../src/agent-orchestration-store.js";
import { listWorkflowAgentRuns } from "../src/agent-runtime-store.js";
import { listConversationActions } from "../src/conversation-action-store.js";
import { agentDagTraceProjection } from "../src/agent-dag-trace.js";

const dagId = process.argv[2];
const workspaceId = process.argv[3] || "default";
const dag = dagId ? getAgentDag(workspaceId, dagId) : null;
if (!dag) throw new Error("Usage: agent-dag-trace.ts <existing-dag-id> [workspace-id] [output.json]");
const runs = listWorkflowAgentRuns(workspaceId, dagId!);
const actions = [...new Set(runs.flatMap(run => run.session_id ? [run.session_id] : []))].flatMap(listConversationActions);
const report = agentDagTraceProjection({ dag, runs, gates: listAgentDagGates(workspaceId, dagId), actions });
const json = `${JSON.stringify(report, null, 2)}\n`;
if (process.argv[4]) fs.writeFileSync(process.argv[4], json, { flag: "wx" });
else process.stdout.write(json);
