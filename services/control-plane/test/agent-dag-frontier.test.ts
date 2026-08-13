import assert from "node:assert/strict";
import test from "node:test";
import { computeFrontier, type FrontierNode } from "../src/agent-dag-frontier.js";

type Node = FrontierNode & { id: string; retryAt?: number };

const nodes: Node[] = [
  { id: "root", status: "completed" },
  { id: "selected", status: "queued" },
  { id: "unselected", status: "queued" },
  { id: "ordinary-failed-dependency", status: "queued" },
  { id: "retry-later", status: "queued", retryAt: 200 },
];

test("computeFrontier keeps unresolved routes queued, skips resolved unmet joins, and honours retry windows", () => {
  const frontier = computeFrontier({
    nodes,
    now: 100,
    routeState: (node) => node.id === "selected"
      ? { explicit: true, resolved: true, satisfied: true }
      : node.id === "unselected"
        ? { explicit: true, resolved: true, satisfied: false }
        : { explicit: false, resolved: false, satisfied: false },
    dependenciesResolved: (node) => node.id === "ordinary-failed-dependency",
    dependenciesSatisfied: (node) => node.id === "ordinary-failed-dependency" || node.id === "retry-later",
    retryNotBefore: (node) => node.retryAt || 0,
  });

  assert.deepEqual(frontier.dependencySkipped.map((node) => node.id), ["unselected"]);
  assert.deepEqual(frontier.candidates.map((node) => node.id), ["selected", "ordinary-failed-dependency", "retry-later"]);
  assert.deepEqual(frontier.waitingForRetry.map((node) => node.id), ["retry-later"]);
  assert.deepEqual(frontier.availableCandidates.map((node) => node.id), ["selected", "ordinary-failed-dependency"]);
});
