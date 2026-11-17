import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";

import express from "express";

import {
  registerSessionQueryRoutes,
  type SessionQueryRouteDependencies,
} from "../src/routes/session-query-routes.js";

type Filters = { projection: string | null };
type Summary = { session_id: string };
type Workspace = { session_id: string; include_conversation: boolean };
type Message = { message_id: string; reasoning?: string };

function dependencies(
  overrides: Partial<
    SessionQueryRouteDependencies<Filters, Summary, Workspace, Message>
  > = {},
): SessionQueryRouteDependencies<Filters, Summary, Workspace, Message> {
  return {
    getSingleParam(value) {
      if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : null;
      return typeof value === "string" && value ? value : null;
    },
    buildSessionListFilters(query) {
      return {
        projection: typeof query.projection === "string" ? query.projection : null,
      };
    },
    listSessionSummaries: () => [{ projection: "full" }],
    listCompactSessionSummaries: () => [{ projection: "compact" }],
    listTaskTreeSessionSummaries: () => [{ projection: "task_tree" }],
    getStorageRevision: () => 17,
    buildSessionSummary: (sessionId) => ({ session_id: sessionId }),
    resolveSessionWorkspaceRun: (_sessionId, runId) => runId === "run-linked",
    buildCachedSessionWorkspaceDetailResponse(
      sessionId,
      _runId,
      _session,
      includeConversation,
      storageRevision,
    ) {
      assert.equal(storageRevision, 17);
      return {
        workspace: {
          session_id: sessionId,
          include_conversation: includeConversation,
        },
        cacheStatus: "miss",
        timings: [{ name: "summary", duration_ms: 12.34 }],
      };
    },
    listSessionInterventions: () => [{ intervention_id: "int-1" }],
    listSessionDagPatches: () => [{ patch_id: "patch-1" }],
    getLatestTaskCheckpoint: () => ({ checkpoint_id: "checkpoint-1" }),
    getTaskCheckpointSessionAggregate: () => ({ total: 1 }),
    sessionExists: () => true,
    listSessionActionPage: (_sessionId, options) => ({ items: [{ action_id: "tool-1", limit: options.limit }], hasMore: false, nextBeforeActionId: "tool-1" }),
    listSessionMessagePage: () => ({
      items: [{ message_id: "m1", reasoning: "hidden" }],
      hasMore: true,
      nextBeforeMessageId: "m0",
    }),
    buildSessionThreadMessages: () => [
      { message_id: "m1" },
      { message_id: "m2" },
      { message_id: "m3" },
    ],
    stripMessageReasoningContent: ({ reasoning: _reasoning, ...message }) => message,
    ...overrides,
  };
}

async function startRouteServer(
  routeDependencies: SessionQueryRouteDependencies<Filters, Summary, Workspace, Message>,
) {
  const app = express();
  registerSessionQueryRoutes(app, routeDependencies);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

test("Session query routes select full, compact, and task-tree projections", async () => {
  const server = await startRouteServer(dependencies());
  try {
    const full = await fetch(`${server.baseUrl}/api/sessions`).then((response) => response.json());
    const compact = await fetch(
      `${server.baseUrl}/api/sessions?projection=compact`,
    ).then((response) => response.json());
    const taskTree = await fetch(
      `${server.baseUrl}/api/sessions?projection=task_tree`,
    ).then((response) => response.json());

    assert.equal(full.items[0].projection, "full");
    assert.equal(compact.items[0].projection, "compact");
    assert.equal(taskTree.items[0].projection, "task_tree");
    assert.equal(taskTree.filters.projection, "task_tree");
  } finally {
    await server.close();
  }
});

test("Session tool history uses bounded cursor pages without a full workspace projection", async () => {
  const calls: Array<{ beforeActionId: string; limit: number }> = [];
  const server = await startRouteServer(dependencies({
    sessionExists: (sessionId) => sessionId === "session-1",
    listSessionActionPage: (_sessionId, options) => {
      calls.push(options);
      return { items: [{ action_id: "tool-1" }], hasMore: true, nextBeforeActionId: "tool-1" };
    },
    buildCachedSessionWorkspaceDetailResponse: () => { throw new Error("Tool history must not materialize the workspace"); },
  }));
  try {
    const response = await fetch(`${server.baseUrl}/api/sessions/session-1/conversation-actions?limit=900&before=tool-2`);
    const page = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(calls[0], { beforeActionId: "tool-2", limit: 200 });
    assert.equal(page.has_more, true);
    assert.equal(page.next_before_action_id, "tool-1");
    await fetch(`${server.baseUrl}/api/sessions/session-1/conversation-actions?limit=0.5`);
    assert.equal(calls[1]?.limit, 1);
    assert.equal((await fetch(`${server.baseUrl}/api/sessions/missing/conversation-actions`)).status, 404);
    assert.equal(calls.length, 2);
  } finally {
    await server.close();
  }
});

test("Session detail route preserves run validation, cache headers, and bounded enrichments", async () => {
  const server = await startRouteServer(dependencies());
  try {
    const invalidRun = await fetch(
      `${server.baseUrl}/api/sessions/session-1?run_id=run-missing`,
    );
    assert.equal(invalidRun.status, 404);
    assert.equal((await invalidRun.json()).code, "run_not_found");

    const response = await fetch(
      `${server.baseUrl}/api/sessions/session-1?run_id=run-linked&include=summary`,
    );
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-my-mate-session-projection-cache"), "miss");
    assert.equal(response.headers.get("server-timing"), "summary;dur=12.3");
    assert.equal(body.session_id, "session-1");
    assert.equal(body.include_conversation, false);
    assert.equal(body.interventions[0].intervention_id, "int-1");
    assert.equal(body.dag_patches[0].patch_id, "patch-1");
    assert.equal(body.task_checkpoint.checkpoint_id, "checkpoint-1");
    assert.equal(body.task_checkpoint_session_aggregate.total, 1);
  } finally {
    await server.close();
  }
});

test("Session message routes retain recent-window and cursor pagination contracts", async () => {
  const server = await startRouteServer(dependencies());
  try {
    const recentResponse = await fetch(
      `${server.baseUrl}/api/sessions/session-1/messages?limit=2`,
    );
    const recent = await recentResponse.json();
    assert.deepEqual(recent.items.map((item: Message) => item.message_id), ["m2", "m3"]);
    assert.equal(recent.total, null);
    assert.equal(recent.has_more, true);
    assert.equal(recent.next_before_message_id, "m2");

    const cursorResponse = await fetch(
      `${server.baseUrl}/api/sessions/session-1/messages?before=m2&limit=1`,
    );
    const cursor = await cursorResponse.json();
    assert.deepEqual(cursor.items, [{ message_id: "m1" }]);
    assert.equal(cursor.total, null);
    assert.equal(cursor.truncated, true);
    assert.equal(cursor.has_more, true);
    assert.equal(cursor.next_before_message_id, "m0");
  } finally {
    await server.close();
  }
});

test("filtered recent windows probe older persisted messages instead of reporting the history exhausted", async () => {
  const probes: Array<{ beforeMessageId: string; limit: number }> = [];
  const server = await startRouteServer(dependencies({
    buildSessionThreadMessages: () => [{ message_id: "visible-2" }, { message_id: "visible-3" }],
    listSessionMessagePage: (_sessionId, options) => {
      probes.push(options);
      return { items: [{ message_id: "visible-1" }], hasMore: false, nextBeforeMessageId: "visible-1" };
    },
  }));
  try {
    const page = await fetch(`${server.baseUrl}/api/sessions/session-1/messages?limit=2`).then(response => response.json());
    assert.equal(page.has_more, true);
    assert.equal(page.truncated, true);
    assert.equal(page.total, null);
    assert.equal(page.next_before_message_id, "visible-2");
    assert.deepEqual(probes, [{ beforeMessageId: "visible-2", limit: 1 }]);
  } finally {
    await server.close();
  }
});

test("an exhausted recent window reports its true count", async () => {
  const server = await startRouteServer(dependencies({
    buildSessionThreadMessages: () => [{ message_id: "oldest" }],
    listSessionMessagePage: () => ({ items: [], hasMore: false, nextBeforeMessageId: null }),
  }));
  try {
    const page = await fetch(`${server.baseUrl}/api/sessions/session-1/messages?limit=2`).then(response => response.json());
    assert.equal(page.has_more, false);
    assert.equal(page.total, 1);
    assert.equal(page.next_before_message_id, "oldest");
  } finally {
    await server.close();
  }
});
