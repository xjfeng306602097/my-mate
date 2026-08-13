import assert from "node:assert/strict";
import test from "node:test";

import { providerFetchWithRetry } from "../src/provider-fetch.js";

for (const status of [429, 500, 502, 503, 504]) {
  test(`Provider HTTP ${status} retries before accepting a successful response`, async () => {
    let calls = 0;
    const attempts: Array<{ attempt: number; status: number | null; retrying: boolean }> = [];
    const response = await providerFetchWithRetry("https://provider.example/v1/chat/completions", {
      method: "POST",
      body: "{}",
    }, {
      baseDelayMs: 0,
      fetchImpl: async () => {
        calls += 1;
        return calls === 1
          ? new Response("temporary", { status, headers: status === 429 ? { "retry-after": "0" } : {} })
          : new Response("ok", { status: 200 });
      },
      onAttempt: (event) => attempts.push(event),
    });
    assert.equal(response.status, 200);
    assert.equal(calls, 2);
    assert.deepEqual(attempts, [
      { attempt: 1, status, retrying: true },
      { attempt: 2, status: 200, retrying: false },
    ]);
  });
}

test("Provider HTTP retry stops at the configured attempt ceiling", async () => {
  let calls = 0;
  const response = await providerFetchWithRetry("https://provider.example/v1/chat/completions", undefined, {
    maxAttempts: 3,
    baseDelayMs: 0,
    fetchImpl: async () => {
      calls += 1;
      return new Response("still unavailable", { status: 503 });
    },
  });
  assert.equal(response.status, 503);
  assert.equal(calls, 3);
});

test("Provider HTTP retry does not replay non-retryable failures", async () => {
  let calls = 0;
  const response = await providerFetchWithRetry("https://provider.example/v1/chat/completions", undefined, {
    fetchImpl: async () => {
      calls += 1;
      return new Response("invalid request", { status: 400 });
    },
  });
  assert.equal(response.status, 400);
  assert.equal(calls, 1);
});

test("Provider retry recovers a transient connection timeout", async () => {
  let calls = 0;
  const attempts: Array<{ attempt: number; status: number | null; retrying: boolean }> = [];
  const response = await providerFetchWithRetry("https://provider.example/v1/chat/completions", undefined, {
    baseDelayMs: 0,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        const cause = Object.assign(new Error("connect timed out"), { code: "UND_ERR_CONNECT_TIMEOUT" });
        throw new Error("fetch failed", { cause });
      }
      return new Response("ok", { status: 200 });
    },
    onAttempt: (event) => attempts.push(event),
  });
  assert.equal(response.status, 200);
  assert.equal(calls, 2);
  assert.deepEqual(attempts, [
    { attempt: 1, status: null, retrying: true },
    { attempt: 2, status: 200, retrying: false },
  ]);
});

for (const code of [
  "EAI_AGAIN",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]) {
  test(`Provider retry recognizes transport code ${code} anywhere in the error cause chain`, async () => {
    let calls = 0;
    const response = await providerFetchWithRetry("https://provider.example/v1/chat/completions", undefined, {
      baseDelayMs: 0,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) throw new Error("fetch failed", { cause: Object.assign(new Error(code), { code }) });
        return new Response("ok", { status: 200 });
      },
    });
    assert.equal(response.status, 200);
    assert.equal(calls, 2);
  });
}

test("Provider retry honors Retry-After seconds ahead of exponential backoff", async () => {
  const delays: number[] = [];
  let calls = 0;
  await providerFetchWithRetry("https://provider.example/v1/chat/completions", undefined, {
    baseDelayMs: 900,
    maxDelayMs: 5_000,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? new Response("busy", { status: 429, headers: { "retry-after": "2" } })
        : new Response("ok", { status: 200 });
    },
    wait: async (durationMs) => { delays.push(durationMs); },
  });
  assert.deepEqual(delays, [2_000]);
});

test("Provider retry does not truncate a server Retry-After to the local fallback ceiling", async () => {
  const delays: number[] = [];
  let calls = 0;
  await providerFetchWithRetry("https://provider.example/v1/chat/completions", undefined, {
    maxDelayMs: 10_000,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? new Response("busy", { status: 429, headers: { "retry-after": "60" } })
        : new Response("ok", { status: 200 });
    },
    wait: async (durationMs) => { delays.push(durationMs); },
  });
  assert.deepEqual(delays, [60_000]);
});

test("Provider retry applies full jitter only to exponential fallback delays", async () => {
  const delays: number[] = [];
  let calls = 0;
  await providerFetchWithRetry("https://provider.example/v1/chat/completions", undefined, {
    maxAttempts: 3,
    baseDelayMs: 1_000,
    maxDelayMs: 10_000,
    random: () => 0.5,
    fetchImpl: async () => {
      calls += 1;
      return calls < 3 ? new Response("busy", { status: 503 }) : new Response("ok", { status: 200 });
    },
    wait: async (durationMs) => { delays.push(durationMs); },
  });
  assert.deepEqual(delays, [500, 1_000]);
});

test("Provider retry honors an HTTP-date Retry-After using the injected clock", async () => {
  const delays: number[] = [];
  const now = Date.UTC(2026, 7, 4, 12, 0, 0);
  let calls = 0;
  await providerFetchWithRetry("https://provider.example/v1/chat/completions", undefined, {
    baseDelayMs: 900,
    maxDelayMs: 5_000,
    now: () => now,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? new Response("busy", { status: 503, headers: { "retry-after": new Date(now + 3_000).toUTCString() } })
        : new Response("ok", { status: 200 });
    },
    wait: async (durationMs) => { delays.push(durationMs); },
  });
  assert.deepEqual(delays, [3_000]);
});

test("Provider retry aborts during backoff without starting another request", async () => {
  const controller = new AbortController();
  let calls = 0;
  const request = providerFetchWithRetry("https://provider.example/v1/chat/completions", {
    signal: controller.signal,
  }, {
    baseDelayMs: 30_000,
    fetchImpl: async () => {
      calls += 1;
      return new Response("busy", { status: 503 });
    },
  });
  queueMicrotask(() => controller.abort(Object.assign(new Error("test abort"), { code: "ABORT_ERR" })));
  await assert.rejects(request, (error: unknown) => (error as { code?: string }).code === "ABORT_ERR");
  assert.equal(calls, 1);
});
