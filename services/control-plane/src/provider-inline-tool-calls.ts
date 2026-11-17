import { randomUUID } from "node:crypto";
import type { ConversationToolCall } from "./conversation-tools.js";

/*
 * Some DeepSeek models write their native tool-call markup ("DSML") into the
 * reply text instead of the function-calling fields, especially in a round
 * that offered no tools. Seen in the wild (docs/146 U-27):
 *
 *   <｜｜DSML｜｜ calls>
 *   <｜｜DSML｜｜ invoke name="dag_status">
 *   <｜｜DSML｜｜ parameter name="dag_id" string="true">agent_dag_…</｜｜DSML｜｜ parameter>
 *   </｜｜DSML｜｜ invoke>
 *   </｜｜DSML｜｜ calls>
 *
 * The official template uses single bars and `function_calls`; both forms,
 * ASCII or full-width bars, are accepted. The markup is never shown to the
 * user: the stream filter holds it back, and the parser turns it into real
 * tool calls or reports it as malformed.
 */

const BAR = "[|\\uFF5C]{1,2}";
const MARK = `${BAR}\\s*DSML\\s*${BAR}\\s*`;
const OPENER = new RegExp(`<\\s*${MARK}`, "u");
const BLOCK = new RegExp(`<\\s*${MARK}(?:function_calls|tool_calls|calls)\\s*>([\\s\\S]*?)(?:<\\s*/\\s*${MARK}(?:function_calls|tool_calls|calls)\\s*>|$)`, "gu");
const INVOKE = new RegExp(`<\\s*${MARK}invoke\\s+name\\s*=\\s*"([^"]+)"\\s*>([\\s\\S]*?)<\\s*/\\s*${MARK}invoke\\s*>`, "gu");
const PARAMETER = new RegExp(`<\\s*${MARK}parameter\\s+name\\s*=\\s*"([^"]+)"(?:\\s+string\\s*=\\s*"(true|false)")?\\s*>([\\s\\S]*?)<\\s*/\\s*${MARK}parameter\\s*>`, "gu");
const OPENER_FORMS = ["<｜DSML｜", "<｜｜DSML｜｜", "<|DSML|", "<||DSML||"];

export type InlineToolCallMarkup = "parsed" | "malformed";

export interface InlineToolCallParse {
  /** Reply text with every DSML block removed. */
  visibleText: string;
  calls: ConversationToolCall[];
  /** Set when the text contained DSML markup at all. */
  markup: InlineToolCallMarkup | null;
}

export function containsInlineToolCallMarkup(text: string): boolean {
  return OPENER.test(text);
}

function parameterValue(raw: string, stringFlag: string | undefined): unknown {
  if (stringFlag === "true") return raw;
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return stringFlag === "false" ? trimmed : raw;
  }
}

export function parseInlineToolCalls(text: string, idPrefix = `call_dsml_${randomUUID().slice(0, 8)}`): InlineToolCallParse {
  if (!containsInlineToolCallMarkup(text)) return { visibleText: text, calls: [], markup: null };
  const calls: ConversationToolCall[] = [];
  for (const block of text.matchAll(BLOCK)) {
    for (const invoke of (block[1] || "").matchAll(INVOKE)) {
      const name = invoke[1]!.trim();
      if (!name) continue;
      const args: Record<string, unknown> = {};
      for (const parameter of (invoke[2] || "").matchAll(PARAMETER)) {
        args[parameter[1]!.trim()] = parameterValue(parameter[3] || "", parameter[2]);
      }
      calls.push({ id: `${idPrefix}_${calls.length + 1}`, name, arguments: args });
    }
  }
  // Remove whole blocks, then any stray opener tail the model left unclosed.
  const withoutBlocks = text.replace(BLOCK, "");
  const stray = withoutBlocks.search(OPENER);
  const visibleText = (stray === -1 ? withoutBlocks : withoutBlocks.slice(0, stray)).replace(/\n{3,}/gu, "\n\n").trim();
  return { visibleText, calls, markup: calls.length ? "parsed" : "malformed" };
}

function possibleOpenerPrefix(tail: string): boolean {
  const compact = tail.replace(/\s+/gu, "");
  return compact.length > 0 && OPENER_FORMS.some((form) => form.startsWith(compact) || compact.startsWith(form));
}

/**
 * Streaming guard: returns only the text that is safe to show. Everything
 * from the first DSML opener on is held back for `finish()`, and a trailing
 * "<｜" that might become an opener waits for the next delta.
 */
export function createInlineToolCallStreamFilter() {
  let pending = "";
  let captured = "";
  let capturing = false;
  return {
    push(delta: string): string {
      if (!delta) return "";
      if (capturing) {
        captured += delta;
        return "";
      }
      pending += delta;
      const opener = pending.search(OPENER);
      if (opener !== -1) {
        const visible = pending.slice(0, opener);
        captured = pending.slice(opener);
        pending = "";
        capturing = true;
        return visible;
      }
      const lastAngle = pending.lastIndexOf("<");
      if (lastAngle !== -1 && pending.length - lastAngle <= 16 && possibleOpenerPrefix(pending.slice(lastAngle))) {
        const visible = pending.slice(0, lastAngle);
        pending = pending.slice(lastAngle);
        return visible;
      }
      const visible = pending;
      pending = "";
      return visible;
    },
    /** Text still held back when the stream ends: a plain tail or captured markup. */
    finish(): { tail: string; captured: string } {
      const result = capturing ? { tail: "", captured } : { tail: pending, captured: "" };
      pending = "";
      captured = "";
      capturing = false;
      return result;
    },
  };
}
