import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";

import express from "express";

import {
  registerAgentEventStreamRoutes,
  type AgentEventStreamRouteDependencies,
} from "../src/routes/agent-event-stream-routes.js";

type Run = { agent_run_id: string; workspace_id: string };
type Dag = { dag_id: string };
type Event = { sequence: number; type: string; summary?: string; payload?: Record<string, unknown> };

const run: Run = { agent_run_id: "run-1", workspace_id: "default" };
const dag: Dag = { dag_id: "dag-1" };

function createDependencies() {
  const agentRunEvents: Event[] = [
    { sequence: 1, type: "agent.started" },
    { sequence: 2, type: "agent.working" },
    { sequence: 3, type: "agent.reasoning.delta", summary: "Agent reasoning updated.", payload: { text: "private chain of thought" } },
    { sequence: 4, type: "agent.completed" },
  ];
  const agentDagEvents: Event[] = [
    { sequence: 1, type: "dag.created" },
    { sequence: 2, type: "node.completed" },
    { sequence: 3, type: "dag.completed" },
  ];
  const runSubscribers = new Set<(event?: Event) => void>();
  const dagSubscribers = new Set<(event?: Event) => void>();
  const heartbeatWrites: Array<() => void> = [];
  let unsubscribed = 0;
  let stoppedHeartbeats = 0;
  let heartbeatInterval = 0;

  let runReads = 0;
  let dagReads = 0;
  const dependencies: AgentEventStreamRouteDependencies<Run, Dag, Event, Event> = {
    getActiveWorkspaceId: () => "default",
    getSingleParam(value) {
      if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : null;
      return typeof value === "string" && value ? value : null;
    },
    getAgentRun: (agentRunId) => agentRunId === run.agent_run_id ? run : null,
    getAgentDag: (_workspaceId, dagId) => dagId === dag.dag_id ? dag : null,
    listAgentRunEvents: ({ afterSequence, limit }) => { runReads += 1; return agentRunEvents.filter(event => event.sequence > afterSequence).slice(0, limit); },
    subscribeAgentRunEvents: (_agentRunId, listener) => {
      runSubscribers.add(listener);
      return () => {
        runSubscribers.delete(listener);
        unsubscribed += 1;
      };
    },
    listAgentDagEvents: ({ afterSequence, limit }) => { dagReads += 1; return agentDagEvents.filter(event => event.sequence > afterSequence).slice(0, limit); },
    subscribeAgentDagEvents: (_dagId, listener) => {
      dagSubscribers.add(listener);
      return () => {
        dagSubscribers.delete(listener);
        unsubscribed += 1;
      };
    },
    scheduleHeartbeat: (writeHeartbeat, intervalMs) => {
      heartbeatWrites.push(writeHeartbeat);
      heartbeatInterval = intervalMs;
      return () => { stoppedHeartbeats += 1; };
    },
  };

  return {
    dependencies,
    agentRunEvents, agentDagEvents, runSubscribers, dagSubscribers, reads: () => ({ runReads, dagReads }),
    heartbeatWrites,
    state: () => ({
      runSubscriberCount: runSubscribers.size,
      dagSubscriberCount: dagSubscribers.size,
      unsubscribed,
      stoppedHeartbeats,
      heartbeatInterval,
    }),
  };
}

async function startRouteServer(routeDependencies: AgentEventStreamRouteDependencies<Run, Dag, Event, Event>) {
  const app = express();
  registerAgentEventStreamRoutes(app, routeDependencies);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

async function closeStream(
  controller: AbortController,
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  controller.abort();
  await reader.cancel().catch(() => undefined);
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (condition()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Timed out waiting for the SSE request to close.");
}

test("Agent event streams resume from the highest durable cursor and clean up subscriptions", async () => {
  const fixture = createDependencies();
  const server = await startRouteServer(fixture.dependencies);
  try {
    const missingRun = await fetch(`${server.baseUrl}/api/agent-runs/missing/events/stream`);
    assert.equal(missingRun.status, 404);
    const missingDag = await fetch(`${server.baseUrl}/api/agent-dags/missing/events/stream`);
    assert.equal(missingDag.status, 404);

    const runController = new AbortController();
    const runResponse = await fetch(
      `${server.baseUrl}/api/agent-runs/run-1/events/stream?after_sequence=1`,
      { headers: { "last-event-id": "2" }, signal: runController.signal },
    );
    assert.equal(runResponse.status, 200);
    assert.equal(runResponse.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(runResponse.headers.get("cache-control"), "no-cache, no-transform");
    assert.equal(runResponse.headers.get("x-accel-buffering"), "no");
    const runReader = runResponse.body!.getReader();
    const runChunk = await runReader.read();
    const runText = new TextDecoder().decode(runChunk.value);
    assert.match(runText, /id: 3\nevent: agent\.event\n/u);
    assert.doesNotMatch(runText, /private chain of thought/u);
    assert.doesNotMatch(runText, /id: [12]\n/u);
    assert.equal(fixture.state().runSubscriberCount, 1);
    assert.equal(fixture.state().heartbeatInterval, 15_000);
    const heartbeatRead = runReader.read();
    fixture.heartbeatWrites[0]!();
    const heartbeatChunk = await heartbeatRead;
    assert.match(new TextDecoder().decode(heartbeatChunk.value), /event: heartbeat\ndata: .*"sequence":4/u);
    await closeStream(runController, runReader);
    await waitFor(() => fixture.state().runSubscriberCount === 0);
    assert.equal(fixture.state().runSubscriberCount, 0);

    const dagController = new AbortController();
    const dagResponse = await fetch(
      `${server.baseUrl}/api/agent-dags/dag-1/events/stream?after_sequence=1`,
      { headers: { "last-event-id": "2" }, signal: dagController.signal },
    );
    assert.equal(dagResponse.status, 200);
    const dagReader = dagResponse.body!.getReader();
    const dagChunk = await dagReader.read();
    const dagText = new TextDecoder().decode(dagChunk.value);
    assert.match(dagText, /id: 3\nevent: orchestration\.event\n/u);
    assert.doesNotMatch(dagText, /id: [12]\n/u);
    assert.equal(fixture.state().dagSubscriberCount, 1);
    await closeStream(dagController, dagReader);
    await waitFor(() => fixture.state().dagSubscriberCount === 0);
    assert.equal(fixture.state().dagSubscriberCount, 0);
    assert.equal(fixture.state().unsubscribed, 2);
    assert.equal(fixture.state().stoppedHeartbeats, 2);
  } finally {
    await server.close();
  }
});

for (const kind of ["run", "dag"] as const) {
  test(`${kind} stream drains 600 events, skips reads for ordered live delivery and repairs gaps`, async () => {
    const f = createDependencies();
    const events = kind === "run" ? f.agentRunEvents : f.agentDagEvents;
    const subscribers = kind === "run" ? f.runSubscribers : f.dagSubscribers;
    events.splice(0, events.length, ...Array.from({ length: 600 }, (_, i) => ({ sequence: i + 1, type: "agent.working" })));
    const server = await startRouteServer(f.dependencies);
    const abort = new AbortController();
    try {
      const response = await fetch(`${server.baseUrl}/api/agent-${kind === "run" ? "runs/run-1" : "dags/dag-1"}/events/stream`, { signal: abort.signal });
      const reader = response.body!.getReader();
      let text = "";
      const until = async (sequence: number) => {
        while (!text.includes(`id: ${sequence}\n`)) {
          const next = await reader.read();
          assert.equal(next.done, false);
          text += new TextDecoder().decode(next.value);
        }
      };
      await until(600);
      assert.equal((text.match(/^id:/gm) || []).length, 600);
      const before = f.reads();
      const live = { sequence: 601, type: "agent.reasoning.delta", payload: { text: "private hidden reasoning", progress: "Working" } };
      events.push(live);
      for (const callback of subscribers) callback(live);
      await until(601);
      assert.deepEqual(f.reads(), before);
      if (kind === "run") assert.doesNotMatch(text, /private hidden reasoning/);
      for (const callback of subscribers) callback(live);
      events.push({ sequence: 602, type: "tool.started" }, { sequence: 603, type: "tool.completed" });
      for (const callback of subscribers) callback(events.at(-1));
      await until(603);
      assert.deepEqual([...text.matchAll(/^id: (\d+)/gm)].map(match => Number(match[1])), Array.from({ length: 603 }, (_, i) => i + 1));
      await closeStream(abort, reader);
    } finally { abort.abort(); await server.close(); }
  });
}
