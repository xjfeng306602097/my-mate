import { context, createContextKey, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Attributes, type Context, type Span, type Tracer } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, TracerProvider, type ReadableSpan, type SpanProcessor } from "@opentelemetry/sdk-trace";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { readSessionTraceAnchor, saveLifecycleSpan, saveSessionTraceAnchor, type LifecycleTraceAttribute, type LifecycleTraceScope } from "./lifecycle-trace-store.js";
import type { SessionRecord } from "./types.js";

const SCOPE = createContextKey("my-mate.lifecycle-scope");
const CORRELATIONS = new Set(["my_mate.dag_id", "my_mate.node_id", "my_mate.agent_run_id", "my_mate.turn_request_id", "my_mate.attempt", "my_mate.schedule_id", "my_mate.schedule_run_id"]);
const ALLOWED_ATTRIBUTES = new Set([
  ...["duration_ms", "first_content_ms", "first_reasoning_ms", "stream_callback_ms", "stream_chunks", "stream_characters",
    "stream_writes", "persistence_ms", "queue_duration_ms"].map(key => `my_mate.${key}`),
  ...["workspace_id", "session_id", "root_session_id", "dag_id", "node_id", "agent_run_id", "turn_request_id", "action_id", "gate_id",
    "schedule_id", "schedule_run_id", "job_id", "runtime_run_id", "runtime_node_run_id", "wait_duration_ms", "phase", "attempt", "outcome", "resumed", "retrying", "http_status", "tool_calls", "context_tokens_before", "context_tokens_after", "pruned_tool_results"].map(key => `my_mate.${key}`),
  ...["operation.name", "provider.name", "request.model", "response.model", "response.finish_reasons", "tool.name", "tool.call.id", "usage.input_tokens",
    "usage.output_tokens", "usage.cache_read.input_tokens", "usage.cache_creation.input_tokens"].map(key => `gen_ai.${key}`),
  "error.type",
]);
const propagator = new W3CTraceContextPropagator();
let provider: TracerProvider | undefined;
let tracer: Tracer | undefined;
let exporterConfigurationErrors = 0;
const toMs = (time: readonly [number, number]) => time[0] * 1000 + time[1] / 1e6;
const enabled = () => process.env.MY_MATE_TRACE_ENABLED !== "0" && process.env.OTEL_SDK_DISABLED !== "true";

// Explicit metadata only. Prompts, completions, arguments, payloads, URLs, headers and raw exceptions never enter either exporter.
function attributes(values: Attributes = {}): Record<string, LifecycleTraceAttribute> {
  const out: Record<string, LifecycleTraceAttribute> = {};
  for (const [key, value] of Object.entries(values)) {
    if (!ALLOWED_ATTRIBUTES.has(key)) continue;
    if (typeof value === "number" && Number.isFinite(value) || typeof value === "boolean") out[key] = value;
    else if (typeof value === "string" && value) out[key] = value.slice(0, 240);
    else if (key === "gen_ai.response.finish_reasons" && Array.isArray(value) && value.every((item): item is string => typeof item === "string")) out[key] = value.slice(0, 8).map(item => item.slice(0, 80));
  }
  return out;
}

const localProcessor: SpanProcessor = {
  onStart(span, parentContext) { persist(span, parentContext.getValue(SCOPE) as LifecycleTraceScope | undefined); },
  onEnd(span) { persist(span); },
  async forceFlush() {},
  async shutdown() {},
};

function persist(span: ReadableSpan, scope?: LifecycleTraceScope): void {
  const safe = attributes(span.attributes);
  scope ||= typeof safe["my_mate.workspace_id"] === "string" && typeof safe["my_mate.session_id"] === "string"
    ? { workspaceId: String(safe["my_mate.workspace_id"]), sessionId: String(safe["my_mate.session_id"]), rootSessionId: String(safe["my_mate.root_session_id"] || safe["my_mate.session_id"]) } : undefined;
  if (!scope) return;
  saveLifecycleSpan(scope, { schema_version: 1, trace_id: span.spanContext().traceId, span_id: span.spanContext().spanId,
    parent_span_id: span.parentSpanContext?.spanId || null, name: span.name, kind: span.kind,
    started_at: new Date(toMs(span.startTime)).toISOString(), finished_at: span.ended ? new Date(toMs(span.endTime)).toISOString() : null,
    duration_ms: span.ended ? Math.max(0, toMs(span.duration)) : null,
    status: !span.ended ? "unfinished" : span.status.code === SpanStatusCode.ERROR ? "error" : "ok", attributes: safe,
    events: span.events.map(event => ({ name: event.name, at: new Date(toMs(event.time)).toISOString(), attributes: attributes(event.attributes) })) });
}

function getTracer(): Tracer {
  if (tracer) return tracer;
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  const processors: SpanProcessor[] = [localProcessor];
  // No default localhost exporter: ordinary Desktop usage never needs a Collector.
  if (process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    try {
    processors.push(new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ timeoutMillis: 3000 }),
      maxQueueSize: 2048, maxExportBatchSize: 128, scheduledDelayMillis: 1000, exportTimeoutMillis: 4000 }));
    } catch { exporterConfigurationErrors += 1; }
  }
  provider = new TracerProvider({ resource: resourceFromAttributes({ "service.name": process.env.OTEL_SERVICE_NAME || "my-mate-control-plane", "service.version": "0.1.0" }), spanProcessors: processors });
  tracer = provider.getTracer("my-mate.lifecycle", "1.0.0");
  return tracer;
}

export function activeTraceparent(): string | null {
  const carrier: Record<string, string> = {};
  propagator.inject(context.active(), carrier, { set: (c, k, v) => { c[k] = v; } });
  return carrier.traceparent || null;
}

/** Metadata carried across the explicit Worker boundary, never request content. */
export function activeLifecycleTraceCarrier() {
  const scope = context.active().getValue(SCOPE) as LifecycleTraceScope | undefined;
  const traceparent = enabled() ? activeTraceparent() : null;
  return scope && traceparent ? { traceparent, workspace_id: scope.workspaceId, session_id: scope.sessionId, root_session_id: scope.rootSessionId } : null;
}

export function lifecycleEvent(name: string, values: Attributes = {}): void {
  trace.getSpan(context.active())?.addEvent(name, attributes(values));
}

export function traceFailure(span: Span, error: unknown): void {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : error instanceof Error ? error.name : "operation_failed";
  span.setAttribute("error.type", /^[A-Za-z0-9_.:-]{1,120}$/.test(code) ? code : "operation_failed");
  span.setStatus({ code: SpanStatusCode.ERROR });
}

export async function withLifecycleSpan<T>(name: string, values: Attributes, execute: (span: Span) => Promise<T>, parent?: Context): Promise<T> {
  if (!enabled()) return execute(trace.getSpan(ROOT_CONTEXT) || trace.wrapSpanContext({ traceId: "0".repeat(32), spanId: "0".repeat(16), traceFlags: 0 }));
  const currentTracer = getTracer();
  let base = parent || context.active();
  const scope = base.getValue(SCOPE) as LifecycleTraceScope | undefined;
  const safe = attributes({ ...scope?.correlations, ...attributes(values), ...(scope ? { "my_mate.workspace_id": scope.workspaceId, "my_mate.session_id": scope.sessionId, "my_mate.root_session_id": scope.rootSessionId } : {}) });
  if (scope) base = base.setValue(SCOPE, { ...scope, correlations: Object.fromEntries(Object.entries(safe).filter(([key]) => CORRELATIONS.has(key))) });
  const span = currentTracer.startSpan(name, { kind: values["gen_ai.operation.name"] === "chat" ? SpanKind.CLIENT : SpanKind.INTERNAL, attributes: safe }, base);
  try { return await context.with(trace.setSpan(base, span), () => execute(span)); }
  catch (error) { traceFailure(span, error); throw error; }
  finally { span.end(); }
}

function sessionLifecycleContext(session: Pick<SessionRecord, "session_id" | "workspace_id" | "metadata">): Context {
  getTracer();
  const workspaceId = session.workspace_id || "default";
  const current = context.active();
  const active = current.getValue(SCOPE) as LifecycleTraceScope | undefined;
  const parentSessionId = typeof session.metadata?.parent_session_id === "string" ? session.metadata.parent_session_id : null;
  const anchor = readSessionTraceAnchor(workspaceId, session.session_id) || (parentSessionId ? readSessionTraceAnchor(workspaceId, parentSessionId) : null);
  const inheritActive = active?.workspaceId === workspaceId && (active.sessionId === session.session_id || active.sessionId === parentSessionId || active.rootSessionId === parentSessionId);
  let base = inheritActive ? current : anchor ? propagator.extract(ROOT_CONTEXT, { traceparent: anchor.traceparent }, { keys: c => Object.keys(c), get: (c, k) => c[k] }) : ROOT_CONTEXT;
  const scope: LifecycleTraceScope = { workspaceId, sessionId: session.session_id, rootSessionId: inheritActive ? active.rootSessionId : anchor?.root_session_id || session.session_id,
    correlations: { ...(inheritActive ? active.correlations : {}), ...attributes({ "my_mate.dag_id": session.metadata?.agent_dag_id as string | undefined,
      "my_mate.agent_run_id": session.metadata?.parent_agent_run_id as string | undefined,
      "my_mate.schedule_id": session.metadata?.schedule_id as string | undefined, "my_mate.schedule_run_id": session.metadata?.schedule_run_id as string | undefined }) } };
  base = base.setValue(SCOPE, scope);
  return base;
}

// Recovery can do real node work after a nominally idle wakeup. Retain its
// session correlation without inventing an execution span for every poll.
export async function withSessionLifecycleContext<T>(session: Pick<SessionRecord, "session_id" | "workspace_id" | "metadata">, execute: () => Promise<T>): Promise<T> {
  return enabled() ? context.with(sessionLifecycleContext(session), execute) : execute();
}

export async function withSessionLifecycleTrace<T>(session: Pick<SessionRecord, "session_id" | "workspace_id" | "metadata">, name: string, execute: (span: Span) => Promise<T>, values: Attributes = {}): Promise<T> {
  if (!enabled()) return withLifecycleSpan(name, values, execute);
  const base = sessionLifecycleContext(session);
  const scope = base.getValue(SCOPE) as LifecycleTraceScope;
  return withLifecycleSpan(name, { ...values, ...(name.startsWith("invoke_agent ") ? { "gen_ai.operation.name": "invoke_agent" } : {}) }, span => {
    if (!readSessionTraceAnchor(scope.workspaceId, session.session_id)) saveSessionTraceAnchor(scope, activeTraceparent()!);
    return execute(span);
  }, base);
}

export function recordSessionLifecycleMarker(workspaceId: string, sessionId: string, name: string, values: Attributes): void {
  void withSessionLifecycleTrace({ workspace_id: workspaceId, session_id: sessionId, metadata: {} }, name, async () => {}, values).catch(() => {});
}

export async function flushLifecycleTracing(): Promise<void> { await provider?.forceFlush(); }
export async function shutdownLifecycleTracing(): Promise<void> { await provider?.shutdown(); }
export function lifecycleTracingHealth() { return { enabled: enabled(), exporter_configuration_errors: exporterConfigurationErrors }; }
