import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { providerFetchWithRetry } from "../src/provider-fetch.js";
import { getManagedProviderCredential } from "../src/provider-secret-store.js";
import { getProviderConnection } from "../src/provider-connection-store.js";

const connection = getProviderConnection("kimi");
assert.ok(connection?.base_url, "Kimi Provider Connection must have a base_url.");
assert.equal(connection.status, "active", "Kimi Provider Connection must be active.");
assert.equal(connection.verification?.status, "verified", "Kimi Provider Connection must be verified.");
const apiKey = getManagedProviderCredential("kimi");
assert.ok(apiKey, "Kimi managed credential is unavailable.");
const model = "k3-256k";
assert.ok(connection.models.includes(model), `Kimi Connection does not declare ${model}.`);

type FaultState = {
  status: number;
  mode: "transient" | "persistent";
  injected: number;
  forwarded: number;
};

let fault: FaultState = { status: 0, mode: "transient", injected: 0, forwarded: 0 };
const server = http.createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  if (fault.status > 0 && (fault.mode === "persistent" || fault.injected === 0)) {
    fault.injected += 1;
    response.writeHead(fault.status, {
      "content-type": "application/json",
      "retry-after": "0",
    });
    response.end(JSON.stringify({ error: { message: `Injected Provider fault ${fault.status}.` } }));
    return;
  }
  fault.forwarded += 1;
  const upstream = await providerFetchWithRetry(`${connection.base_url}/chat/completions`, {
    method: request.method,
    headers: {
      authorization: String(request.headers.authorization || ""),
      "content-type": String(request.headers["content-type"] || "application/json"),
    },
    body: chunks.length ? Buffer.concat(chunks) : undefined,
  }, { maxAttempts: 4, baseDelayMs: 500 });
  const body = Buffer.from(await upstream.arrayBuffer());
  response.writeHead(upstream.status, {
    "content-type": upstream.headers.get("content-type") || "application/json",
  });
  response.end(body);
});

await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolve());
});
const address = server.address();
assert.ok(address && typeof address === "object", "Fault proxy did not expose a port.");
const proxyUrl = `http://127.0.0.1:${address.port}/v1/chat/completions`;
const statuses = [429, 500, 502, 503, 504];
const results: Array<Record<string, unknown>> = [];

try {
  for (const status of statuses) {
    fault = { status, mode: "transient", injected: 0, forwarded: 0 };
    const attempts: Array<{ attempt: number; status: number | null; retrying: boolean }> = [];
    const started = Date.now();
    const response = await providerFetchWithRetry(proxyUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply with exactly OK." }], max_tokens: 1, stream: false }),
    }, {
      baseDelayMs: 0,
      maxAttempts: 3,
      onAttempt: (event) => attempts.push(event),
    });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    const responseModel = typeof body.model === "string" ? body.model : null;
    const result = {
      scenario: "transient_recovery",
      status,
      ok: response.ok && responseModel === model && fault.injected === 1 && fault.forwarded === 1,
      final_http_status: response.status,
      response_model: responseModel,
      injected_faults: fault.injected,
      forwarded_requests: fault.forwarded,
      attempts,
      duration_ms: Date.now() - started,
    };
    results.push(result);
    assert.equal(result.ok, true, JSON.stringify(result));
  }
  for (const status of statuses) {
    fault = { status, mode: "persistent", injected: 0, forwarded: 0 };
    const attempts: Array<{ attempt: number; status: number | null; retrying: boolean }> = [];
    const started = Date.now();
    const response = await providerFetchWithRetry(proxyUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply with exactly OK." }], max_tokens: 1, stream: false }),
    }, {
      baseDelayMs: 0,
      maxAttempts: 3,
      onAttempt: (event) => attempts.push(event),
    });
    await response.body?.cancel().catch(() => undefined);
    const result = {
      scenario: "persistent_exhaustion",
      status,
      ok: response.status === status && fault.injected === 3 && fault.forwarded === 0,
      final_http_status: response.status,
      response_model: null,
      injected_faults: fault.injected,
      forwarded_requests: fault.forwarded,
      attempts,
      duration_ms: Date.now() - started,
    };
    results.push(result);
    assert.equal(result.ok, true, JSON.stringify(result));
  }
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const outputRoot = path.join(repoRoot, "output", "provider-fault-matrix");
const runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
const outputDir = path.join(outputRoot, runId);
fs.mkdirSync(outputDir, { recursive: true });
const report = {
  schema_version: 1,
  kind: "my-mate.real-provider-fault-matrix",
  provider_connection_id: "kimi",
  model,
  upstream: new URL(connection.base_url).hostname,
  statuses,
  results,
  ok: results.every((result) => result.ok === true),
  secrets_included: false,
  generated_at: new Date().toISOString(),
};
fs.writeFileSync(path.join(outputDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ ...report, output_dir: outputDir }, null, 2));
