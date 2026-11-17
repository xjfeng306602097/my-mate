import type { ContextWorkingSetMessage } from "./context-engine.js";
import { isRealUser } from "./context-turn-log.js";

/** Evict historical context before history; current instructions and the latest user remain intact. */
export function boundContextHistory(
  history: ContextWorkingSetMessage[],
  budget: number,
  estimate: (value: string) => number,
  currentBlocks: Set<string>,
): ContextWorkingSetMessage[] {
  const result = [...history];
  const latestUser = [...result].reverse().find(isRealUser);
  const cost = (message: ContextWorkingSetMessage) => estimate(message.content) + 8;
  let tokens = result.reduce((sum, message) => sum + cost(message), 0);
  while (tokens > budget) {
    let index = result.findIndex((message) => "turnContext" in message && message.turnContext && !currentBlocks.has(message.content));
    if (index < 0) index = result.findIndex((message) => message !== latestUser && !("turnContext" in message && message.turnContext));
    if (index < 0) throw Object.assign(new Error("Current instructions and user message exceed the input token budget."), { code: "context_input_budget_exceeded" });
    tokens -= cost(result[index]!);
    result.splice(index, 1);
  }
  return result;
}
