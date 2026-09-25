import { acquireAgentDagLease, getAgentDagFencingToken, getAgentDagLease } from "../../src/agent-dag-lease-store.js";

const dagId = process.argv[2];
if (!dagId) throw new Error("Usage: agent-dag-lease-race-worker.ts <dag-id>");

const startAt = Number(process.argv[3] || 0);
if (Number.isFinite(startAt) && startAt > Date.now()) {
  await new Promise((resolve) => setTimeout(resolve, startAt - Date.now()));
}

if (process.argv[4] === "read") {
  const lease = getAgentDagLease("default", dagId);
  process.stdout.write(`${JSON.stringify(lease ? { lease_id: lease.lease_id, token: lease.fencing_token, fence: getAgentDagFencingToken("default", dagId) } : null)}\n`);
  process.exit(0);
}

const lease = acquireAgentDagLease({ workspaceId: "default", dagId, ownerId: `race-worker:${process.pid}`, ttlMs: 5_000 });
process.stdout.write(`${JSON.stringify(lease ? { owner: lease.owner_id, token: lease.fencing_token } : null)}\n`);
