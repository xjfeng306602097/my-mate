import type { Express, NextFunction, Request, Response } from "express";

const CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";
const HISTOGRAM_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

type Labels = Readonly<Record<string, string>>;

interface CounterSample {
  name: string;
  help: string;
  labels: Labels;
  value: number;
}

interface HistogramSample {
  labels: Labels;
  count: number;
  sum: number;
  buckets: number[];
}

function labelKey(labels: Labels): string {
  return Object.entries(labels)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join("\u0000");
}

function escapeLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
}

function formatLabels(labels: Labels): string {
  const entries = Object.entries(labels).sort(([left], [right]) => left.localeCompare(right));
  if (!entries.length) return "";
  return `{${entries.map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(",")}}`;
}

function metricPath(req: Request): string {
  const route = req.route?.path;
  if (typeof route === "string") return route;
  return req.path
    .split("/")
    .map((segment) => segment.length > 20 || /^[0-9a-f-]{16,}$/iu.test(segment) ? ":id" : segment)
    .join("/") || "/";
}

export class ControlPlaneMetrics {
  private readonly counters = new Map<string, CounterSample>();
  private readonly histograms = new Map<string, HistogramSample>();

  increment(name: string, help: string, labels: Labels = {}, value = 1): void {
    const key = `${name}\u0000${labelKey(labels)}`;
    const current = this.counters.get(key);
    if (current) {
      current.value += value;
      return;
    }
    this.counters.set(key, { name, help, labels: { ...labels }, value });
  }

  recordDagExecution(status: "completed" | "failed" | "cancelled"): void {
    this.increment("my_mate_dag_executions_total", "Terminal Agent DAG executions.", { status });
  }

  recordDagRecovery(reason: "lease_lost" | "startup_recovery" | "manual_retry"): void {
    this.increment("my_mate_dag_recoveries_total", "Agent DAG recovery transitions.", { reason });
  }

  recordDagLeaseConflict(): void {
    this.increment("my_mate_dag_lease_conflicts_total", "Agent DAG runs rejected because another owner held the execution lease.");
  }

  recordDagRetry(reason: "provider_timeout" | "provider_network" | "provider_server" | "other"): void {
    this.increment("my_mate_dag_retries_total", "Agent DAG automatic retry schedules.", { reason });
  }

  recordProviderFailure(reason: "provider_timeout" | "provider_network" | "provider_server" | "other"): void {
    this.increment("my_mate_provider_failures_total", "Transient Provider failures observed by the Control Plane.", { reason });
  }

  recordProviderRetry(reason: "provider_timeout" | "provider_network" | "provider_server" | "other"): void {
    this.increment("my_mate_provider_retries_total", "Provider fallback retries attempted by the Control Plane.", { reason });
  }

  recordWebSearchOutcome(provider: string, status: string): void {
    this.increment("my_mate_web_search_outcomes_total", "Web search provider attempt outcomes.", { provider, status });
  }

  recordWebRelayThrottled(bucket: string): void {
    this.increment("my_mate_web_relay_throttled_total", "Web fetches paced by the shared relay host token bucket.", { host: bucket });
  }

  recordWebFakeIpDetection(): void {
    this.increment("my_mate_web_fake_ip_detections_total", "Public web lookups intercepted by a proxy Fake-IP (198.18.0.0/15).");
  }

  recordProviderTokenUsage(input: { input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null }): void {
    if (typeof input.input_tokens === "number" && input.input_tokens > 0) {
      this.increment("my_mate_provider_input_tokens_total", "Cumulative Provider input tokens observed by the Control Plane.", {}, input.input_tokens);
    }
    if (typeof input.output_tokens === "number" && input.output_tokens > 0) {
      this.increment("my_mate_provider_output_tokens_total", "Cumulative Provider output tokens observed by the Control Plane.", {}, input.output_tokens);
    }
    if (typeof input.cache_read_tokens === "number" && input.cache_read_tokens > 0) {
      this.increment("my_mate_provider_cache_read_tokens_total", "Cumulative Provider prompt cache read tokens observed by the Control Plane.", {}, input.cache_read_tokens);
    }
  }

  observeHttpRequest(input: { method: string; route: string; status: number; durationSeconds: number }): void {
    const labels = {
      method: input.method.toUpperCase(),
      route: input.route,
      status: String(input.status),
    };
    this.increment("my_mate_http_requests_total", "Total HTTP requests handled by the Control Plane.", labels);
    const keyLabels = { method: labels.method, route: labels.route };
    const key = labelKey(keyLabels);
    const current = this.histograms.get(key) || {
      labels: keyLabels,
      count: 0,
      sum: 0,
      buckets: HISTOGRAM_BUCKETS.map(() => 0),
    };
    current.count += 1;
    current.sum += Math.max(0, input.durationSeconds);
    HISTOGRAM_BUCKETS.forEach((bucket, index) => {
      if (input.durationSeconds <= bucket) current.buckets[index] += 1;
    });
    this.histograms.set(key, current);
  }

  render(): string {
    const lines: string[] = [
      "# HELP my_mate_process_info Control Plane process information.",
      "# TYPE my_mate_process_info gauge",
      'my_mate_process_info{service="control-plane"} 1',
      "# HELP my_mate_process_memory_bytes Control Plane process memory usage.",
      "# TYPE my_mate_process_memory_bytes gauge",
    ];
    const memory = process.memoryUsage();
    for (const [kind, value] of Object.entries({
      rss: memory.rss,
      heap_used: memory.heapUsed,
      heap_total: memory.heapTotal,
      external: memory.external,
    })) {
      lines.push(`my_mate_process_memory_bytes${formatLabels({ kind })} ${value}`);
    }

    const counterFamilies = new Map<string, CounterSample[]>();
    for (const sample of this.counters.values()) {
      const family = counterFamilies.get(sample.name) || [];
      family.push(sample);
      counterFamilies.set(sample.name, family);
    }
    for (const samples of counterFamilies.values()) {
      const first = samples[0]!;
      lines.push(`# HELP ${first.name} ${first.help}`, `# TYPE ${first.name} counter`);
      for (const sample of samples) lines.push(`${sample.name}${formatLabels(sample.labels)} ${sample.value}`);
    }

    if (this.histograms.size) {
      lines.push(
        "# HELP my_mate_http_request_duration_seconds HTTP request duration in seconds.",
        "# TYPE my_mate_http_request_duration_seconds histogram",
      );
      for (const sample of this.histograms.values()) {
        HISTOGRAM_BUCKETS.forEach((bucket, index) => {
          lines.push(`my_mate_http_request_duration_seconds_bucket${formatLabels({ ...sample.labels, le: String(bucket) })} ${sample.buckets[index]}`);
        });
        lines.push(`my_mate_http_request_duration_seconds_bucket${formatLabels({ ...sample.labels, le: "+Inf" })} ${sample.count}`);
        lines.push(`my_mate_http_request_duration_seconds_sum${formatLabels(sample.labels)} ${sample.sum}`);
        lines.push(`my_mate_http_request_duration_seconds_count${formatLabels(sample.labels)} ${sample.count}`);
      }
    }
    return `${lines.join("\n")}\n`;
  }

  middleware() {
    return (req: Request, res: Response, next: NextFunction): void => {
      const startedAt = process.hrtime.bigint();
      res.once("finish", () => {
        const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1_000_000_000;
        this.observeHttpRequest({
          method: req.method,
          route: metricPath(req),
          status: res.statusCode,
          durationSeconds,
        });
      });
      next();
    };
  }
}

const defaultMetrics = new ControlPlaneMetrics();
let activeMetrics = defaultMetrics;

export function recordDagExecution(status: "completed" | "failed" | "cancelled"): void { activeMetrics.recordDagExecution(status); }
export function recordDagRecovery(reason: "lease_lost" | "startup_recovery" | "manual_retry"): void { activeMetrics.recordDagRecovery(reason); }
export function recordDagLeaseConflict(): void { activeMetrics.recordDagLeaseConflict(); }
export function recordDagRetry(reason: "provider_timeout" | "provider_network" | "provider_server" | "other"): void { activeMetrics.recordDagRetry(reason); }
export function recordProviderFailure(reason: "provider_timeout" | "provider_network" | "provider_server" | "other"): void { activeMetrics.recordProviderFailure(reason); }
export function recordProviderRetry(reason: "provider_timeout" | "provider_network" | "provider_server" | "other"): void { activeMetrics.recordProviderRetry(reason); }
export function recordWebSearchOutcome(provider: string, status: string): void { activeMetrics.recordWebSearchOutcome(provider, status); }
export function recordWebRelayThrottled(bucket: string): void { activeMetrics.recordWebRelayThrottled(bucket); }
export function recordWebFakeIpDetection(): void { activeMetrics.recordWebFakeIpDetection(); }
export function recordProviderTokenUsage(input: { input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null }): void { activeMetrics.recordProviderTokenUsage(input); }
export function getControlPlaneMetrics(): ControlPlaneMetrics { return activeMetrics; }

export function registerControlPlaneMetrics(app: Express, metrics = defaultMetrics): ControlPlaneMetrics {
  activeMetrics = metrics;
  app.use(metrics.middleware());
  app.get("/metrics", (_req, res) => {
    res.status(200).set("Content-Type", CONTENT_TYPE).send(metrics.render());
  });
  return metrics;
}
