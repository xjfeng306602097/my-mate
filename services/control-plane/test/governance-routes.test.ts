import assert from "node:assert/strict";
import test from "node:test";
import { registerGovernanceRoutes } from "../src/routes/governance-routes.js";
import type { Express, Request, Response } from "express";

type HarnessRequest = { body?: unknown; params?: Record<string, string | undefined> };
type Handler = (req: HarnessRequest, res: Pick<Response, "status" | "json">) => unknown;

function harness() {
  const routes = new Map<string, Handler>();
  const app = {
    get(path: string, handler: Handler) { routes.set(`GET ${path}`, handler); },
    post(path: string, handler: Handler) { routes.set(`POST ${path}`, handler); },
  } as Express;
  return { app, routes };
}

function response() {
  const result: { status?: number; body?: unknown } = {};
  const res = {
    status(code: number) { result.status = code; return res; },
    json(body: unknown) { result.body = body; return res; },
  } as Pick<Response, "status" | "json">;
  return { res, result };
}

function dependencies() {
  return {
    getSingleParam: (value: unknown) => typeof value === "string" ? value : null,
    isPlainObject: (value: unknown) => Boolean(value && typeof value === "object" && !Array.isArray(value)),
  };
}

test("governance registration exposes the complete policy and change lifecycle", () => {
  const { app, routes } = harness();
  registerGovernanceRoutes(app, dependencies());
  assert.deepEqual([...routes.keys()], [
    "GET /api/governance/policy",
    "POST /api/governance/policy",
    "GET /api/governance/changes",
    "POST /api/governance/changes",
    "GET /api/governance/changes/:changeId",
    "POST /api/governance/changes/:changeId/approve",
    "POST /api/governance/changes/:changeId/reject",
    "POST /api/governance/changes/:changeId/apply",
  ]);
});

test("governance mutation handlers fail closed for malformed or missing identifiers", () => {
  const { app, routes } = harness();
  registerGovernanceRoutes(app, dependencies());

  const create = response();
  routes.get("POST /api/governance/changes")!({ body: { action: "x", resource_id: "r" } }, create.res);
  assert.equal(create.result.status, 400);
  assert.deepEqual(create.result.body, {
    code: "invalid_request",
    message: "action, resource_id, and reason are required; payload must be an object.",
  });

  for (const route of [
    "GET /api/governance/changes/:changeId",
    "POST /api/governance/changes/:changeId/approve",
    "POST /api/governance/changes/:changeId/reject",
    "POST /api/governance/changes/:changeId/apply",
  ]) {
    const result = response();
    routes.get(route)!({ params: {} }, result.res);
    assert.equal(result.result.status, 400, route);
    assert.deepEqual(result.result.body, { code: "invalid_request", message: "changeId is required." });
  }
});
