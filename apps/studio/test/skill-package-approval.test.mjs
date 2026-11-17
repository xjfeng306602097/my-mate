import assert from "node:assert/strict";
import test from "node:test";

import { createAppRenderHarness, indexAppFunctions } from "./helpers/app-render-harness.mjs";

const appFunctions = [...indexAppFunctions().keys()];

function skillScan(overrides = {}) {
  return {
    source_path: "C:/packages/skill-a",
    package_digest: "digest-a",
    file_count: 2,
    total_bytes: 128,
    signature: "not_configured",
    installable: true,
    permission_delta: { requires_review: true },
    ...overrides,
  };
}

function boundSkillScan(sourcePath, sourceId = "", overrides = {}) {
  return {
    ...skillScan(overrides),
    scanned_source_path: sourcePath,
    scanned_source_id: sourceId,
  };
}

function handlerHarness(functions, state, globals = {}) {
  const keep = new Set(functions);
  return createAppRenderHarness({
    functions,
    exclude: appFunctions.filter((name) => !keep.has(name)),
    state,
    globals: { render() {}, loadRegistry: async () => {}, ...globals },
  });
}

test("changing the Studio package path clears its scan immediately", () => {
  const scanElement = { hidden: false, classList: { contains: (name) => name === "skill-scan-result" } };
  const state = { setup: { open: false }, skillHost: { sourcePath: "C:/packages/skill-a", scan: boundSkillScan("C:/packages/skill-a") } };
  const { fns } = handlerHarness(["handleChange"], state);

  fns.handleChange({
    value: "C:/packages/skill-b",
    dataset: { field: "skillHost.sourcePath" },
    closest: () => ({ nextElementSibling: scanElement }),
  });

  assert.equal(state.skillHost.sourcePath, "C:/packages/skill-b");
  assert.equal(state.skillHost.scan, null);
  assert.equal(scanElement.hidden, true);
});

test("Studio approves only the unchanged scan and clears it after installation", async () => {
  const sourcePath = "C:/packages/skill-a";
  const requests = [];
  const state = { skillHost: { sourcePath, scan: boundSkillScan(sourcePath), loading: false }, error: null, notice: null };
  const { fns } = handlerHarness(
    ["installSkillPackage", "scanSkillPackageForInstall", "skillPackageScanMatches"],
    state,
    {
      request: async (url, options) => {
        requests.push({ url, body: JSON.parse(options.body) });
        if (url.endsWith("/scan")) return skillScan();
        return { item: { skill_id: "skill-a", name: "Skill A", version: "1.0.0" } };
      },
    },
  );

  await fns.installSkillPackage();

  assert.deepEqual(requests.map((request) => request.url), ["/api/skill-host/marketplace/scan", "/api/skill-host/install"]);
  assert.equal(requests[1].body.approve_permission_delta, true);
  assert.equal(state.skillHost.sourcePath, "");
  assert.equal(state.skillHost.scan, null);
});

test("a changed package digest replaces the scan and cannot reuse approval", async () => {
  const sourcePath = "C:/packages/skill-a";
  const requests = [];
  const state = { skillHost: { sourcePath, scan: boundSkillScan(sourcePath), loading: false }, error: null, notice: null };
  const { fns } = handlerHarness(
    ["installSkillPackage", "scanSkillPackageForInstall", "skillPackageScanMatches"],
    state,
    {
      request: async (url, options) => {
        requests.push({ url, body: JSON.parse(options.body) });
        return skillScan({ package_digest: "digest-b" });
      },
    },
  );

  await fns.installSkillPackage();

  assert.deepEqual(requests.map((request) => request.url), ["/api/skill-host/marketplace/scan"]);
  assert.equal(state.skillHost.scan.package_digest, "digest-b");
  assert.equal(state.notice, "Package changed. Review the new scan before installing.");
});

test("Agent SkillHub cannot approve a scan from another path or source", async () => {
  const requests = [];
  const state = {
    agentOrchestration: {
      agentSkillHubPath: "C:/packages/skill-b",
      agentSkillHubSourceId: "source-b",
      agentSkillHubScan: boundSkillScan("C:/packages/skill-a", "source-a"),
      agentSkillHubLoading: false,
      agentSkillHubError: null,
      agentDraft: { lockedSkills: [], capabilityPreset: "custom" },
    },
    notice: null,
  };
  const { fns } = handlerHarness(
    ["loadAgentSkillHubPackage", "scanSkillPackageForInstall", "skillPackageScanMatches"],
    state,
    {
      request: async (url, options) => {
        requests.push({ url, body: JSON.parse(options.body) });
        return skillScan({ source_path: "C:/packages/skill-b" });
      },
      AGENT_SKILL_PAGE_SIZE: 25,
      markAgentDraftDirty() {},
    },
  );

  await fns.loadAgentSkillHubPackage();

  assert.deepEqual(requests.map((request) => request.url), ["/api/skill-host/marketplace/scan"]);
  assert.equal(state.agentOrchestration.agentSkillHubScan.scanned_source_path, "C:/packages/skill-b");
  assert.equal(state.agentOrchestration.agentSkillHubScan.scanned_source_id, "source-b");
  assert.equal(state.agentOrchestration.agentSkillHubError, "Package changed. Review the new scan before loading.");
});
