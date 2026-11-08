import { listSessionMessages } from "./session-message-store.js";
import type {
  AutopilotMode,
  MemoryCandidateOperation,
  MemoryCandidateRisk,
  MemoryKind,
  MemorySensitivity,
  MemorySourceOrigin,
  SessionMessageRecord,
  SessionRecord,
} from "./types.js";

export type MemoryPolicyOutcome = "commit" | "stage" | "reject";

export interface MemoryPolicyDecision {
  outcome: MemoryPolicyOutcome;
  mode: AutopilotMode;
  origin: MemorySourceOrigin;
  risk: MemoryCandidateRisk;
  reason: string;
}

function messageText(message: SessionMessageRecord): string {
  const content = message.content || {};
  for (const key of ["text", "narrative_reply", "turn_summary", "summary"]) {
    const value = content[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

export function latestUserMemoryEvidence(sessionId: string): {
  messageId: string | null;
  text: string;
} {
  const latest = listSessionMessages(sessionId)
    .filter((message) => message.role === "user")
    .filter((message) => !!messageText(message))
    .at(-1);
  return {
    messageId: latest?.message_id || null,
    text: latest ? messageText(latest) : "",
  };
}

const REMEMBER_INTENT = /(?:\b(?:remember|memorize|save this|keep (?:this|that) in mind|do not forget|don't forget)\b|记住|帮我记|请记|记下来|保存.{0,8}记忆|以后.{0,12}(?:都|请|要)|下次.{0,12}记得)/iu;
const FORGET_INTENT = /(?:\b(?:forget|remove|delete|clear)\b.{0,24}(?:\bmemor(?:y|ies)\b|记忆)|\bdo not remember\b|\bdon't remember\b|忘记|忘掉|别记|不要记|(?:删除|删掉|清除).{0,24}(?:记忆|memor(?:y|ies))|(?:记忆|memor(?:y|ies)).{0,24}(?:删除|删掉|清除))/iu;
const NEGATED_FORGET_INTENT = /\b(?:do not|don't|never)\s+(?:delete|remove|clear|forget)\b|(?:不要|别|不用|无需|不需要|不想|不希望|不能|不可以|不)[^。！？!?\n，,]{0,48}(?:删除|删掉|移除|清除|忘记|忘掉)/iu;

export function explicitMemoryManagement(session: SessionRecord, operation: "update" | "restore" | "cleanup" | "consolidate"): boolean {
  const text = latestUserMemoryEvidence(session.session_id).text;
  if (/(?:不要|别|无需|不用|不需要|不想|不希望|不能|不可以|不)[^。！？!?\n，,]{0,48}(?:修改|更新|更正|编辑|恢复|清理|清洗|去重|整理|合并)|\b(?:do not|don't|never)\s+(?:update|edit|restore|clean|deduplicate|consolidate|merge)/iu.test(text)) return false;
  const verb = operation === "update" ? /修改|更新|更正|编辑|改成|\b(?:update|edit|correct|replace)\b/iu
    : operation === "restore" ? /恢复|还原|撤销删除|\b(?:restore|undelete)\b/iu
    : operation === "consolidate" ? /整理|合并|归并|巩固|\b(?:consolidate|merge|tidy|organi[sz]e)\b/iu
    : /清理|清洗|去重|删除.{0,12}(?:重复|过期)|\b(?:clean(?:up)?|deduplicate|remove duplicates)\b/iu;
  return /记忆|memory|memories/iu.test(text) && verb.test(text);
}

export function resolveMemorySourceOrigin(
  session: SessionRecord,
  operation: MemoryCandidateOperation,
): { origin: "explicit_user" | "inferred"; messageId: string | null } {
  const evidence = latestUserMemoryEvidence(session.session_id);
  const explicit = operation === "delete"
    ? FORGET_INTENT.test(evidence.text) && !NEGATED_FORGET_INTENT.test(evidence.text)
    : operation === "update" ? explicitMemoryManagement(session, "update") : REMEMBER_INTENT.test(evidence.text);
  return {
    origin: explicit ? "explicit_user" : "inferred",
    messageId: evidence.messageId,
  };
}

export function resolveMemoryAutonomyMode(session: SessionRecord): AutopilotMode {
  const value = session.metadata?.autonomy_mode;
  return value === "review_first" || value === "autopilot" ? value : "assisted";
}

export function deriveMemoryRisk(input: {
  operation: MemoryCandidateOperation;
  kind?: MemoryKind;
  sensitivity: MemorySensitivity;
  confidence?: number;
}): MemoryCandidateRisk {
  if (input.sensitivity === "restricted" || input.operation === "delete") return "high";
  if (input.sensitivity === "private" || input.kind === "decision" || input.kind === "lesson") {
    return "medium";
  }
  if (typeof input.confidence === "number" && input.confidence < 0.85) return "medium";
  return "low";
}

/**
 * Single source of truth for whether a durable memory mutation may be applied
 * without human review. The approved boundary ("explicit + low-risk inferred")
 * auto-commits only low-risk, personal `fact`/`preference` creates. Everything
 * else — decision, convention, lesson, private/restricted sensitivity, delete,
 * medium/high risk, or an explicit `review_first` posture — stays staged.
 *
 * `write_mode === "disabled"` is handled earlier at every call site, so it is
 * not repeated here.
 */
export function shouldAutoCommitMemory(input: {
  operation: MemoryCandidateOperation;
  kind: MemoryKind;
  sensitivity: MemorySensitivity;
  risk: MemoryCandidateRisk;
  mode: AutopilotMode;
}): boolean {
  return (
    input.operation === "create" &&
    input.mode !== "review_first" &&
    (input.kind === "fact" || input.kind === "preference") &&
    input.sensitivity === "normal" &&
    input.risk === "low"
  );
}

export function decideMemoryMutation(input: {
  session: SessionRecord;
  operation: MemoryCandidateOperation;
  origin: MemorySourceOrigin;
  risk: MemoryCandidateRisk;
  sensitivity: MemorySensitivity;
}): MemoryPolicyDecision {
  const mode = resolveMemoryAutonomyMode(input.session);
  if (input.sensitivity === "restricted") {
    return {
      outcome: "stage",
      mode,
      origin: input.origin,
      risk: "high",
      reason: "Restricted memory always requires human review.",
    };
  }
  if (mode === "review_first") {
    return {
      outcome: "stage",
      mode,
      origin: input.origin,
      risk: input.risk,
      reason: "Review First requires approval for every durable memory mutation.",
    };
  }
  if (input.operation === "delete" && input.origin !== "explicit_user") {
    return {
      outcome: "stage",
      mode,
      origin: input.origin,
      risk: "high",
      reason: "Inferred deletion is never applied without review.",
    };
  }
  if (mode === "assisted") {
    return input.origin === "explicit_user"
      ? {
          outcome: "commit",
          mode,
          origin: input.origin,
          risk: input.risk,
          reason: "Assisted mode accepts an explicit user memory request.",
        }
      : {
          outcome: "stage",
          mode,
          origin: input.origin,
          risk: input.risk,
          reason: "Assisted mode stages inferred memory for review.",
        };
  }
  if (input.origin === "explicit_user" || input.risk === "low") {
    return {
      outcome: "commit",
      mode,
      origin: input.origin,
      risk: input.risk,
      reason: input.origin === "explicit_user"
        ? "Autopilot accepts an explicit user memory request."
        : "Autopilot may commit low-risk inferred memory with an auditable tool result.",
    };
  }
  return {
    outcome: "stage",
    mode,
    origin: input.origin,
    risk: input.risk,
    reason: "Autopilot stages medium- and high-risk inferred memory for review.",
  };
}
