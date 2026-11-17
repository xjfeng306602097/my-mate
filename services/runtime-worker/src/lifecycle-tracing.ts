import { createContextKey, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type { NormalizedExecutionReport, RuntimeWorkerJob, WorkerEvidenceTrace } from "./types.js";

// A private manager avoids replacing the Control Plane's context manager when
// the same Worker code is used by the in-process local execution boundary.
const contexts = new AsyncLocalStorageContextManager().enable();
const propagator = new W3CTraceContextPropagator();
const PARENT_SPAN_ID = createContextKey("my-mate.worker-parent-span-id");
let provider: TracerProvider | undefined;

function getProvider(): TracerProvider {
  if (!provider) {
    const spanProcessors = [];
    if (process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
      try {
        spanProcessors.push(new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ timeoutMillis: 3000 }),
          maxQueueSize: 2048, maxExportBatchSize: 128, scheduledDelayMillis: 1000, exportTimeoutMillis: 4000 }));
      } catch { /* Invalid telemetry configuration must not stop a task. */ }
    }
    provider = new TracerProvider({ resource: resourceFromAttributes({ "service.name": process.env.OTEL_SERVICE_NAME || "my-mate-runtime-worker" }), spanProcessors });
  }
  return provider;
}

export function activeRuntimeWorkerEvidenceTrace(): Partial<WorkerEvidenceTrace> {
  const span = trace.getSpan(contexts.active());
  return span ? { trace_id: span.spanContext().traceId, span_id: span.spanContext().spanId,
    parent_span_id: String(contexts.active().getValue(PARENT_SPAN_ID)) } : {};
}

export function recordRuntimeWorkerTraceOutcome(report: NormalizedExecutionReport | undefined): void {
  const span = trace.getSpan(contexts.active());
  if (!span || !report) return;
  span.setAttribute("my_mate.outcome", report.terminal_outcome || report.status);
  if (report.status === "failed") {
    span.setStatus({ code: SpanStatusCode.ERROR });
    const code = report.error?.code;
    if (typeof code === "string" && /^[A-Za-z0-9_.:-]{1,120}$/.test(code)) span.setAttribute("error.type", code);
  }
}

/** One real execution span, not a claim to observe model internals. */
export async function withRuntimeWorkerTrace<T>(job: RuntimeWorkerJob, execute: () => Promise<T>): Promise<T> {
  if (process.env.MY_MATE_TRACE_ENABLED === "0" || process.env.OTEL_SDK_DISABLED === "true" || !job.trace_context?.traceparent) return execute();
  const parent = propagator.extract(ROOT_CONTEXT, { traceparent: job.trace_context.traceparent }, { keys: c => Object.keys(c), get: (c, key) => c[key] });
  if (!trace.getSpanContext(parent)) return execute();
  const span = getProvider().getTracer("my-mate.runtime-worker", "1.0.0").startSpan("my_mate.worker.execute", {
    kind: SpanKind.INTERNAL,
    attributes: { "my_mate.phase": "worker_execution", "my_mate.job_id": job.job_id, "my_mate.runtime_run_id": job.run_id,
      "my_mate.runtime_node_run_id": job.node_run_id, "my_mate.attempt": job.attempt,
      ...Object.fromEntries(["workspace_id", "session_id", "root_session_id"].flatMap(key => {
        const value = job.trace_context[key as keyof typeof job.trace_context];
        return typeof value === "string" ? [[`my_mate.${key}`, value.slice(0, 240)]] : [];
      })) },
  }, parent);
  try { return await contexts.with(trace.setSpan(parent, span).setValue(PARENT_SPAN_ID, trace.getSpanContext(parent)!.spanId), execute); }
  catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : error instanceof Error ? error.name : "worker_execution_failed";
    span.setAttribute("error.type", /^[A-Za-z0-9_.:-]{1,120}$/.test(code) ? code : "worker_execution_failed");
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally { span.end(); }
}

export async function shutdownRuntimeWorkerTracing(): Promise<void> { await provider?.shutdown(); }
