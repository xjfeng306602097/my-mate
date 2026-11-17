export type ExecOutputMode = "text" | "json" | "stream-json";

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_APPROVAL = 3;
export const EXIT_TIMEOUT = 4;
export const EXIT_SIGINT = 130;

export type ConversationEvent = Record<string, unknown> & { type?: string };

export interface ExecSummary {
  conversation_id: string | null;
  request_id: string;
  status: "completed" | "failed" | "blocked" | "approval_required" | "timeout" | "interrupted";
  exit_code: number;
  final_message: string;
  error: { code: string; message: string } | null;
  usage: Record<string, unknown> | null;
  artifacts: unknown[];
  pending_approvals: Array<{ action_id: string; tool_name: string; risk_level: string; summary: string }>;
}

export function messageText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (content && typeof content === "object") {
    const text = (content as { text?: unknown }).text;
    if (typeof text === "string") return text;
  }
  return "";
}

function pick(record: unknown, key: string): unknown {
  return record && typeof record === "object" ? (record as Record<string, unknown>)[key] : undefined;
}

export function extractUsage(event: ConversationEvent): Record<string, unknown> | null {
  const message = event.assistant_message;
  const candidates = [
    pick(event, "usage"),
    pick(pick(message, "content"), "usage"),
    pick(pick(event, "provider_evidence"), "usage"),
    pick(pick(pick(message, "content"), "provider_evidence"), "usage"),
  ];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      return candidate as Record<string, unknown>;
    }
  }
  return null;
}

export function extractArtifacts(event: ConversationEvent): unknown[] {
  const message = event.assistant_message;
  const candidates = [
    pick(event, "artifacts"),
    pick(pick(message, "content"), "artifacts"),
    pick(message, "artifacts"),
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

/** Tool statuses that mean a human decision is required. */
export function isPendingApproval(event: ConversationEvent): boolean {
  return event.type === "conversation.tool" && event.status === "pending_approval";
}

export function isNeedsHuman(event: ConversationEvent): boolean {
  return event.type === "conversation.desktop_action";
}
