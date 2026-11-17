import type { ApiClientLike } from "../client.js";
import { ApiError } from "../client.js";
import type { CommandIo } from "../output.js";

export interface ApprovalsOptions {
  session: string;
  action?: string;
  onlyIfLowRisk?: boolean;
  json?: boolean;
}

interface PendingItem {
  action_id: string; tool_name: string; risk_level: string; low_risk: boolean; requested_at: string;
}

const failure = (io: CommandIo, error: unknown): number => {
  io.stderr(error instanceof ApiError ? `${error.code ? `${error.code}: ` : ""}${error.message}` : String(error));
  return 1;
};

export async function executeApprovalsList(client: ApiClientLike, options: ApprovalsOptions, io: CommandIo): Promise<number> {
  try {
    const result = await client.get<{ items: PendingItem[]; headless_approvals_enabled?: boolean }>(
      `/api/sessions/${encodeURIComponent(options.session)}/pending-approvals`);
    if (options.json) { io.stdout(JSON.stringify(result, null, 2)); return 0; }
    if (!result.items.length) { io.stdout("No pending approvals."); return 0; }
    for (const item of result.items) {
      io.stdout(`${item.action_id}\t${item.tool_name}\t${item.risk_level}\t${item.low_risk ? "low-risk" : "needs-review"}\t${item.requested_at}`);
    }
    if (result.headless_approvals_enabled === false) io.stderr("Note: headless approvals are disabled on this server (MY_MATE_HEADLESS_APPROVALS).");
    return 0;
  } catch (error) { return failure(io, error); }
}

export async function executeApprovalDecision(
  client: ApiClientLike, decision: "approve" | "reject", options: ApprovalsOptions & { action: string }, io: CommandIo,
): Promise<number> {
  try {
    const result = await client.post<Record<string, unknown>>(
      `/api/sessions/${encodeURIComponent(options.session)}/pending-approvals/${encodeURIComponent(options.action)}/${decision}`,
      decision === "approve" && options.onlyIfLowRisk ? { only_if_low_risk: true } : {});
    io.stdout(options.json ? JSON.stringify(result, null, 2) : `${options.action}: ${String(result.status ?? decision)}`);
    return 0;
  } catch (error) { return failure(io, error); }
}
