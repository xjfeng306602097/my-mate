import { listAgentDags } from "./agent-orchestration-store.js";
import { getAgentRun } from "./agent-runtime-store.js";
import { listSessionDagProposals } from "./dag-proposal-store.js";
import { getRun } from "./run-store.js";
import { getSession } from "./session-store.js";

export function claimedOrchestrationRecordIds(text: string): string[] {
  return [...text.matchAll(/\b(?:agent_dag|agent_run|run)_[a-z0-9][a-z0-9_-]*\b/giu)]
    .map((match) => match[0]);
}

export function guardConversationOrchestrationClaims(sessionId: string, text: string): {
  text: string;
  rejected: boolean;
  invalidIds: string[];
} {
  const session = getSession(sessionId);
  if (!session) return { text, rejected: false, invalidIds: [] };
  const proposals = listSessionDagProposals(sessionId);
  // Delegation can persist a DAG before the session's latest-DAG pointer is
  // updated. Validate both existence and ownership against the durable store.
  const dags = listAgentDags(session.workspace_id || "default", sessionId);
  const invalidIds = claimedOrchestrationRecordIds(text).filter((id) => {
    if (id.startsWith("agent_run_")) return !getAgentRun(id);
    if (id.startsWith("run_")) return !getRun(id);
    if (dags.some((dag) => dag.dag_id === id) ||
      proposals.some((proposal) => proposal.proposal_id === id)) return false;
    // Accept shortened UUIDs only when they identify one DAG in this session.
    return dags.filter((dag) => dag.dag_id.startsWith(id)).length !== 1;
  });
  const claimsCurrentOrchestration = /(?:已(?:创建|生成|确认|启动|开始|运行)[\s\S]{0,80}(?:dag|proposal|工作流)|(?:dag|proposal|workflow)[\s\S]{0,80}已(?:创建|生成|确认|启动|开始|运行)|(?:created|generated|confirmed|started|launched|running)[\s\S]{0,80}(?:dag|proposal|workflow)|(?:dag|proposal|workflow)[\s\S]{0,80}(?:has been|is now|is currently)\s+(?:created|generated|confirmed|started|launched|running))/iu.test(text);
  const hasDurableOrchestration = proposals.length > 0 || dags.length > 0;
  if (!invalidIds.length && (!claimsCurrentOrchestration || hasDurableOrchestration)) {
    return { text, rejected: false, invalidIds: [] };
  }
  const usesChinese = /[\u3400-\u9fff]/u.test(text);
  return {
    text: usesChinese
      ? `模型声称 DAG 已创建或正在执行，但 Control Plane 没有找到对应的真实记录${invalidIds.length ? `（无效 ID：${invalidIds.join("、")}）` : ""}。本轮不会把该声明当成完成；请重新发起 Proposal 或执行。`
      : `The model claimed that DAG work was created or running, but the Control Plane found no matching durable record${invalidIds.length ? ` (invalid IDs: ${invalidIds.join(", ")})` : ""}. This claim is not treated as completion; create the Proposal or start execution again.`,
    rejected: true,
    invalidIds: [...new Set(invalidIds)],
  };
}
