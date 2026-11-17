import { TURN_CONTEXT_HEADER, TURN_DIRECTIVE_HEADER, TURN_MEMORY_HEADER } from "../src/context-turn-header.js";
/**
 * Every server-authored instruction in a provider request body: the system
 * prefix (OpenAI system messages, Anthropic `system`, Responses `instructions`)
 * plus the per-turn context block that the cache-stable layout places next to
 * the latest user message.
 */
export function providerInstructionText(body: Record<string, unknown>): string {
  const textOf = (content: unknown): string => typeof content === "string"
    ? content
    : Array.isArray(content) ? content.map((part) => typeof part === "string" ? part : String((part as { text?: unknown })?.text ?? "")).join("") : "";
  const messages = (Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : []) as Array<{ role?: string; content?: unknown }>;
  return [
    textOf(body.system),
    textOf(body.instructions),
    ...messages.filter((message) => message.role === "system").map((message) => textOf(message.content)),
    ...messages.filter((message) => message.role === "user" && [TURN_CONTEXT_HEADER, TURN_DIRECTIVE_HEADER, TURN_MEMORY_HEADER].some((header) => textOf(message.content).startsWith(header))).map((message) => textOf(message.content)),
  ].filter(Boolean).join("\n");
}

/** The latest user-role message that a person wrote, skipping server-authored turn blocks. */
export function latestRealUserMessage<T extends { role?: string; content?: unknown }>(messages: T[]): T | undefined {
  const text = (content: unknown): string => typeof content === "string"
    ? content
    : Array.isArray(content) ? content.map((part) => String((part as { text?: unknown })?.text ?? "")).join("") : "";
  return messages.filter((message) => message.role === "user")
    .filter((message) => ![TURN_CONTEXT_HEADER, TURN_DIRECTIVE_HEADER, TURN_MEMORY_HEADER].some((header) => text(message.content).startsWith(header)))
    .at(-1);
}
