// Records left behind by the E2E and resilience scripts when they ran against
// an everyday Desktop. Studio hides them by default and can archive them in
// one step. Nothing here deletes a record: connections and Agents are
// disabled (both can be turned back on), and Workflows are archived.

const FIXTURE_CONNECTION_PREFIXES = ["desktop-resilience-", "e2e-mock-"];
const FIXTURE_AGENT_PREFIXES = ["desktop-resilience-agent-", "e2e-"];
const FIXTURE_TEMPLATE_PATTERN = /^(desktop-dag-e2e|production-incident-response)-\d{10,}/u;

function hasFixtureMarker(metadata) {
  if (!metadata || typeof metadata !== "object") return false;
  return Boolean(metadata.test_fixture) || metadata.deterministic_mock === true;
}

function startsWithAny(value, prefixes) {
  const text = String(value || "");
  return prefixes.some((prefix) => text.startsWith(prefix));
}

export function isTestFixtureConnection(connection) {
  if (!connection) return false;
  return hasFixtureMarker(connection.metadata) || startsWithAny(connection.connection_id, FIXTURE_CONNECTION_PREFIXES);
}

export function isTestFixtureAgent(agent) {
  if (!agent) return false;
  return hasFixtureMarker(agent.metadata)
    || startsWithAny(agent.agent_id, FIXTURE_AGENT_PREFIXES)
    || /^E2E\b/u.test(String(agent.name || ""));
}

export function isTestFixtureTemplate(template) {
  if (!template) return false;
  if (hasFixtureMarker(template.metadata)) return true;
  return template.metadata?.domain === "demo" && FIXTURE_TEMPLATE_PATTERN.test(String(template.template_id || ""));
}

export function summarizeTestFixtures({ connections = [], agents = [], templates = [] } = {}) {
  return {
    connections: connections.filter(isTestFixtureConnection),
    agents: agents.filter(isTestFixtureAgent),
    templates: templates.filter(isTestFixtureTemplate),
  };
}

export function testFixtureCount(summary) {
  return summary.connections.length + summary.agents.length + summary.templates.length;
}

/**
 * The requests that take every still-usable test record out of use. A record
 * that is already disabled or archived is left alone, so running it twice is a
 * no-op.
 */
export function testFixtureArchivePlan(summary) {
  const connections = summary.connections
    .filter((connection) => connection.status !== "disabled")
    .map((connection) => ({
      kind: "connection",
      id: connection.connection_id,
      label: connection.name || connection.connection_id,
      path: `/api/registry/provider-connections/${encodeURIComponent(connection.connection_id)}/disable`,
    }));
  const agents = summary.agents
    .filter((agent) => agent.status === "active")
    .map((agent) => ({
      kind: "agent",
      id: agent.agent_id,
      label: agent.name || agent.agent_id,
      path: `/api/agents/${encodeURIComponent(agent.agent_id)}/disable`,
    }));
  const templates = summary.templates
    .filter((template) => template.status !== "archived")
    .map((template) => ({
      kind: "workflow",
      id: template.template_id,
      label: template.name || template.template_id,
      path: `/api/templates/${encodeURIComponent(template.template_id)}/archive`,
    }));
  return [...connections, ...agents, ...templates];
}

// Workflow versions share one family; people count Workflows, not versions.
function workflowFamilyCount(templates) {
  return new Set(templates.map((template) => template.metadata?.versioning?.family_id || template.template_id || template.id)).size;
}

export function describeTestFixtureSummary(summary) {
  const parts = [
    [summary.connections.length, "model connection", "model connections"],
    [summary.agents.length, "Agent", "Agents"],
    [workflowFamilyCount(summary.templates), "Workflow", "Workflows"],
  ].filter(([count]) => count > 0).map(([count, one, many]) => `${count} ${count === 1 ? one : many}`);
  return parts.join(", ");
}
