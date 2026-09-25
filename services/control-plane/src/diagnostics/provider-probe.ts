import type { DoctorRuntime } from "./types.js";
import {
  getProviderDescriptor,
  type ProviderProtocol,
} from "@my-mate/shared-types/provider-descriptor";
import { providerFetch } from "../provider-fetch.js";

interface ProviderConfiguration {
  harnessEnv: string | null;
  harnessConfigured: boolean;
  credentialConfigured: boolean;
  credentialSource: string | null;
}

export interface ProviderProbeCapabilities {
  generation: boolean;
  tool_definitions: boolean;
  tool_continuation: boolean;
}

export interface ProviderProbeTimings {
  model_catalog_ms: number | null;
  tool_call_ms: number | null;
  tool_continuation_ms: number | null;
}

export interface ProviderProbeResult {
  capabilities: ProviderProbeCapabilities;
  timings: ProviderProbeTimings;
}

class ProviderProbeError extends Error {
  readonly code = "provider_capability_probe_failed";

  constructor(
    message: string,
    readonly capabilities: ProviderProbeCapabilities,
    readonly timings: ProviderProbeTimings,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "ProviderProbeError";
  }
}

export function providerProbeCapabilitiesFromError(error: unknown): ProviderProbeCapabilities | null {
  if (!(error instanceof ProviderProbeError)) return null;
  return { ...error.capabilities };
}

export function providerProbeTimingsFromError(error: unknown): ProviderProbeTimings | null {
  if (!(error instanceof ProviderProbeError)) return null;
  return { ...error.timings };
}

async function measureProbeStage<T>(
  timings: ProviderProbeTimings,
  stage: keyof ProviderProbeTimings,
  operation: () => Promise<T>,
): Promise<T> {
  const started = performance.now();
  try {
    return await operation();
  } finally {
    timings[stage] = Math.max(0, Math.round(performance.now() - started));
  }
}

async function settleCatalogAndToolCall<T>(
  catalogPromise: Promise<void>,
  toolCallPromise: Promise<T>,
): Promise<T> {
  const [catalogResult, toolCallResult] = await Promise.allSettled([catalogPromise, toolCallPromise]);
  if (catalogResult.status === "rejected") throw catalogResult.reason;
  if (toolCallResult.status === "rejected") throw toolCallResult.reason;
  return toolCallResult.value;
}

function providerUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  if (base.endsWith("/v1") && path.startsWith("/v1/")) {
    return `${base}${path.slice(3)}`;
  }
  return `${base}${path}`;
}

function requiresOpenCodeSessionHeader(baseUrl: string, provider?: string): boolean {
  if (provider?.trim().toLowerCase() === "opencode-go") return true;
  try {
    const url = new URL(baseUrl);
    return url.hostname.toLowerCase() === "opencode.ai" && /(?:^|\/)zen\/go(?:\/|$)/u.test(url.pathname);
  } catch {
    return false;
  }
}

function openAiProbeHeaders(baseUrl: string, apiKey: string, sessionId: string, provider?: string): Record<string, string> {
  const headers = { "content-type": "application/json", authorization: `Bearer ${apiKey}` };
  return requiresOpenCodeSessionHeader(baseUrl, provider) && sessionId.trim()
    ? { ...headers, "x-opencode-session": sessionId }
    : headers;
}

function descriptorCredential(runtime: DoctorRuntime, env: NodeJS.ProcessEnv): string | null {
  const descriptor = getProviderDescriptor(runtime);
  if (!descriptor) return null;
  return descriptor.credential_envs
    .map((name) => env[name]?.trim() || "")
    .find(Boolean) || null;
}

function descriptorBaseUrl(runtime: DoctorRuntime, env: NodeJS.ProcessEnv): string | null {
  const descriptor = getProviderDescriptor(runtime);
  if (!descriptor) return null;
  return (descriptor.base_url_env ? env[descriptor.base_url_env]?.trim() : "") || descriptor.default_base_url;
}

function descriptorModel(runtime: DoctorRuntime, env: NodeJS.ProcessEnv, requiredModel?: string): string | null {
  const descriptor = getProviderDescriptor(runtime);
  return requiredModel?.trim() || (descriptor?.model_env ? env[descriptor.model_env]?.trim() : "") || descriptor?.default_model || null;
}

export function inspectProviderConfiguration(
  runtime: DoctorRuntime,
  env: NodeJS.ProcessEnv,
): ProviderConfiguration {
  if (runtime === "local" || runtime === "docker-worker") {
    return {
      harnessEnv: null,
      harnessConfigured: false,
      credentialConfigured: false,
      credentialSource: null,
    };
  }
  const descriptor = getProviderDescriptor(runtime);
  if (!descriptor) {
    return {
      harnessEnv: null,
      harnessConfigured: false,
      credentialConfigured: false,
      credentialSource: null,
    };
  }
  const credentialSource = [...descriptor.credential_envs, descriptor.credential_reference_env]
    .find((name): name is string => typeof name === "string" && !!env[name]?.trim());
  const harnessEnv = descriptor.harness_configuration === "base_url"
    ? descriptor.base_url_env
    : descriptor.harness_configuration === "command"
      ? descriptor.harness_command_env
      : null;
  return {
    harnessEnv,
    harnessConfigured: descriptor.harness_configuration === "none"
      ? true
      : !!(harnessEnv && env[harnessEnv]?.trim()),
    credentialConfigured: !!credentialSource,
    credentialSource: credentialSource || null,
  };
}

async function fetchOk(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const response = await fetchImpl(url, init);
  if (!response.ok) {
    const body = (await response.text()).slice(0, 300);
    throw new Error(`Provider returned HTTP ${response.status}${body ? `: ${body}` : ""}.`);
  }
  return response;
}

async function fetchJsonOk(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Record<string, unknown>> {
  const response = await fetchOk(fetchImpl, url, init);
  const body = await response.json();
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Provider returned an invalid JSON response during the capability probe.");
  }
  return body as Record<string, unknown>;
}

interface ProbeToolCall {
  id: string;
  name: string;
  argumentsJson: string;
  argumentsValue: Record<string, unknown>;
}

const PROBE_TOOL_NAME = "my_mate_connection_probe";
const PROBE_PROMPT = `Call ${PROBE_TOOL_NAME} exactly once. After its result is returned, reply OK.`;

function parseArguments(value: unknown): { json: string; value: Record<string, unknown> } {
  const json = typeof value === "string" ? value : "{}";
  try {
    const parsed = JSON.parse(json);
    return {
      json,
      value: parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {},
    };
  } catch {
    return { json: "{}", value: {} };
  }
}

function openAiToolCall(body: Record<string, unknown>): ProbeToolCall | null {
  const choices = Array.isArray(body.choices) ? body.choices : [];
  const choice = choices[0] && typeof choices[0] === "object" && !Array.isArray(choices[0])
    ? choices[0] as Record<string, unknown>
    : null;
  const message = choice?.message && typeof choice.message === "object" && !Array.isArray(choice.message)
    ? choice.message as Record<string, unknown>
    : null;
  const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  for (const candidate of toolCalls) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const call = candidate as Record<string, unknown>;
    const fn = call.function && typeof call.function === "object" && !Array.isArray(call.function)
      ? call.function as Record<string, unknown>
      : null;
    const id = typeof call.id === "string" ? call.id.trim() : "";
    const name = typeof fn?.name === "string" ? fn.name.trim() : "";
    if (!id || name !== PROBE_TOOL_NAME) continue;
    const args = parseArguments(fn?.arguments);
    return { id, name, argumentsJson: args.json, argumentsValue: args.value };
  }
  return null;
}

function openAiText(body: Record<string, unknown>): string {
  const choices = Array.isArray(body.choices) ? body.choices : [];
  const choice = choices[0] && typeof choices[0] === "object" && !Array.isArray(choices[0])
    ? choices[0] as Record<string, unknown>
    : null;
  const message = choice?.message && typeof choice.message === "object" && !Array.isArray(choice.message)
    ? choice.message as Record<string, unknown>
    : null;
  if (typeof message?.content === "string") return message.content.trim();
  if (!Array.isArray(message?.content)) return "";
  return message.content.map((item) =>
    item && typeof item === "object" && !Array.isArray(item) && typeof (item as Record<string, unknown>).text === "string"
      ? String((item as Record<string, unknown>).text)
      : ""
  ).join("").trim();
}

function responsesToolCall(body: Record<string, unknown>): ProbeToolCall | null {
  const output = Array.isArray(body.output) ? body.output : [];
  for (const candidate of output) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const call = candidate as Record<string, unknown>;
    if (call.type !== "function_call") continue;
    const id = typeof call.call_id === "string"
      ? call.call_id.trim()
      : typeof call.id === "string" ? call.id.trim() : "";
    const name = typeof call.name === "string" ? call.name.trim() : "";
    if (!id || name !== PROBE_TOOL_NAME) continue;
    const args = parseArguments(call.arguments);
    return { id, name, argumentsJson: args.json, argumentsValue: args.value };
  }
  return null;
}

function responsesText(body: Record<string, unknown>): string {
  if (typeof body.output_text === "string" && body.output_text.trim()) return body.output_text.trim();
  const output = Array.isArray(body.output) ? body.output : [];
  return output.flatMap((candidate) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return [];
    const content = Array.isArray((candidate as Record<string, unknown>).content)
      ? (candidate as Record<string, unknown>).content as unknown[]
      : [];
    return content.map((item) =>
      item && typeof item === "object" && !Array.isArray(item) && typeof (item as Record<string, unknown>).text === "string"
        ? String((item as Record<string, unknown>).text)
        : ""
    );
  }).join("").trim();
}

function anthropicToolCall(body: Record<string, unknown>): ProbeToolCall | null {
  const content = Array.isArray(body.content) ? body.content : [];
  for (const candidate of content) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const call = candidate as Record<string, unknown>;
    const id = typeof call.id === "string" ? call.id.trim() : "";
    const name = typeof call.name === "string" ? call.name.trim() : "";
    if (call.type !== "tool_use" || !id || name !== PROBE_TOOL_NAME) continue;
    const value = call.input && typeof call.input === "object" && !Array.isArray(call.input)
      ? call.input as Record<string, unknown>
      : {};
    return { id, name, argumentsJson: JSON.stringify(value), argumentsValue: value };
  }
  return null;
}

function anthropicText(body: Record<string, unknown>): string {
  const content = Array.isArray(body.content) ? body.content : [];
  return content.map((item) =>
    item && typeof item === "object" && !Array.isArray(item) &&
      (item as Record<string, unknown>).type === "text" && typeof (item as Record<string, unknown>).text === "string"
      ? String((item as Record<string, unknown>).text)
      : ""
  ).join("").trim();
}

function requireToolCall(call: ProbeToolCall | null): ProbeToolCall {
  if (call) return call;
  throw new Error(`Provider did not honor the required ${PROBE_TOOL_NAME} tool call.`);
}

function requireContinuationText(text: string): void {
  if (text) return;
  throw new Error("Provider accepted a tool result but did not return a final continuation response.");
}

function isDeepSeekThinkingModel(model: string, provider?: string): boolean {
  const identity = `${provider || ""} ${model}`.toLowerCase();
  return /\bdeepseek\b/u.test(identity) && /(?:flash|reasoner)/u.test(identity);
}

function canRetryWithoutForcedToolChoice(error: unknown): boolean {
  return error instanceof Error && /thinking\s+mode\s+does\s+not\s+support\s+(?:this\s+)?tool[_ -]?choice/iu.test(error.message);
}

async function fetchToolCallWithCompatibilityRetry(input: {
  fetchImpl: typeof fetch;
  url: string;
  headers: Record<string, string>;
  forcedBody: Record<string, unknown>;
  compatibleBody: Record<string, unknown>;
  preferCompatible?: boolean;
}): Promise<Record<string, unknown>> {
  const request = (body: Record<string, unknown>) => fetchJsonOk(input.fetchImpl, input.url, {
    method: "POST",
    headers: input.headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25_000),
  });
  if (input.preferCompatible) return request(input.compatibleBody);
  try {
    return await request(input.forcedBody);
  } catch (error) {
    if (!canRetryWithoutForcedToolChoice(error)) throw error;
    return request(input.compatibleBody);
  }
}

export async function runLiveProviderProbe(input: {
  runtime: DoctorRuntime;
  protocol?: ProviderProtocol;
  provider?: string;
  env: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  requiredModel?: string;
}): Promise<ProviderProbeResult> {
  const fetchImpl = input.fetchImpl || providerFetch;
  const capabilities: ProviderProbeCapabilities = {
    generation: false,
    tool_definitions: false,
    tool_continuation: false,
  };
  const timings: ProviderProbeTimings = {
    model_catalog_ms: null,
    tool_call_ms: null,
    tool_continuation_ms: null,
  };
  try {
    if (input.runtime === "codex") {
      const key = descriptorCredential(input.runtime, input.env);
      if (!key) throw new Error("No OpenAI API credential is available for a live probe.");
      const base = descriptorBaseUrl(input.runtime, input.env);
      const selectedModel = descriptorModel(input.runtime, input.env, input.requiredModel);
      if (!base) throw new Error("No OpenAI base URL is available for a live probe.");
      if (!selectedModel) throw new Error("A Codex model is required for a live generation probe.");
      const useResponses = input.protocol === "openai-responses";
      const url = providerUrl(base, useResponses ? "/v1/responses" : "/v1/chat/completions");
      const probeSessionId = `provider-probe-${input.runtime}-${selectedModel}`;
      const headers = openAiProbeHeaders(base, key, probeSessionId, input.provider);
      const tool = {
        type: "function",
        name: PROBE_TOOL_NAME,
        description: "Validates the complete My Mate tool-result continuation loop.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      };
      const catalogPromise = measureProbeStage(timings, "model_catalog_ms", async () => {
        const response = await fetchOk(fetchImpl, providerUrl(base, "/v1/models"), {
          headers: openAiProbeHeaders(base, key, probeSessionId, input.provider),
          signal: AbortSignal.timeout(10_000),
        });
        const body = await response.json() as { data?: Array<{ id?: unknown }> };
        const availableModels = Array.isArray(body.data)
          ? body.data.map((item) => typeof item.id === "string" ? item.id : "").filter(Boolean)
          : [];
        if (!availableModels.includes(selectedModel)) {
          throw new Error(`Model ${selectedModel} is not available from this endpoint.`);
        }
      });
      const toolCallPromise = measureProbeStage(timings, "tool_call_ms", async () => {
        const compatibleBody = useResponses ? {
          model: selectedModel,
          max_output_tokens: 128,
          stream: false,
          input: PROBE_PROMPT,
          tools: [tool],
        } : {
          model: selectedModel,
          max_tokens: 128,
          stream: false,
          messages: [{ role: "user", content: PROBE_PROMPT }],
          tools: [{ type: "function", function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          } }],
        };
        const first = await fetchToolCallWithCompatibilityRetry({
          fetchImpl,
          url,
          headers,
          preferCompatible: !useResponses && isDeepSeekThinkingModel(selectedModel, input.provider),
          compatibleBody,
          forcedBody: useResponses ? {
            model: selectedModel,
            max_output_tokens: 128,
            stream: false,
            input: PROBE_PROMPT,
            tools: [tool],
            tool_choice: { type: "function", name: PROBE_TOOL_NAME },
          } : {
            model: selectedModel,
            max_tokens: 128,
            stream: false,
            messages: [{ role: "user", content: PROBE_PROMPT }],
            tools: [{ type: "function", function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            } }],
            tool_choice: { type: "function", function: { name: PROBE_TOOL_NAME } },
          },
        });
        capabilities.generation = true;
        const parsedCall = useResponses ? responsesToolCall(first) : openAiToolCall(first);
        if (!parsedCall) {
          // DeepSeek thinking models accept tool schemas but may ignore the
          // requested invocation. Preserve the basic generation result while
          // reporting that the continuation capability is unavailable.
          const text = useResponses ? responsesText(first) : openAiText(first);
          if (isDeepSeekThinkingModel(selectedModel, input.provider) && text) {
            capabilities.tool_definitions = true;
            return null;
          }
        }
        const call = requireToolCall(parsedCall);
        capabilities.tool_definitions = true;
        return call;
      });
      const call = await settleCatalogAndToolCall(catalogPromise, toolCallPromise);
      if (!call) return { capabilities, timings };
      const second = await measureProbeStage(timings, "tool_continuation_ms", () => fetchJsonOk(fetchImpl, url, {
        method: "POST",
        headers,
        body: JSON.stringify(useResponses ? {
          model: selectedModel,
          max_output_tokens: 512,
          stream: false,
          input: [
            { type: "message", role: "user", content: PROBE_PROMPT },
            { type: "function_call", call_id: call.id, name: call.name, arguments: call.argumentsJson },
            { type: "function_call_output", call_id: call.id, output: JSON.stringify({ ok: true }) },
          ],
          tools: [tool],
        } : {
          model: selectedModel,
          max_tokens: 512,
          stream: false,
          messages: [
            { role: "user", content: PROBE_PROMPT },
            { role: "assistant", content: null, tool_calls: [{
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: call.argumentsJson },
            }] },
            { role: "tool", tool_call_id: call.id, content: JSON.stringify({ ok: true }) },
          ],
          tools: [{ type: "function", function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          } }],
        }),
        signal: AbortSignal.timeout(25_000),
      }));
      requireContinuationText(useResponses ? responsesText(second) : openAiText(second));
      capabilities.tool_continuation = true;
      return { capabilities, timings };
    }
    if (input.runtime === "kimi") {
      const key = descriptorCredential(input.runtime, input.env);
      if (!key) throw new Error("No Kimi API credential is available for a live probe.");
      const base = descriptorBaseUrl(input.runtime, input.env);
      if (!base) throw new Error("No Kimi base URL is available for a live probe.");
      const selectedModel = descriptorModel(input.runtime, input.env, input.requiredModel);
      if (!selectedModel) throw new Error("A Kimi model is required for a live generation probe.");
      const url = providerUrl(base, "/v1/chat/completions");
      const probeSessionId = `provider-probe-${input.runtime}-${selectedModel}`;
      const headers = openAiProbeHeaders(base, key, probeSessionId, input.provider);
      const toolDefinition = {
        type: "function",
        function: {
          name: PROBE_TOOL_NAME,
          description: "Validates the complete My Mate tool-result continuation loop.",
          parameters: { type: "object", properties: {} },
        },
      };
      const catalogPromise = measureProbeStage(timings, "model_catalog_ms", async () => {
        const response = await fetchOk(fetchImpl, providerUrl(base, "/v1/models"), {
          headers: openAiProbeHeaders(base, key, probeSessionId, input.provider),
          signal: AbortSignal.timeout(10_000),
        });
        const body = await response.json() as { data?: Array<{ id?: unknown }> };
        const availableModels = Array.isArray(body.data)
          ? body.data.map((item) => typeof item.id === "string" ? item.id : "").filter(Boolean)
          : [];
        if (!availableModels.includes(selectedModel)) {
          throw new Error(`Kimi model ${selectedModel} is not available from this endpoint.`);
        }
      });
      const toolCallPromise = measureProbeStage(timings, "tool_call_ms", async () => {
        const first = await fetchJsonOk(fetchImpl, url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: selectedModel,
            max_tokens: 32,
            stream: false,
            messages: [{ role: "user", content: PROBE_PROMPT }],
            tools: [toolDefinition],
            tool_choice: { type: "function", function: { name: PROBE_TOOL_NAME } },
          }),
          signal: AbortSignal.timeout(25_000),
        });
        capabilities.generation = true;
        const call = requireToolCall(openAiToolCall(first));
        capabilities.tool_definitions = true;
        return call;
      });
      const call = await settleCatalogAndToolCall(catalogPromise, toolCallPromise);
      const second = await measureProbeStage(timings, "tool_continuation_ms", () => fetchJsonOk(fetchImpl, url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: selectedModel,
          max_tokens: 16,
          stream: false,
          messages: [
            { role: "user", content: PROBE_PROMPT },
            { role: "assistant", content: null, tool_calls: [{
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: call.argumentsJson },
            }] },
            { role: "tool", tool_call_id: call.id, content: JSON.stringify({ ok: true }) },
          ],
          tools: [toolDefinition],
        }),
        signal: AbortSignal.timeout(25_000),
      }));
      requireContinuationText(openAiText(second));
      capabilities.tool_continuation = true;
      return { capabilities, timings };
    }
    if (input.runtime === "claude-sdk" || input.runtime === "glm") {
      const isGlm = input.runtime === "glm";
      const key = descriptorCredential(input.runtime, input.env);
      if (!key) throw new Error(isGlm
        ? "No GLM API credential is available for a live probe."
        : "No Anthropic API credential is available for a live probe.");
      const configuredBase = descriptorBaseUrl(input.runtime, input.env);
      if (!configuredBase) throw new Error(isGlm
        ? "MY_MATE_GLM_ANTHROPIC_BASE_URL is required for a live GLM probe."
        : "No Anthropic base URL is available for a live probe.");
      const selectedModel = descriptorModel(input.runtime, input.env, input.requiredModel);
      if (!selectedModel) throw new Error("A model is required for a live generation probe.");
      const url = `${configuredBase.replace(/\/$/, "")}/v1/messages`;
      const toolDefinition = {
        name: PROBE_TOOL_NAME,
        description: "Validates the complete My Mate tool-result continuation loop.",
        input_schema: { type: "object", properties: {}, additionalProperties: false },
      };
      const headers = {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      };
      const compatibleBody = {
        model: selectedModel,
        max_tokens: 32,
        messages: [{ role: "user", content: PROBE_PROMPT }],
        tools: [toolDefinition],
      };
      const forcedBody = { ...compatibleBody, tool_choice: { type: "tool", name: PROBE_TOOL_NAME } };
      const first = await measureProbeStage(timings, "tool_call_ms", () => fetchToolCallWithCompatibilityRetry({
        fetchImpl,
        url,
        headers,
        compatibleBody,
        forcedBody,
        preferCompatible: isDeepSeekThinkingModel(selectedModel, input.provider),
      }));
      capabilities.generation = true;
      const parsedCall = anthropicToolCall(first);
      if (!parsedCall) {
        // DeepSeek thinking models can return prose after accepting the tool
        // schema. That proves generation and definitions, but not execution.
        if (isDeepSeekThinkingModel(selectedModel, input.provider) && anthropicText(first)) {
          capabilities.tool_definitions = true;
          return { capabilities, timings };
        }
      }
      const call = requireToolCall(parsedCall);
      capabilities.tool_definitions = true;
      const second = await measureProbeStage(timings, "tool_continuation_ms", () => fetchJsonOk(fetchImpl, url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: selectedModel,
          max_tokens: 16,
          messages: [
            { role: "user", content: PROBE_PROMPT },
            { role: "assistant", content: [{
              type: "tool_use",
              id: call.id,
              name: call.name,
              input: call.argumentsValue,
            }] },
            { role: "user", content: [{
              type: "tool_result",
              tool_use_id: call.id,
              content: JSON.stringify({ ok: true }),
            }] },
          ],
          tools: [toolDefinition],
        }),
        signal: AbortSignal.timeout(25_000),
      }));
      requireContinuationText(anthropicText(second));
      capabilities.tool_continuation = true;
      return { capabilities, timings };
    }
    throw new Error(`Runtime ${input.runtime} does not have a model provider probe.`);
  } catch (error) {
    if (error instanceof ProviderProbeError) throw error;
    throw new ProviderProbeError(
      error instanceof Error ? error.message : "Live provider capability probe failed.",
      { ...capabilities },
      { ...timings },
      error,
    );
  }
}
