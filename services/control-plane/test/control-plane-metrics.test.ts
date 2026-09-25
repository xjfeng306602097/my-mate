import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import express from "express";
import {
  ControlPlaneMetrics,
  recordDagExecution,
  recordDagRecovery,
  recordDagRetry,
  recordProviderFailure,
  recordProviderRetry,
  registerControlPlaneMetrics,
} from "../src/control-plane-metrics.js";

function request(server: http.Server, path: string): Promise<{ status: number; body: string; contentType: string | undefined }> {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port.");
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: "127.0.0.1", port: address.port, path }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      res.on("end", () => resolve({
        status: res.statusCode || 0,
        body: Buffer.concat(chunks).toString("utf8"),
        contentType: res.headers["content-type"],
      }));
    });
    req.on("error", reject);
  });
}

test("Control Plane metrics export standard request counters, latency histograms, and memory gauges", async () => {
  const app = express();
  const metrics = registerControlPlaneMetrics(app);
  app.get("/ok", (_req, res) => res.status(204).end());
  app.get("/sessions/:sessionId", (_req, res) => res.status(404).json({ code: "not_found" }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    assert.equal((await request(server, "/ok")).status, 204);
    assert.equal((await request(server, "/sessions/sess_12345678901234567890")).status, 404);
    const response = await request(server, "/metrics");
    assert.equal(response.status, 200);
    assert.match(response.contentType || "", /text\/plain/);
    assert.match(response.body, /# TYPE my_mate_http_requests_total counter/u);
    assert.match(response.body, /my_mate_http_requests_total\{method="GET",route="\/ok",status="204"\} 1/u);
    assert.match(response.body, /route="\/sessions\/:sessionId"/u);
    assert.match(response.body, /my_mate_http_request_duration_seconds_bucket\{[^}]*le="\+Inf"/u);
    assert.match(response.body, /my_mate_http_request_duration_seconds_count\{/u);
    assert.match(response.body, /my_mate_process_memory_bytes\{kind="heap_used"\} [0-9]+/u);
    assert.equal(metrics.render().endsWith("\n"), true);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("Control Plane metrics escape label values and keep histogram buckets cumulative", () => {
  const metrics = new ControlPlaneMetrics();
  metrics.observeHttpRequest({ method: "get", route: '/quoted/"line', status: 200, durationSeconds: 0.02 });
  metrics.observeHttpRequest({ method: "get", route: '/quoted/"line', status: 200, durationSeconds: 2 });
  const output = metrics.render();
  assert.equal(output.includes('route="/quoted/\\"line"'), true);
  assert.match(output, /le="0\.025"[^\n]+ 1/u);
  assert.match(output, /le="\+Inf"[^\n]+ 2/u);
});

test("DAG failure/recovery and Provider timeout/retry events export low-cardinality counters", () => {
  const metrics = new ControlPlaneMetrics();
  registerControlPlaneMetrics(express(), metrics);
  recordDagExecution("failed");
  recordDagRecovery("lease_lost");
  recordDagRetry("provider_timeout");
  recordProviderFailure("provider_timeout");
  recordProviderRetry("provider_timeout");
  const output = metrics.render();
  assert.match(output, /my_mate_dag_executions_total\{status="failed"\} 1/u);
  assert.match(output, /my_mate_dag_recoveries_total\{reason="lease_lost"\} 1/u);
  assert.match(output, /my_mate_dag_retries_total\{reason="provider_timeout"\} 1/u);
  assert.match(output, /my_mate_provider_failures_total\{reason="provider_timeout"\} 1/u);
  assert.match(output, /my_mate_provider_retries_total\{reason="provider_timeout"\} 1/u);
  assert.doesNotMatch(output, /session|run_id|provider_connection/iu);
});
