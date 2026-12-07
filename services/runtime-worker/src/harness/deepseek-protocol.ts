import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { UsageSummary } from "../types.js";
import { unavailableUsage } from "../evidence-normalizer.js";

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw protocolError();
  return value as Record<string, unknown>;
}

function protocolError(message = "DeepSeek Harness returned an invalid SDK response.") {
  return Object.assign(new Error(message), { code: "deepseek_harness_protocol_failed" });
}

function nativeUsage(value: unknown): UsageSummary | undefined {
  if (value === undefined) return undefined;
  const data = record(value);
  const count = (key: string) => typeof data[key] === "number" && Number.isSafeInteger(data[key]) && data[key] >= 0 ? data[key] : null;
  const input = count("inputTokens");
  const output = count("outputTokens");
  const total = count("totalTokens");
  if (!input && !output && !total) return undefined;
  return {
    ...unavailableUsage(),
    availability: input !== null && output !== null ? "available" : "partial",
    input_tokens: input,
    output_tokens: output,
    total_tokens: total,
    cache_read_tokens: count("cacheReadTokens"),
    cache_write_tokens: count("cacheWriteTokens"),
    reasoning_tokens: count("reasoningTokens"),
    turn_count: 1,
  };
}

/** One private SDK session and one submitted message; no restore or command RPCs. */
export async function runDeepSeekSdkTurn(
  child: ChildProcessWithoutNullStreams,
  input: { cwd: string; model: string; maxTokens: number; prompt: string; signal: AbortSignal },
): Promise<{ text: string; nativeEventId: string; finishReason: "completed" | "max-tokens"; reasoningPresent: boolean; usage?: UsageSummary }> {
  const sessionId = randomUUID();
  let stdout = "";
  let nextId = 0;
  let request: { id: number; resolve: (result: unknown) => void; reject: (error: Error) => void } | undefined;
  let failure: Error | undefined;
  let turn: number | undefined;
  let sequence = -1;
  let receivedId: unknown;
  let finishReason: "completed" | "max-tokens" | undefined;
  let text = "";
  let messageSeq: unknown;
  let reasoningPresent = false;
  let idle = false;
  let requestHeaderSeen = false;
  let usage: UsageSummary | undefined;
  let shutdownAcknowledged = false;
  const fail = (error: Error) => {
    failure ??= error;
    request?.reject(failure);
  };
  const processFailure = protocolError("DeepSeek Harness SDK process or transport ended unexpectedly.");
  let complete: (success: boolean) => void;
  const closed = new Promise<boolean>(resolve => { complete = resolve; });
  const abort = () => {
    fail(Object.assign(new Error("DeepSeek Harness execution was interrupted."), { code: "deepseek_harness_interrupted" }));
    complete(false);
  };
  child.on("error", () => fail(processFailure));
  child.stderr.resume(); // Diagnostics may contain provider prompts, headers or inferred credentials.
  child.stdin.on("error", () => fail(processFailure));
  child.stdout.on("error", () => fail(processFailure));
  child.once("close", (code, signal) => {
    if (!shutdownAcknowledged || code !== 0 || signal !== null || stdout.trim()) fail(processFailure);
    complete(!failure);
  });

  function handle(frame: Record<string, unknown>) {
    if (frame.jsonrpc !== "2.0") throw protocolError();
    if (typeof frame.method !== "string") {
      if (!request || request.id !== frame.id || Object.hasOwn(frame, "error") || !Object.hasOwn(frame, "result")) {
        throw protocolError("DeepSeek Harness rejected an SDK request or returned an unexpected response.");
      }
      if (frame.id === 4) shutdownAcknowledged = true;
      const pending = request;
      request = undefined;
      pending.resolve(frame.result);
      return;
    }
    if (Object.hasOwn(frame, "id") || !["session.event", "session.status"].includes(frame.method)) {
      throw protocolError("DeepSeek Harness attempted unexpected SDK activity.");
    }
    const params = record(frame.params);
    if (params.sessionId !== sessionId || nextId < 2) throw protocolError();
    if (frame.method === "session.status") {
      if (typeof params.status !== "string") throw protocolError();
      idle = params.status === "idle";
      return;
    }
    const event = record(params.event);
    const data = record(event.data);
    if (typeof event.type !== "string" || typeof event.seq !== "number" || !Number.isSafeInteger(event.seq) || event.seq <= sequence) {
      throw protocolError();
    }
    sequence = event.seq;
    if (/^(?:tool|command|schedule|scheduler|subagent|goal|job|jobs)\//u.test(event.type)) {
      throw protocolError("DeepSeek Harness attempted activity outside the text-only SDK profile.");
    }
    if (event.type === "step/start" && data.step !== 1) {
      throw protocolError("DeepSeek Harness attempted multiple model steps in a text-only turn.");
    }
    if (event.type === "request/header") {
      const header = record(data.header);
      if (requestHeaderSeen) throw protocolError("DeepSeek Harness attempted multiple model requests in a text-only turn.");
      requestHeaderSeen = true;
      if (header.tools !== undefined && (!Array.isArray(header.tools) || header.tools.length)) {
        throw protocolError("DeepSeek Harness advertised tools outside the text-only SDK profile.");
      }
    }
    if (event.type === "turn/start") {
      if (turn !== undefined || typeof data.turn !== "number" || !Number.isSafeInteger(data.turn)) throw protocolError();
      turn = data.turn;
    } else if (event.type === "user/message") {
      const source = record(data.source);
      if (source.kind === "runtime-context") return;
      if (source.kind !== "user") throw protocolError();
      if (receivedId !== undefined || typeof data.id !== "string" || finishReason !== undefined) throw protocolError();
      receivedId = data.id;
    } else if (event.type === "turn/end") {
      if (turn === undefined || turn !== data.turn || finishReason !== undefined) throw protocolError();
      const reason = record(data.reason).kind;
      if (reason !== "completed" && reason !== "max-tokens") throw protocolError("DeepSeek Harness did not complete the submitted SDK turn.");
      finishReason = reason;
    } else if (event.type === "assistant/message") {
      const message = record(data.message);
      if (turn === undefined || turn !== data.turn || !requestHeaderSeen || !receivedId || finishReason !== undefined || messageSeq !== undefined ||
          data.interrupted || message.role !== "assistant" || !Array.isArray(message.content)) throw protocolError();
      text = message.content.map(value => {
        const block = record(value);
        if (block.type === "reasoning") {
          reasoningPresent = true;
          return "";
        }
        if (block.type === "text" && typeof block.text === "string") return block.text;
        throw protocolError("DeepSeek Harness returned non-text output in a text-only turn.");
      }).join("");
      messageSeq = event.seq;
      usage = nativeUsage(data.usage);
    }
  }

  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    if (failure) return;
    try {
      stdout += chunk;
      let newline: number;
      while ((newline = stdout.indexOf("\n")) >= 0) {
        if (newline > 4_000_000) throw protocolError();
        const line = stdout.slice(0, newline);
        stdout = stdout.slice(newline + 1);
        handle(record(JSON.parse(line)));
      }
      if (stdout.length > 4_000_000) throw protocolError();
    } catch (cause) {
      // Do not include wire frames in failure messages.
      fail((cause as { code?: string })?.code === "deepseek_harness_protocol_failed" ? cause as Error : protocolError());
    }
  });

  function call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      request = { id: ++nextId, resolve, reject };
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: nextId, method, params })}\n`);
    });
  }

  input.signal.addEventListener("abort", abort, { once: true });
  if (input.signal.aborted) abort();
  try {
    const initialized = record(await call("initialize", {
      cwd: input.cwd, provider: "my-mate-connection", model: input.model, maxTokens: input.maxTokens,
      approvalRequests: false, capabilities: { userQuestions: false },
    }));
    if (record(initialized.serverInfo).name !== "deepseek-harness-sdk-runtime") throw protocolError();
    const receipt = record(await call("session/prompt", {
      sessionId, contentBlocks: [{ type: "text", text: input.prompt }],
    }));
    if (typeof receipt.messageId !== "string" || !receipt.messageId) throw protocolError();
    record(await call("session/wait", { sessionId }));
    if (!idle || !finishReason || !requestHeaderSeen || receivedId !== receipt.messageId ||
        (finishReason === "completed" && !text.trim())) {
      throw protocolError("DeepSeek Harness did not return a completed SDK turn with committed text.");
    }
    record(await call("shutdown"));
    // A successful native shutdown and clean exit are part of the completion boundary.
    if (!(await closed) || failure) throw failure ?? processFailure;
    return { text, nativeEventId: `${sessionId}:${messageSeq ?? sequence}`, finishReason, reasoningPresent, usage };
  } finally {
    input.signal.removeEventListener("abort", abort);
  }
}
