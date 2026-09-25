import assert from "node:assert/strict";
import test from "node:test";
import {
  missionProjectionOf,
  missionSnapshotOf,
  missionSpecContractOf,
  missionSpecOf,
  missionViewOf,
} from "../src/mission-projection-model.js";

const canonical = {
  mission_projection: {
    spec: { objective: "canonical objective" },
    view: { title: "Canonical mission", summary: "Canonical summary" },
  },
  mission_spec: { objective: "legacy objective" },
  mission_view: { title: "Legacy mission" },
};

test("Studio mission readers prefer canonical projection", () => {
  assert.deepEqual(missionProjectionOf(canonical), canonical.mission_projection);
  assert.equal(missionSpecOf(canonical)?.objective, "canonical objective");
  assert.equal(missionViewOf(canonical)?.title, "Canonical mission");
});

test("Studio mission readers expose snapshot and contract through the same boundary", () => {
  const source = {
    mission_projection: {
      spec: { objective: "canonical objective", executionContract: { status: "ready" } },
    },
    mission_snapshot: { workspace_contract_version: 2, missionTitle: "Mission snapshot" },
    mission_spec_contract: { executionContract: { status: "forming" } },
  };
  assert.equal(missionSnapshotOf(source)?.missionTitle, "Mission snapshot");
  assert.equal(missionSpecContractOf(source)?.executionContract?.status, "ready");
});

test("Studio mission readers keep legacy fallback in one boundary", () => {
  const legacy = {
    mission: {
      mission_spec: { objective: "nested objective" },
      mission_view: { title: "Nested mission" },
    },
  };
  assert.equal(missionProjectionOf(legacy), null);
  assert.equal(missionSpecOf(legacy)?.objective, "nested objective");
  assert.equal(missionViewOf(legacy)?.title, "Nested mission");
});

test("versioned workspace snapshot wins over unversioned legacy fields", () => {
  const source = {
    mission_snapshot: {
      workspace_contract_version: 2,
      spec: { objective: "versioned snapshot" },
    },
    mission_spec: { objective: "legacy objective" },
  };
  assert.equal(missionSpecOf(source)?.objective, "versioned snapshot");
});
