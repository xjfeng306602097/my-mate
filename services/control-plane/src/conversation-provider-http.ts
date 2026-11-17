import type { ProviderConnectionRecord } from "./types.js";
import { lifecycleEvent } from "./lifecycle-tracing.js";



export function providerUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  if (base.endsWith("/v1") && path.startsWith("/v1/")) {
    return `${base}${path.slice(3)}`;
  }
  return `${base}${path}`;
}

export function requiresOpenCodeSessionHeader(connection: ProviderConnectionRecord): boolean {
  if (connection.provider.trim().toLowerCase() === "opencode-go") return true;
  try {
    const url = new URL(connection.base_url || "");
    return url.hostname.toLowerCase() === "opencode.ai" && /(?:^|\/)zen\/go(?:\/|$)/u.test(url.pathname);
  } catch {
    return false;
  }
}

export function openAiCompatibleHeaders(input: {
  connection: ProviderConnectionRecord;
  apiKey: string;
  sessionId: string;
}): Record<string, string> {
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${input.apiKey}`,
  };
  if (requiresOpenCodeSessionHeader(input.connection) && input.sessionId.trim()) {
    return { ...headers, "x-opencode-session": input.sessionId };
  }
  return headers;
}

export function providerHttpFailure(input: {
  connection: ProviderConnectionRecord;
  model: string;
  response: Response;
  detail?: string;
  operation?: string;
  imageInput?: boolean;
}): Error {
  const detail = String(input.detail || "").replace(/data:image\/[^;,\s]+;base64,[A-Za-z0-9+/=]+/gu, "[screenshot omitted]")
    .replace(/[A-Za-z0-9+/]{128,}={0,2}/gu, "[binary omitted]").replace(/\s+/gu, " ").trim().slice(0, 500);
  if (input.imageInput && [400, 415, 422].includes(input.response.status) && /image|vision|multimodal|图片|图像/iu.test(detail)) {
    return Object.assign(new Error(`所选模型 ${input.model} 的 Provider 拒绝了截图输入（HTTP ${input.response.status}）。截图已保存，请检查该模型和端点是否支持图片。${detail}`),
      { code: "conversation_provider_image_input_unsupported", provider_status: input.response.status });
  }
  const operation = input.operation || "Conversation Provider";
  const error = Object.assign(
    new Error(`${operation} returned HTTP ${input.response.status}${detail ? `: ${detail}` : ""}.`),
    {
      code: [401, 403].includes(input.response.status)
        ? "conversation_provider_access_denied"
        : input.response.status === 400 && /tool schema compilation failed|invalid_regex/iu.test(detail)
          ? "conversation_provider_tool_schema_invalid"
        : "conversation_provider_http_error",
      provider_status: input.response.status,
    },
  );
  return error;
}

export function resolveConversationTimeoutMs(value = process.env.MY_MATE_CONVERSATION_TIMEOUT_MS): number {
  const configured = Number(value);
  return Number.isFinite(configured)
    ? Math.max(30_000, Math.min(30 * 60_000, Math.trunc(configured)))
    : 30 * 60_000;
}

/**
 * A Provider may legitimately stream for a long time, but waiting for the
 * first response must be bounded separately from the overall Turn budget.
 * This prevents a dead gateway from keeping a Studio task in a loading state
 * for the full 30-minute long-task ceiling.
 *
 * The default must still comfortably exceed a slow Provider's worst-case
 * first-response latency (DeepSeek has been observed taking 44–91s+ before
 * the first streaming token); otherwise a healthy but slow request is cut off
 * before it can produce output.
 */
export function resolveProviderFirstResponseTimeoutMs(
  value = process.env.MY_MATE_PROVIDER_FIRST_RESPONSE_TIMEOUT_MS,
): number {
  const configured = Number(value);
  return Number.isFinite(configured)
    ? Math.max(5_000, Math.min(10 * 60_000, Math.trunc(configured)))
    : 180_000;
}

export function resolveProviderStreamIdleTimeoutMs(
  value = process.env.MY_MATE_PROVIDER_STREAM_IDLE_TIMEOUT_MS,
): number {
  const configured = Number(value);
  return Number.isFinite(configured)
    ? Math.max(5_000, Math.min(10 * 60_000, Math.trunc(configured)))
    : 120_000;
}

export const CONVERSATION_TIMEOUT_MS = resolveConversationTimeoutMs();

export const PROVIDER_FIRST_RESPONSE_TIMEOUT_MS = resolveProviderFirstResponseTimeoutMs();

export function conversationSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(CONVERSATION_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function fetchProviderResponse(
  fetchImpl: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
  timeoutMs = PROVIDER_FIRST_RESPONSE_TIMEOUT_MS,
  streamIdleTimeoutMs = resolveProviderStreamIdleTimeoutMs(),
): Promise<Response> {
  const requestStarted = performance.now();
  const timeoutController = new AbortController();
  let timedOut = false;
  let timeoutError: Error | null = null;
  let rejectTimeout: ((reason: Error) => void) | null = null;
  let rejectAbort: ((reason: unknown) => void) | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const timeout = setTimeout(() => {
    timedOut = true;
    timeoutError = new Error("Provider first response timed out.");
    rejectTimeout?.(timeoutError);
    timeoutController.abort(timeoutError);
    void reader?.cancel(timeoutError).catch(() => undefined);
  }, timeoutMs);
  const parentSignal = init?.signal;
  const onParentAbort = () => {
    rejectAbort?.(parentSignal?.reason || new DOMException("The Provider request was aborted.", "AbortError"));
    void reader?.cancel(parentSignal?.reason).catch(() => undefined);
  };
  if (parentSignal?.aborted) onParentAbort();
  else parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  const signal = parentSignal && typeof AbortSignal.any === "function"
    ? AbortSignal.any([parentSignal, timeoutController.signal])
    : timeoutController.signal;
  try {
    const response = await Promise.race([
      fetchImpl(input, { ...init, signal }),
      timeoutPromise,
      abortPromise,
    ]);
    lifecycleEvent("my_mate.provider.headers", { "my_mate.http_status": response.status, "my_mate.duration_ms": performance.now() - requestStarted });
    if (!response.body) return response;

    // fetch() resolves as soon as response headers arrive. Keep the first-
    // response deadline active until the Provider sends an actual body chunk,
    // otherwise an empty SSE stream can leave Studio waiting for 30 minutes.
    reader = response.body.getReader();
    const firstChunk = await Promise.race([reader.read(), timeoutPromise, abortPromise]);
    lifecycleEvent("my_mate.provider.first_byte", { "my_mate.duration_ms": performance.now() - requestStarted });
    if (firstChunk.done) {
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
    const replayedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(firstChunk.value);
      },
      async pull(controller) {
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        let onReadAbort: (() => void) | undefined;
        try {
          const next = await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
            onReadAbort = () => {
              const reason = parentSignal?.reason || new DOMException("The Provider request was aborted.", "AbortError");
              reject(reason);
              void reader!.cancel(reason).catch(() => undefined);
            };
            if (parentSignal?.aborted) { onReadAbort(); return; }
            parentSignal?.addEventListener("abort", onReadAbort, { once: true });
            idleTimer = setTimeout(() => {
              const target = input instanceof URL ? input.hostname : new URL(typeof input === "string" ? input : input.url).hostname;
              const error = Object.assign(new Error(`Provider stream timed out after ${Math.ceil(streamIdleTimeoutMs / 1_000)} seconds without receiving data (${target}). Progress is preserved for recovery.`), {
                code: "conversation_provider_stream_error",
                provider_error_code: "stream_idle_timeout",
                timeout_ms: streamIdleTimeoutMs,
                target_host: target,
              });
              reject(error);
              timeoutController.abort(error);
              void reader!.cancel(error).catch(() => undefined);
            }, streamIdleTimeoutMs);
            reader!.read().then(resolve, reject);
          });
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch (error) {
          controller.error(error);
        } finally {
          clearTimeout(idleTimer);
          if (onReadAbort) parentSignal?.removeEventListener("abort", onReadAbort);
        }
      },
      cancel(reason) {
        return reader!.cancel(reason);
      },
    });
    return new Response(replayedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (error) {
    if (timedOut) {
      const target = input instanceof URL
        ? input.hostname
        : typeof input === "string"
          ? new URL(input).hostname
          : new URL(input.url).hostname;
      throw Object.assign(
        new Error(`Provider did not return a response within ${Math.ceil(timeoutMs / 1_000)} seconds (${target}).`),
        {
          code: "conversation_provider_timeout",
          timeout_ms: timeoutMs,
          target_host: target,
          cause: timeoutError || error,
        },
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * DeepSeek's thinking mode accepts tool definitions but rejects a forced
 * `tool_choice` with a 400. Keep this narrowly scoped to the provider's
 * documented error so other 400s still fail normally.
 */
export async function rejectsThinkingToolChoice(response: Response): Promise<boolean> {
  if (response.status !== 400) return false;
  try {
    const detail = (await response.clone().text()).toLowerCase();
    return /thinking\s+mode\s+does\s+not\s+support\s+(?:this\s+)?tool[_ -]?choice/u.test(detail);
  } catch {
    return false;
  }
}

export async function rejectsThinkingReasoningContinuation(response: Response): Promise<boolean> {
  if (response.status !== 400) return false;
  try {
    const detail = (await response.clone().text()).toLowerCase();
    return /reasoning[_ ]content.*(?:must be passed back|passed back to the api)|thinking mode.*reasoning[_ ]content/u.test(detail);
  } catch {
    return false;
  }
}
