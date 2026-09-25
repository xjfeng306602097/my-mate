import test from "node:test";
import assert from "node:assert/strict";
import { missionProjectionOf, missionSpecOf, missionViewOf } from "../lib/mission-projection";
import type { MissionSpecContract, MissionSpecSummary } from "../lib/types";

const view = {
  title: "Canonical mission",
  summary: "Projection summary",
  statusLabel: "Working",
  statusTone: "warn" as const,
  nextActionLabel: "Review",
  nextActionDetail: "Review the draft",
  routeLabel: "v2 / primary",
  workLabel: "1 live / 2 total",
  checkpointLabel: "0/1",
  updatedLabel: "Just now",
};

const spec: MissionSpecContract = {
  specId: "spec-1",
  missionId: "mission-1",
  sessionId: "session-1",
  schemaVersion: 1 as const,
  title: "Canonical mission",
  status: "running" as const,
  objective: "Ship the mission",
  sourceBrief: null,
  constraints: [],
  requestedOutputs: [],
  openQuestions: [],
  decisionFocus: null,
  route: {
    activeRevision: null,
    activeOption: null,
    latestRevision: null,
    confirmedRevision: null,
    confirmedOption: null,
    selectedTemplateId: null,
    selectedTemplateName: null,
    alternativeAvailable: false,
    stale: false,
    staleReason: null,
  },
  pipelineSummary: { total: 0, ready: 0, active: 0, blocked: 0, completed: 0, primaryAgentLabels: [] },
  checkpointSummary: { total: 0, completed: 0, active: 0, pending: 0, labels: [] },
  revisionLineage: { sourceRevision: null, sourceOption: null, latestRevision: null, confirmedRevision: null, confirmedOption: null },
  activeRunId: null,
  latestMessageId: null,
  latestUserMessageId: null,
  latestPlanMessageId: null,
  createdAt: "2026-08-30T00:00:00.000Z",
  updatedAt: "2026-08-30T00:00:00.000Z",
};

const legacySpec: MissionSpecSummary = {
  objective: "legacy",
  sourceBrief: null,
  constraints: [],
  requestedOutputs: [],
  openQuestions: [],
  decisionFocus: null,
  route: spec.route,
  pipelineSummary: spec.pipelineSummary,
  checkpointSummary: spec.checkpointSummary,
  revisionLineage: spec.revisionLineage,
};

test("mission projection readers prefer the canonical projection", () => {
  const source = {
    mission_projection: { spec, view },
    mission_spec: { ...legacySpec, objective: "legacy" },
    mission_view: { ...view, title: "legacy" },
  };

  assert.deepEqual(missionProjectionOf(source), { spec, view });
  assert.equal(missionSpecOf(source), spec);
  assert.equal(missionViewOf(source), view);
});

test("mission projection readers centralize legacy nested fallbacks", () => {
  const source = {
    mission: {
      mission_spec: { ...legacySpec, objective: "nested legacy" },
      mission_view: { ...view, title: "nested legacy" },
    },
  };

  assert.equal(missionProjectionOf(source), null);
  assert.equal(missionSpecOf(source)?.objective, "nested legacy");
  assert.equal(missionViewOf(source)?.title, "nested legacy");
});
