import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { LatestOnlySseWriter } from "../src/latest-only-sse-writer.js";

class SlowResponse extends EventEmitter {
  writes: string[] = [];
  writable = false;

  write(payload: string): boolean {
    this.writes.push(payload);
    return this.writable;
  }
}

test("latest-only SSE writer never queues full payloads behind a slow client", () => {
  const response = new SlowResponse();
  const writer = new LatestOnlySseWriter(response as never);
  assert.equal(writer.write("initial-large-snapshot"), false);
  for (let revision = 1; revision <= 100; revision += 1) {
    writer.writeLatest(() => `workspace-invalidation-${revision}`);
  }
  assert.equal(writer.pendingPayloadCount, 1);
  assert.deepEqual(response.writes, ["initial-large-snapshot"]);

  response.writable = true;
  response.emit("drain");
  assert.equal(writer.pendingPayloadCount, 0);
  assert.deepEqual(response.writes, ["initial-large-snapshot", "workspace-invalidation-100"]);
});

test("latest-only SSE writer clears pending state and drain listeners after disconnect", () => {
  const response = new SlowResponse();
  const writer = new LatestOnlySseWriter(response as never);
  writer.write("initial-large-snapshot");
  writer.writeLatest(() => "must-not-write-after-close");
  assert.equal(response.listenerCount("drain"), 1);
  writer.close();
  assert.equal(writer.pendingPayloadCount, 0);
  assert.equal(response.listenerCount("drain"), 0);
  response.writable = true;
  response.emit("drain");
  assert.deepEqual(response.writes, ["initial-large-snapshot"]);
});
