// docs/146 U-26: Settings stands on its own, Advanced is five destinations,
// and records left by E2E runs are hidden and can be archived (never deleted).
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { createAppRenderHarness, createStudioState, readAppSource } from "./helpers/app-render-harness.mjs";
import * as fixtures from "../src/test-fixture-model.js";
import { assertIsolatedDesktopTarget } from "../scripts/desktop-e2e-endpoints.mjs";

const read = (relative) => fs.readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");

// Shapes taken from a real Desktop that ran the E2E scripts against itself.
const connections = [
  { connection_id: "deepseek", name: "Deepseek", status: "active", metadata: {} },
  { connection_id: "opencode-go-chat", name: "OpenCode Go", status: "active", metadata: {} },
  { connection_id: "desktop-resilience-2026-09-24t03-24-06-123z", name: "Desktop resilience local Provider", status: "active", metadata: { test_fixture: "desktop-conversation-resilience-e2e" } },
  { connection_id: "e2e-mock-kimi-k3", name: "E2E Mock Kimi3", status: "disabled", metadata: { deterministic_mock: true } },
];
const agents = [
  { agent_id: "default-agent", name: "My Mate Agent", status: "active", metadata: { migrated_from: "connection" } },
  { agent_id: "web-research-deepseek-flash", name: "Web Research · DeepSeek Flash", status: "active", metadata: {} },
  { agent_id: "desktop-resilience-agent-2026-09-24t03-24-06-123z", name: "Desktop resilience local Agent", status: "active", metadata: { test_fixture: "settings-acceptance" } },
  { agent_id: "e2e-dsfl-backend", name: "E2E DeepSeek Backend Engineer", status: "active", metadata: { test_fixture: "settings-acceptance" } },
  { agent_id: "ops-runner", name: "E2E Operations Specialist", status: "active", metadata: { test_fixture: "settings-acceptance" } },
  { agent_id: "release-approver", name: "E2E Release Reviewer", status: "disabled", metadata: { test_fixture: "settings-acceptance" } },
];
const templates = [
  { template_id: "customer-triage", name: "Customer triage", status: "published", metadata: { domain: "demo" } },
  { template_id: "production-incident-response-1790219602380", name: "Production Incident Response 1790219602380", status: "published", metadata: { domain: "demo", test_fixture: "settings-acceptance" } },
  { template_id: "desktop-dag-e2e-1788231528876", name: "Desktop DAG E2E 1788231528876", status: "archived", metadata: { domain: "demo", test_fixture: "settings-acceptance", versioning: { family_id: "desktop-dag-e2e-1788231528876" } } },
  { template_id: "desktop-dag-e2e-1788231528876-v2", name: "Desktop DAG E2E 1788231528876", status: "published", metadata: { domain: "demo", test_fixture: "settings-acceptance", versioning: { family_id: "desktop-dag-e2e-1788231528876" } } },
];

test("E2E records are recognised and the user's own records are not", () => {
  const summary = fixtures.summarizeTestFixtures({ connections, agents, templates });
  assert.deepEqual(summary.connections.map((item) => item.connection_id), ["desktop-resilience-2026-09-24t03-24-06-123z", "e2e-mock-kimi-k3"]);
  assert.deepEqual(summary.agents.map((item) => item.agent_id), ["desktop-resilience-agent-2026-09-24t03-24-06-123z", "e2e-dsfl-backend", "ops-runner", "release-approver"]);
  assert.deepEqual(summary.templates.map((item) => item.template_id), ["production-incident-response-1790219602380", "desktop-dag-e2e-1788231528876", "desktop-dag-e2e-1788231528876-v2"]);
  assert.equal(fixtures.isTestFixtureAgent({ agent_id: "research", name: "Research", metadata: { test_fixture: "multi-agent" } }), true);
  // Versions of one Workflow count once.
  assert.equal(fixtures.describeTestFixtureSummary(summary), "2 model connections, 4 Agents, 2 Workflows");
});

test("names and ID prefixes alone never hide or archive user records", () => {
  for (const metadata of [{}, { test_fixture: false }, { test_fixture: "false" }, { test_fixture: {} }]) {
    const summary = fixtures.summarizeTestFixtures({
      agents: [{ agent_id: "e2e-quality", name: "E2E Operations Specialist", status: "active", metadata }],
      connections: [{ connection_id: "e2e-mock-production", status: "active", metadata }],
      templates: [{ template_id: "production-incident-response-1790219602380", status: "published", metadata: { domain: "demo", ...metadata } }],
    });
    assert.equal(fixtures.testFixtureCount(summary), 0);
    assert.deepEqual(fixtures.testFixtureArchivePlan(summary), []);
  }
});

test("archiving disables or archives only what is still usable, and deletes nothing", () => {
  const plan = fixtures.testFixtureArchivePlan(fixtures.summarizeTestFixtures({ connections, agents, templates }));
  assert.deepEqual(plan.map((item) => item.path), [
    "/api/registry/provider-connections/desktop-resilience-2026-09-24t03-24-06-123z/disable",
    "/api/agents/desktop-resilience-agent-2026-09-24t03-24-06-123z/disable",
    "/api/agents/e2e-dsfl-backend/disable",
    "/api/agents/ops-runner/disable",
    "/api/templates/production-incident-response-1790219602380/archive",
    "/api/templates/desktop-dag-e2e-1788231528876-v2/archive",
  ]);
  assert.ok(plan.every((item) => !/delete/iu.test(item.path)));
  const afterwards = fixtures.summarizeTestFixtures({
    connections: connections.map((item) => ({ ...item, status: "disabled" })),
    agents: agents.map((item) => ({ ...item, status: "disabled" })),
    templates: templates.map((item) => ({ ...item, status: "archived" })),
  });
  assert.deepEqual(fixtures.testFixtureArchivePlan(afterwards), [], "a second run changes nothing");
});

function navHarness(activeNav) {
  const state = createStudioState({ activeNav, agentOrchestration: { dags: [] } });
  return createAppRenderHarness({
    functions: ["renderDesktopNav", "renderDesktopSidebarContent", "navigationTabForNav"],
    exclude: ["renderOrchestratorSidebarContent", "renderSessionInventoryControls", "renderMissionList", "renderSessionList", "renderTemplateList", "getInboxOpenCount"],
    globals: { getInboxOpenCount: () => 0, ADVANCED_NAV_IDS: new Set(["agents", "library", "templates", "dashboard", "memory", "registry", "operations", "missions", "sessions"]) },
    state,
  }).fns;
}

test("Settings stays outside Advanced, and Advanced lists five destinations", () => {
  const onSettings = navHarness("settings");
  const settingsNav = onSettings.renderDesktopNav();
  assert.doesNotMatch(settingsNav, /id="nav-panel-advanced"/u, "Settings no longer opens the Advanced list");
  assert.doesNotMatch(settingsNav, /class="desktop-nav-tab selected"/u, "no tab claims the Settings page");
  assert.equal(onSettings.renderDesktopSidebarContent(), "", "no Readiness card repeats the Settings page");

  const onDashboard = navHarness("dashboard").renderDesktopNav();
  const labels = [...onDashboard.matchAll(/data-nav="([a-z]+)">\s*<strong>([^<]+)<\/strong>/gu)].map((match) => `${match[1]}:${match[2]}`);
  assert.deepEqual(labels, ["agents:Agents", "library:Workflows", "memory:Memory", "registry:Provider & Skills", "operations:System"]);
  assert.match(onDashboard, /desktop-nav-item selected" data-action="switch-nav" data-nav="operations"/u, "Activity is part of System");
  assert.doesNotMatch(onDashboard, /Legacy records|Mission records|Runtime dashboard|Workflow editor/u);
  assert.match(navHarness("templates").renderDesktopNav(), /desktop-nav-item selected" data-action="switch-nav" data-nav="library"/u, "the editor is part of Workflows");
});

test("Advanced pages drop the Mission rail, the Sync Missions header, and the Governance tab", () => {
  const source = readAppSource();
  assert.match(source, /state\.activeNav === "missions" \|\| state\.activeNav === "sessions" \? renderDesktopRail\(\) : ""\}/u);
  assert.match(source, /state\.activeNav === "settings" \|\| state\.activeNav === "registry" \|\| state\.activeNav === "dashboard" \|\| state\.activeNav === "operations"\s*\? ""/u);
  assert.doesNotMatch(source, /Registry Workspace|Run setup<\/button>|"Unified Dashboard"/u);
  assert.doesNotMatch(source, /\["governance", "Governance"/u);
  const settingsSource = read("src/settings-panel-view.js");
  assert.match(settingsSource, /<summary><span>Change governance<\/span>[\s\S]{0,200}renderGovernancePanel\(true\)/u);
  assert.match(settingsSource, /<summary><span>Team and security<\/span>/u);
  assert.match(read("src/skill-manager-view.js"), /<summary><span>Legacy Skill Registry<\/span>/u);
  assert.match(read("src/memory-workspace-view.js"), /<summary>Diagnostics and history<\/summary>/u);
});

function testDataHarness(overrides = {}) {
  const state = createStudioState({
    providerConnections: connections,
    agentDefinitions: agents,
    templates,
    ui: { showTestData: false, testDataArchive: { confirming: false, running: false, done: 0, total: 0, failed: [] }, ...overrides },
  });
  return createAppRenderHarness({
    functions: ["renderTestDataPanel", "renderProviderConnectionManager", "renderHiddenTestRecordsNote", "visibleProviderConnections"],
    exclude: ["providerRuntimeLabel"],
    globals: { ...fixtures, providerRuntimeLabel: () => "OpenAI Codex" },
    state,
  }).fns;
}

test("test records are hidden from lists until asked for, with a two-step archive", () => {
  const hidden = testDataHarness();
  const list = hidden.renderProviderConnectionManager();
  assert.match(list, /2 connection\(s\)/u);
  assert.match(list, /2 test connections hidden\./u);
  assert.doesNotMatch(list, /Desktop resilience local Provider/u);
  const panel = hidden.renderTestDataPanel();
  assert.match(panel, /E2E and resilience runs left 2 model connections, 4 Agents, 2 Workflows\. They are hidden from lists and pickers\./u);
  assert.match(panel, /data-action="confirm-test-data-archive">Archive test data/u);
  assert.doesNotMatch(panel, /data-action="archive-test-data"/u, "the first click only previews");

  const confirming = testDataHarness({ testDataArchive: { confirming: true, running: false, done: 0, total: 0, failed: [], plan: fixtures.testFixtureArchivePlan(fixtures.summarizeTestFixtures({ connections, agents, templates })) } }).renderTestDataPanel();
  assert.match(confirming, /This disables 1 model connection, 3 Agents and archives 2 Workflows so Tasks cannot pick them\. Nothing is deleted\./u);
  assert.match(confirming, /data-action="archive-test-data">Archive now/u);
  assert.match(confirming, /<code>ops-runner<\/code>/u, "confirmation identifies the exact records");

  const shown = testDataHarness({ showTestData: true }).renderProviderConnectionManager();
  assert.match(shown, /Desktop resilience local Provider/u);
  assert.doesNotMatch(shown, /test connections hidden/u);
});

test("archive executes only the reviewed records, once, in their owning workspace", async () => {
  const state = createStudioState({
    providerConnections: connections, agentDefinitions: agents, templates,
    security: { workspaceId: "workspace-a" },
    ui: { testDataArchive: { confirming: true, workspaceId: "workspace-a", running: false, failed: [], plan: fixtures.testFixtureArchivePlan(fixtures.summarizeTestFixtures({ connections, agents, templates })) } },
  });
  const calls = [];
  const { fns } = createAppRenderHarness({ functions: ["archiveTestData"], state,
    exclude: ["request", "render", "loadRegistry", "loadTemplates", "isGovernedAction"],
    globals: { ...fixtures, render: () => {}, isGovernedAction: () => false, loadRegistry: async () => {}, loadTemplates: async () => {},
      request: async (path) => { calls.push(path); if (calls.length === 1) state.security.workspaceId = "workspace-b"; },
    },
  });
  await fns.archiveTestData();
  assert.equal(calls.length, 1, "a workspace switch stops the remaining mutations");
  state.security.workspaceId = "workspace-a";
  await fns.archiveTestData();
  assert.equal(calls.length, 1, "a finished or unconfirmed archive cannot be repeated");
});

test("archive cannot add newly discovered records after confirmation or bypass governance", async () => {
  const plan = fixtures.testFixtureArchivePlan(fixtures.summarizeTestFixtures({ agents }));
  const state = createStudioState({ providerConnections: [], agentDefinitions: agents, templates: [], security: { workspaceId: "a" },
    ui: { testDataArchive: { confirming: true, running: false, workspaceId: "a", plan, failed: [] } },
  });
  let governed = true;
  const calls = [];
  const { fns } = createAppRenderHarness({ functions: ["archiveTestData"], state,
    exclude: ["request", "render", "loadRegistry", "loadTemplates", "isGovernedAction"],
    globals: { ...fixtures, render: () => {}, isGovernedAction: () => governed, loadRegistry: async () => {}, loadTemplates: async () => {}, request: async (path) => { calls.push(path); } },
  });
  await fns.archiveTestData();
  assert.equal(calls.length, 0);
  assert.match(state.error, /approval flow/u);
  governed = false;
  state.ui.testDataArchive.confirming = true;
  state.agentDefinitions = [...agents, { agent_id: "new-fixture", status: "active", metadata: { test_fixture: true } }];
  await fns.archiveTestData();
  assert.deepEqual(calls, plan.map((item) => item.path));
});

test("E2E scripts that create records refuse the everyday Desktop unless told otherwise", () => {
  assert.throws(() => assertIsolatedDesktopTarget({}), /isolated Desktop[\s\S]*MY_MATE_E2E_ALLOW_PRIMARY_DESKTOP=1/u);
  assert.deepEqual(assertIsolatedDesktopTarget({ MY_MATE_DESKTOP_PORT_BASE: "17000" }), { portBase: 17000, primary: false });
  assert.deepEqual(assertIsolatedDesktopTarget({ MY_MATE_E2E_ALLOW_PRIMARY_DESKTOP: "1" }), { portBase: 6372, primary: true });
  for (const script of ["scripts/desktop-conversation-resilience-e2e.mjs", "scripts/desktop-workflow-e2e.mjs"]) {
    assert.match(read(script), /assertIsolatedDesktopTarget\(\);/u, script);
  }
  assert.match(read("scripts/desktop-conversation-resilience-e2e.mjs"), /name: "Desktop resilience local Agent",[\s\S]{0,200}metadata: \{ test_fixture: "desktop-conversation-resilience-e2e" \}/u);
});

test("Settings layout fixes load before the calm foundation and award experience layer", () => {
  const html = read("index.html");
  const links = [...html.matchAll(/href="\/src\/([^"?]+)\?/gu)].map((match) => match[1]);
  assert.deepEqual(links.slice(-3), ["styles/settings-surfaces.css", "styles/theme-calm.css", "styles/award-ui.css"]);
  const css = read("src/styles/settings-surfaces.css");
  assert.match(css, /input:where\(\[type="checkbox"\], \[type="radio"\]\) \{\s*width: auto;/u, "checkboxes are no longer 100% wide");
  assert.match(css, /\.memory-filter-row select \{\s*width: auto;/u);
  assert.match(css, /\.agent-library-blocker > button \{\s*grid-column: 1 \/ -1;/u);
});
