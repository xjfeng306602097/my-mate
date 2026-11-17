import assert from "node:assert/strict";
import test from "node:test";
import { installRuntimeWorkerEgressPolicy } from "../src/egress-policy.js";

test("runtime worker fetch allowlist permits configured host and blocks other hosts", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    calls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return new Response("ok");
  }) as typeof fetch;
  try {
    installRuntimeWorkerEgressPolicy({
      NODE_ENV: "production",
      MY_MATE_RUNTIME_WORKER_EGRESS_MODE: "allowlist",
      MY_MATE_RUNTIME_WORKER_EGRESS_ALLOWLIST: "api.example.test:443",
    });
    const allowedResponse = await fetch("https://api.example.test/v1/models");
    assert.equal(await allowedResponse.text(), "ok");
    await assert.rejects(fetch("https://blocked.example.test/"), /egress denied/);
    assert.deepEqual(calls, ["https://api.example.test/v1/models"]);
  } finally {
    globalThis.fetch = originalFetch;
    installRuntimeWorkerEgressPolicy({ MY_MATE_RUNTIME_WORKER_EGRESS_MODE: "unrestricted" });
  }
});

test("runtime worker allowlist mode fails closed when the list is empty", () => {
  assert.throws(
    () => installRuntimeWorkerEgressPolicy({ MY_MATE_RUNTIME_WORKER_EGRESS_MODE: "allowlist" }),
    /requires MY_MATE_RUNTIME_WORKER_EGRESS_ALLOWLIST/,
  );
});

test("runtime worker applies its fetch guard in firewall allowlist mode", async () => {
  const originalFetch = globalThis.fetch;
  try {
    installRuntimeWorkerEgressPolicy({
      MY_MATE_RUNTIME_WORKER_EGRESS_MODE: "firewall_allowlist",
      MY_MATE_RUNTIME_WORKER_EGRESS_ALLOWLIST: "api.example.test:443",
    });
    await assert.rejects(fetch("https://blocked.example.test/"), /egress denied/);
  } finally {
    globalThis.fetch = originalFetch;
    installRuntimeWorkerEgressPolicy({ MY_MATE_RUNTIME_WORKER_EGRESS_MODE: "unrestricted" });
  }
});

test("runtime worker rejects unrestricted egress in production without an explicit operator acknowledgement", () => {
  assert.throws(
    () => installRuntimeWorkerEgressPolicy({ NODE_ENV: "production" }),
    /MY_MATE_RUNTIME_WORKER_ALLOW_UNRESTRICTED_EGRESS=1/,
  );
  assert.throws(
    () => installRuntimeWorkerEgressPolicy({
      NODE_ENV: "production",
      MY_MATE_RUNTIME_WORKER_EGRESS_MODE: "unrestricted",
    }),
    /MY_MATE_RUNTIME_WORKER_ALLOW_UNRESTRICTED_EGRESS=1/,
  );
});

test("runtime worker permits explicit unrestricted egress in production and preserves development compatibility", () => {
  assert.doesNotThrow(() => installRuntimeWorkerEgressPolicy({
    NODE_ENV: "production",
    MY_MATE_RUNTIME_WORKER_EGRESS_MODE: "unrestricted",
    MY_MATE_RUNTIME_WORKER_ALLOW_UNRESTRICTED_EGRESS: "1",
  }));
  assert.doesNotThrow(() => installRuntimeWorkerEgressPolicy({
    NODE_ENV: "production",
    MY_MATE_RUNTIME_WORKER_EGRESS_MODE: "none",
  }));
  assert.doesNotThrow(() => installRuntimeWorkerEgressPolicy({ NODE_ENV: "development" }));
});

test("runtime worker none mode blocks fetch egress", async () => {
  const originalFetch = globalThis.fetch;
  try {
    installRuntimeWorkerEgressPolicy({
      NODE_ENV: "production",
      MY_MATE_RUNTIME_WORKER_EGRESS_MODE: "none",
    });
    await assert.rejects(fetch("https://blocked.example.test/"), (error: unknown) => (
      (error as { code?: string }).code === "runtime_worker_egress_denied"
    ));
  } finally {
    globalThis.fetch = originalFetch;
    installRuntimeWorkerEgressPolicy({ MY_MATE_RUNTIME_WORKER_EGRESS_MODE: "unrestricted" });
  }
});

test("runtime worker rejects an unknown egress mode", () => {
  assert.throws(
    () => installRuntimeWorkerEgressPolicy({ MY_MATE_RUNTIME_WORKER_EGRESS_MODE: "permissive" }),
    /Invalid runtime worker egress mode/,
  );
});
