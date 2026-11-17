import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type v8 from "node:v8";

import { RuntimeMemoryMonitor } from "../src/runtime-memory-monitor.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

function usage(heapUsed: number): NodeJS.MemoryUsage {
  return { rss: heapUsed + 20, heapTotal: heapUsed + 10, heapUsed, external: 0, arrayBuffers: 0 };
}

test("runtime memory monitor bounds samples, snapshots once, and gates critical admissions", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-runtime-memory-"));
  let timestamp = Date.parse("2026-07-28T00:00:00.000Z");
  let heapUsed = 500;
  const snapshots: string[] = [];
  const monitor = new RuntimeMemoryMonitor({
    diagnosticsDir: root,
    now: () => new Date(timestamp),
    memoryUsage: () => usage(heapUsed),
    heapStatistics: () => ({ heap_size_limit: 1_000 } as ReturnType<typeof v8.getHeapStatistics>),
    writeHeapSnapshot: (target) => {
      assert.ok(target);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "snapshot", "utf8");
      snapshots.push(target);
      return target;
    },
    warningHeapRatio: 0.7,
    criticalHeapRatio: 0.85,
    recoveryHeapRatio: 0.6,
    growthWindowMs: 60_000,
    growthWarningBytesPerMinute: 100,
    maxSamples: 2,
    maxSnapshots: 1,
    logger: { warn: () => {}, error: () => {} },
  });
  try {
    assert.equal(monitor.sample().pressure, "normal");
    timestamp += 60_000;
    heapUsed = 720;
    const warning = monitor.sample();
    assert.equal(warning.pressure, "warning");
    assert.equal(snapshots.length, 1);
    timestamp += 60_000;
    heapUsed = 760;
    monitor.sample();
    assert.equal(snapshots.length, 1);
    timestamp += 60_000;
    heapUsed = 900;
    const critical = monitor.sample();
    assert.equal(critical.pressure, "critical");
    assert.equal(monitor.admission().allowed, false);
    timestamp += 60_000;
    heapUsed = 500;
    const recovered = monitor.sample();
    assert.equal(recovered.pressure, "normal");
    assert.equal(monitor.admission().allowed, true);
    const persisted = JSON.parse(fs.readFileSync(path.join(root, "runtime-memory", "state.json"), "utf8"));
    assert.equal(persisted.samples.length, 2);
    assert.equal(persisted.alerts.length >= 2, true);
  } finally {
    monitor.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Control Plane exposes memory diagnostics and pauses new heavy work under critical pressure", async () => {
  resetTestRoot();
  const monitor = new RuntimeMemoryMonitor({
    memoryUsage: () => usage(900),
    heapStatistics: () => ({ heap_size_limit: 1_000 } as ReturnType<typeof v8.getHeapStatistics>),
    snapshotOnWarning: false,
    warningHeapRatio: 0.7,
    criticalHeapRatio: 0.85,
    recoveryHeapRatio: 0.6,
    logger: { warn: () => {}, error: () => {} },
  });
  monitor.sample();
  const server = await startTestServer({ runtimeMemoryMonitor: monitor });
  try {
    const health = await getJson(`${server.baseUrl}/health`);
    assert.equal(health.body.memory.pressure, "critical");
    const diagnostics = await getJson(`${server.baseUrl}/api/diagnostics/runtime-memory`);
    assert.equal(diagnostics.body.memory.admission_allowed, false);
    const blocked = await postJson(`${server.baseUrl}/api/sessions`, { initial_message: "Start an expensive task" });
    assert.equal(blocked.status, 503);
    assert.equal(blocked.body.code, "runtime_memory_pressure");
  } finally {
    monitor.stop();
    await server.close();
  }
});
