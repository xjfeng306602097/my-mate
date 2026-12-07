import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PluginProcess, permissionFlagName, PluginRpcError } from "../src/plugin-runtime/process.js";
import { PluginInProcessRefused, resolveThirdPartyExecution } from "../src/plugin-runtime/policy.js";

const dir = path.resolve(import.meta.dirname, "fixtures", "third-party-plugin");
const ids = ["echo", "env", "read", "spawn", "hang", "crash", "big", "log"].map((n) => `fixture.${n}`);
function make(extra: Record<string, unknown> = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "pp-"));
  const notes: string[] = [];
  const proc = new PluginProcess({
    pluginId: "fixture-third-party", pluginDir: dir, dataDir: data, entrypoint: "index.cjs", manifest: {},
    grantedCapabilities: ids, audit: (n) => notes.push(n), hostHandlers: { log: () => ({}) }, ...extra,
  });
  return { proc, notes };
}
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (e as PluginRpcError).code);

for (const started of [false, true]) test(`concurrency slots include ${started ? "running" : "starting"} invocations and are released`, { timeout: 60000 }, async () => {
  const { proc } = make({ maxConcurrency: 2 });
  try {
    if (started) await proc.ensureStarted();
    const outcomes = await Promise.all(Array.from({ length: 4 }, (_, index) => code(proc.invoke("fixture.echo", { index }))));
    assert.equal(outcomes.filter(value => value === "busy").length, 2, JSON.stringify(outcomes));
    assert.equal(outcomes.filter(value => value === "ok").length, 2, JSON.stringify(outcomes));
    assert.deepEqual(await proc.invoke("fixture.echo", { released: true }), { echoed: { released: true } });
  } finally { await proc.shutdown(); }
});

test("invoke works and env is scrubbed", { timeout: 60000 }, async () => {
  process.env.OPENAI_API_KEY = "sk-secret"; process.env.MY_MATE_TOKEN = "t";
  const { proc } = make();
  try {
    assert.deepEqual(await proc.invoke("fixture.echo", { a: 1 }), { echoed: { a: 1 } });
    const env = ((await proc.invoke("fixture.env", {})) as { env: Record<string, string> }).env;
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.MY_MATE_TOKEN, undefined);
    assert.deepEqual(await proc.invoke("fixture.log", {}), { logged: true });
    assert.equal(await code(proc.invoke("nope", {})), "not_granted");
  } finally { await proc.shutdown(); }
});

test("permission model blocks reads outside plugin dir and child_process", { timeout: 60000, skip: !permissionFlagName() }, async () => {
  const { proc, notes } = make();
  try {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "out-"));
    const f = path.join(outside, "s.txt"); fs.writeFileSync(f, "secret");
    const r = (await proc.invoke("fixture.read", { path: f })) as { ok: boolean };
    assert.equal(r.ok, false);
    assert.equal(((await proc.invoke("fixture.spawn", {})) as { ok: boolean }).ok, false);
    assert.ok(notes.some((n) => n.includes("permission model enabled")));
  } finally { await proc.shutdown(); }
});

test("timeout kills process, then it restarts", { timeout: 60000 }, async () => {
  const { proc } = make({ requestTimeoutMs: 800, backoffBaseMs: 10 });
  try {
    assert.equal(await code(proc.invoke("fixture.hang", {})), "timeout");
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(await proc.invoke("fixture.echo", {}), { echoed: {} });
  } finally { await proc.shutdown(); }
});

test("crash backs off then circuit breaks", { timeout: 60000 }, async () => {
  const { proc } = make({ backoffBaseMs: 300, maxCrashes: 2 });
  try {
    assert.equal(await code(proc.invoke("fixture.crash", {})), "plugin_crashed");
    assert.equal(proc.state, "degraded");
    assert.equal(await code(proc.invoke("fixture.echo", {})), "plugin_degraded");
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(await code(proc.invoke("fixture.crash", {})), "plugin_crashed");
    assert.equal(proc.state, "circuit_open");
    assert.equal(await code(proc.invoke("fixture.echo", {})), "circuit_open");
  } finally { await proc.shutdown(); }
});

test("oversized messages are rejected", { timeout: 60000 }, async () => {
  const { proc } = make({ maxMessageBytes: 4096, maxConcurrency: 1, backoffBaseMs: 10 });
  try {
    assert.equal(await code(proc.invoke("fixture.echo", { s: "x".repeat(8000) })), "message_too_large");
    assert.equal(await code(proc.invoke("fixture.big", { size: 20000 })), "plugin_error");
    assert.deepEqual(await proc.invoke("fixture.echo", {}), { echoed: {} });
  } finally { await proc.shutdown(); }
});

test("in-process dev flag refused in production", () => {
  assert.equal(resolveThirdPartyExecution({}), "process");
  assert.throws(() => resolveThirdPartyExecution({ MY_MATE_PLUGIN_INPROCESS: "1", NODE_ENV: "production" }), PluginInProcessRefused);
  const logs: string[] = [];
  assert.equal(resolveThirdPartyExecution({ MY_MATE_PLUGIN_INPROCESS: "1", NODE_ENV: "development" }, (m) => logs.push(m)), "inprocess");
  assert.equal(logs.length, 1);
});
