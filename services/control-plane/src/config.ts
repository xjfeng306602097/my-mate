import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/g, "");
}

function resolveServiceRoot(currentDir: string): string {
  const parent = path.dirname(currentDir);
  if (path.basename(currentDir) === "src" && path.basename(parent) === "dist") {
    return path.dirname(parent);
  }
  return parent;
}

export const SERVICE_ROOT = resolveServiceRoot(__dirname);
export const REPO_ROOT = path.resolve(SERVICE_ROOT, "..", "..");

function readRuntimeWorkerReleaseVersion(): string {
  try {
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "services", "runtime-worker", "package.json"), "utf-8"),
    ) as { version?: unknown };
    if (typeof packageJson.version === "string" && packageJson.version.trim()) {
      return packageJson.version.trim();
    }
  } catch {
    // Packaged deployments can provide the release version explicitly.
  }
  return "0.1.0";
}

function resolveDataDir(): string {
  return process.env.MY_MATE_DATA_DIR || path.join(SERVICE_ROOT, "data");
}

export let DATA_DIR = resolveDataDir();
export let RUNS_DIR = path.join(DATA_DIR, "runs");
export let EVENTS_DIR = path.join(DATA_DIR, "events");
export let TEMPLATES_DIR = path.join(DATA_DIR, "templates");
export let RUN_PLANS_DIR = path.join(DATA_DIR, "run-plans");
export let NODE_RUNS_DIR = path.join(DATA_DIR, "node-runs");
export let ARTIFACTS_DIR = path.join(DATA_DIR, "artifacts");
export let APPROVALS_DIR = path.join(DATA_DIR, "approvals");
export let HUMAN_INPUTS_DIR = path.join(DATA_DIR, "human-inputs");
export let RUNTIME_HUMAN_GATES_DIR = path.join(DATA_DIR, "runtime-human-gates");
export let ORCHESTRATOR_PROFILES_DIR = path.join(DATA_DIR, "orchestrator-profiles");
export let AGENT_PROFILES_DIR = path.join(DATA_DIR, "agent-profiles");
export let PROVIDER_DEFINITIONS_DIR = path.join(DATA_DIR, "provider-definitions");
export let MODEL_DEPLOYMENTS_DIR = path.join(DATA_DIR, "model-deployments");
export let AGENT_DEFINITIONS_DIR = path.join(DATA_DIR, "agent-definitions");
export let AGENT_VERSIONS_DIR = path.join(DATA_DIR, "agent-versions");
export let AGENT_BINDING_SNAPSHOTS_DIR = path.join(DATA_DIR, "agent-binding-snapshots");
export let AGENT_RUNS_DIR = path.join(DATA_DIR, "agent-runs");
export let AGENT_RUN_EVENTS_DIR = path.join(DATA_DIR, "agent-run-events");
export let AGENT_TEAMS_DIR = path.join(DATA_DIR, "agent-teams");
export let AGENT_TASKS_DIR = path.join(DATA_DIR, "agent-tasks");
export let AGENT_RESULTS_DIR = path.join(DATA_DIR, "agent-results");
export let AGENT_MESSAGES_DIR = path.join(DATA_DIR, "agent-messages");
export let AGENT_DAGS_DIR = path.join(DATA_DIR, "agent-dags");
export let AGENT_DAG_GATES_DIR = path.join(DATA_DIR, "agent-dag-gates");
export let AGENT_DAG_LEASES_DIR = path.join(DATA_DIR, "agent-dag-leases");
/** Durable cross-scheduler workflow authority claims.  This is deliberately
 * separate from DAG/node execution leases: a claim fences business
 * orchestration against the legacy RuntimeEngine for the same workflow. */
export let WORKFLOW_AUTHORITY_CLAIMS_DIR = path.join(DATA_DIR, "workflow-authority-claims");
export let AGENT_DAG_EVENTS_DIR = path.join(DATA_DIR, "agent-dag-events");
export let AGENT_DAG_EVIDENCE_DIR = path.join(DATA_DIR, "agent-dag-evidence");
export let AGENT_DAG_STATE_EDITS_DIR = path.join(DATA_DIR, "agent-dag-state-edits");
export let PROVIDER_CONNECTIONS_DIR = path.join(DATA_DIR, "provider-connections");
export let PROVIDER_SECRETS_DIR = path.join(DATA_DIR, "provider-secrets");
export let RUNTIME_SECRET_ENVS_DIR = path.join(DATA_DIR, "runtime-secret-envs");
export let SKILLS_DIR = path.join(DATA_DIR, "skills");
export let SKILL_PACKAGES_DIR = path.join(DATA_DIR, "skill-packages");
export let SKILL_INVOCATIONS_DIR = path.join(DATA_DIR, "skill-invocations");
export let SESSIONS_DIR = path.join(DATA_DIR, "sessions");
export let SESSION_MESSAGES_DIR = path.join(DATA_DIR, "session-messages");
export let SESSION_INTERVENTIONS_DIR = path.join(DATA_DIR, "session-interventions");
export let SESSION_ATTACHMENTS_DIR = path.join(DATA_DIR, "session-attachments");
export let DAG_PATCHES_DIR = path.join(DATA_DIR, "dag-patches");
export let DAG_PROPOSALS_DIR = path.join(DATA_DIR, "dag-proposals");
export let RUNTIME_JOBS_DIR = path.join(DATA_DIR, "runtime-jobs");
export let RUNTIME_WORKERS_DIR = path.join(DATA_DIR, "runtime-workers");
export let RUNTIME_WORKER_SPOOL_DIR = path.join(DATA_DIR, "runtime-worker-spool");
export let WORKER_LEASES_DIR = path.join(DATA_DIR, "worker-leases");
export let WORKER_EVIDENCE_DIR = path.join(DATA_DIR, "worker-evidence");
export let NODE_HANDOFFS_DIR = path.join(DATA_DIR, "node-handoffs");
export let RUNTIME_EVENT_CURSORS_DIR = path.join(DATA_DIR, "runtime-event-cursors");
export let RUNTIME_WORKSPACES_DIR = path.join(DATA_DIR, "runtime-workspaces");
export let RUNTIME_WORKSPACE_CHANGE_SETS_DIR = path.join(DATA_DIR, "runtime-workspace-change-sets");
export let RUNTIME_WORKSPACE_FILE_PROJECTIONS_DIR = path.join(DATA_DIR, "runtime-workspace-file-projections");
export let CONVERSATION_CODING_WORKSPACES_DIR = path.join(DATA_DIR, "conversation-coding-workspaces");
export let RUN_ROUTES_DIR = path.join(DATA_DIR, "run-routes");
export let RUN_INITIALIZATION_DIR = path.join(DATA_DIR, "run-initialization");
export let RUN_PLAN_INITIAL_DIR = path.join(DATA_DIR, "run-plan-initial");
export let EVALUATION_SNAPSHOTS_DIR = path.join(DATA_DIR, "evaluation-snapshots");
export let DIAGNOSTICS_DIR = path.join(DATA_DIR, "diagnostics");
export let SCORECARDS_DIR = path.join(DATA_DIR, "scorecards");
export let EVALUATIONS_DIR = path.join(DATA_DIR, "evaluations");
export let REPLAYS_DIR = path.join(DATA_DIR, "replays");
export let REPLAY_PLANS_DIR = path.join(DATA_DIR, "replay-plans");
export let RUNTIME_COMPENSATIONS_DIR = path.join(DATA_DIR, "runtime-compensations");
export let EXECUTION_REPLAYS_DIR = path.join(DATA_DIR, "execution-replays");
export let OBSERVABILITY_RUN_INDEX_DIR = path.join(DATA_DIR, "observability-run-index");
export let OBSERVABILITY_DIRTY_DIR = path.join(DATA_DIR, "observability-dirty");
export let WORKSPACES_DIR = path.join(DATA_DIR, "workspaces");
export let WORKSPACE_MEMBERS_DIR = path.join(DATA_DIR, "workspace-members");
export let AUDIT_EVENTS_DIR = path.join(DATA_DIR, "audit-events");
export let GOVERNANCE_POLICIES_DIR = path.join(DATA_DIR, "governance-policies");
export let GOVERNANCE_CHANGES_DIR = path.join(DATA_DIR, "governance-changes");
export let MISSION_MATERIALIZER_EVENTS_DIR = path.join(DATA_DIR, "mission-materializer-events");
export let MISSION_MATERIALIZER_CHECKPOINTS_DIR = path.join(DATA_DIR, "mission-materializer-checkpoints");
export let MISSION_MATERIALIZER_PROJECTIONS_DIR = path.join(DATA_DIR, "mission-materializer-projections");
export let SUPERVISION_ALERTS_DIR = path.join(DATA_DIR, "supervision-alerts");
export let AUTOPILOT_CONTROLLERS_DIR = path.join(DATA_DIR, "autopilot-controllers");
export let WORKSPACE_BINDINGS_DIR = path.join(DATA_DIR, "workspace-bindings");
export let LOCAL_PROJECTS_DIR = path.join(DATA_DIR, "local-projects");
export let TASK_WORKSPACES_DIR = path.join(DATA_DIR, "task-workspaces");
export let CONVERSATION_ACTIONS_DIR = path.join(DATA_DIR, "conversation-actions");
export let BROWSER_PREVIEWS_DIR = path.join(DATA_DIR, "browser-previews");
export let WORKSPACE_SERVICES_DIR = path.join(DATA_DIR, "workspace-services");
export let CONVERSATION_EVENTS_DIR = path.join(DATA_DIR, "conversation-events");
export let WEB_SOURCES_DIR = path.join(DATA_DIR, "web-sources");
export let CONVERSATION_TURN_LEASES_DIR = path.join(DATA_DIR, "conversation-turn-leases");
export let MCP_SERVERS_DIR = path.join(DATA_DIR, "mcp-servers");
export let MCP_SECRETS_DIR = path.join(DATA_DIR, "mcp-secrets");
export let MEMORIES_DIR = path.join(DATA_DIR, "memories");
export let MEMORY_CANDIDATES_DIR = path.join(DATA_DIR, "memory-candidates");
export let MEMORY_SNAPSHOTS_DIR = path.join(DATA_DIR, "memory-snapshots");
export let MEMORY_SETTINGS_DIR = path.join(DATA_DIR, "memory-settings");
export let MEMORY_OBSERVABILITY_DIR = path.join(DATA_DIR, "memory-observability");
export let MEMORY_REVIEWS_DIR = path.join(DATA_DIR, "memory-reviews");
export let MEMORY_MAINTENANCE_DIR = path.join(DATA_DIR, "memory-maintenance");
export let MEMORY_SECRETS_DIR = path.join(DATA_DIR, "memory-secrets");
export let MEMORY_TURN_CONTEXTS_DIR = path.join(DATA_DIR, "memory-turn-contexts");
export let MEMORY_OVERLAYS_DIR = path.join(DATA_DIR, "memory-overlays");
export let MEMORY_FEEDBACK_DIR = path.join(DATA_DIR, "memory-feedback");
export let MEMORY_TIER_STATE_DIR = path.join(DATA_DIR, "memory-tier-state");
export let CONTEXT_COMPACTION_LEASES_DIR = path.join(DATA_DIR, "context-compaction-leases");
export let MEMORY_ONBOARDING_DIR = path.join(DATA_DIR, "memory-onboarding");
export let MEMORY_OPERATIONS_DIR = path.join(DATA_DIR, "memory-operations");
export let MEMORY_BACKUPS_DIR = path.join(DATA_DIR, "memory-backups");
export let MEMORY_COLLECTIONS_DIR = path.join(DATA_DIR, "memory-collections");
export let MEMORY_SHARES_DIR = path.join(DATA_DIR, "memory-shares");
export let MEMORY_CONFLICTS_DIR = path.join(DATA_DIR, "memory-conflicts");
export let MEMORY_EXTERNAL_SOURCES_DIR = path.join(DATA_DIR, "memory-external-sources");
export let MEMORY_EXTERNAL_BINDINGS_DIR = path.join(DATA_DIR, "memory-external-bindings");
export let MEMORY_SYNC_RUNS_DIR = path.join(DATA_DIR, "memory-sync-runs");
export let SESSION_RECALL_INDEX_DIR = path.join(DATA_DIR, "_indexes", "session-recall");
export let MEMORY_RETRIEVAL_INDEX_DIR = path.join(DATA_DIR, "_indexes", "memory-retrieval");
export let MEMORY_KNOWLEDGE_INDEX_DIR = path.join(DATA_DIR, "_indexes", "memory-knowledge");
export let MEMORY_LIFECYCLE_EVENTS_DIR = path.join(DATA_DIR, "_indexes", "memory-lifecycle");
export let TASK_CHECKPOINTS_DIR = path.join(DATA_DIR, "task-checkpoints");
export let USER_SCHEDULES_DIR = path.join(DATA_DIR, "user-schedules");
export let USER_SCHEDULE_RUNS_DIR = path.join(DATA_DIR, "user-schedule-runs");
export let NOTIFICATIONS_DIR = path.join(DATA_DIR, "notifications");
export let COMPATIBILITY_TELEMETRY_DIR = path.join(DATA_DIR, "compatibility-telemetry");
export let SESSION_BULK_OPERATIONS_DIR = path.join(DATA_DIR, "session-bulk-operations");

export function overrideDataDir(dataDir: string): void {
  DATA_DIR = dataDir;
  RUNS_DIR = path.join(DATA_DIR, "runs");
  EVENTS_DIR = path.join(DATA_DIR, "events");
  TEMPLATES_DIR = path.join(DATA_DIR, "templates");
  RUN_PLANS_DIR = path.join(DATA_DIR, "run-plans");
  NODE_RUNS_DIR = path.join(DATA_DIR, "node-runs");
  ARTIFACTS_DIR = path.join(DATA_DIR, "artifacts");
  APPROVALS_DIR = path.join(DATA_DIR, "approvals");
  HUMAN_INPUTS_DIR = path.join(DATA_DIR, "human-inputs");
  RUNTIME_HUMAN_GATES_DIR = path.join(DATA_DIR, "runtime-human-gates");
  ORCHESTRATOR_PROFILES_DIR = path.join(DATA_DIR, "orchestrator-profiles");
  AGENT_PROFILES_DIR = path.join(DATA_DIR, "agent-profiles");
  PROVIDER_DEFINITIONS_DIR = path.join(DATA_DIR, "provider-definitions");
  MODEL_DEPLOYMENTS_DIR = path.join(DATA_DIR, "model-deployments");
  AGENT_DEFINITIONS_DIR = path.join(DATA_DIR, "agent-definitions");
  AGENT_VERSIONS_DIR = path.join(DATA_DIR, "agent-versions");
  AGENT_BINDING_SNAPSHOTS_DIR = path.join(DATA_DIR, "agent-binding-snapshots");
  AGENT_RUNS_DIR = path.join(DATA_DIR, "agent-runs");
  AGENT_RUN_EVENTS_DIR = path.join(DATA_DIR, "agent-run-events");
  AGENT_TEAMS_DIR = path.join(DATA_DIR, "agent-teams");
  AGENT_TASKS_DIR = path.join(DATA_DIR, "agent-tasks");
  AGENT_RESULTS_DIR = path.join(DATA_DIR, "agent-results");
  AGENT_MESSAGES_DIR = path.join(DATA_DIR, "agent-messages");
  AGENT_DAGS_DIR = path.join(DATA_DIR, "agent-dags");
  AGENT_DAG_GATES_DIR = path.join(DATA_DIR, "agent-dag-gates");
  AGENT_DAG_LEASES_DIR = path.join(DATA_DIR, "agent-dag-leases");
  WORKFLOW_AUTHORITY_CLAIMS_DIR = path.join(DATA_DIR, "workflow-authority-claims");
  AGENT_DAG_EVENTS_DIR = path.join(DATA_DIR, "agent-dag-events");
  AGENT_DAG_EVIDENCE_DIR = path.join(DATA_DIR, "agent-dag-evidence");
  AGENT_DAG_STATE_EDITS_DIR = path.join(DATA_DIR, "agent-dag-state-edits");
  PROVIDER_CONNECTIONS_DIR = path.join(DATA_DIR, "provider-connections");
  PROVIDER_SECRETS_DIR = path.join(DATA_DIR, "provider-secrets");
  RUNTIME_SECRET_ENVS_DIR = path.join(DATA_DIR, "runtime-secret-envs");
  SKILLS_DIR = path.join(DATA_DIR, "skills");
  SKILL_PACKAGES_DIR = path.join(DATA_DIR, "skill-packages");
  SKILL_INVOCATIONS_DIR = path.join(DATA_DIR, "skill-invocations");
  SESSIONS_DIR = path.join(DATA_DIR, "sessions");
  SESSION_MESSAGES_DIR = path.join(DATA_DIR, "session-messages");
  SESSION_INTERVENTIONS_DIR = path.join(DATA_DIR, "session-interventions");
  SESSION_ATTACHMENTS_DIR = path.join(DATA_DIR, "session-attachments");
  DAG_PATCHES_DIR = path.join(DATA_DIR, "dag-patches");
  DAG_PROPOSALS_DIR = path.join(DATA_DIR, "dag-proposals");
  RUNTIME_JOBS_DIR = path.join(DATA_DIR, "runtime-jobs");
  RUNTIME_WORKERS_DIR = path.join(DATA_DIR, "runtime-workers");
  RUNTIME_WORKER_SPOOL_DIR = path.join(DATA_DIR, "runtime-worker-spool");
  WORKER_LEASES_DIR = path.join(DATA_DIR, "worker-leases");
  WORKER_EVIDENCE_DIR = path.join(DATA_DIR, "worker-evidence");
  NODE_HANDOFFS_DIR = path.join(DATA_DIR, "node-handoffs");
  RUNTIME_EVENT_CURSORS_DIR = path.join(DATA_DIR, "runtime-event-cursors");
  RUNTIME_WORKSPACES_DIR = path.join(DATA_DIR, "runtime-workspaces");
  RUNTIME_WORKSPACE_CHANGE_SETS_DIR = path.join(DATA_DIR, "runtime-workspace-change-sets");
  RUNTIME_WORKSPACE_FILE_PROJECTIONS_DIR = path.join(DATA_DIR, "runtime-workspace-file-projections");
  CONVERSATION_CODING_WORKSPACES_DIR = path.join(DATA_DIR, "conversation-coding-workspaces");
  RUN_ROUTES_DIR = path.join(DATA_DIR, "run-routes");
  RUN_INITIALIZATION_DIR = path.join(DATA_DIR, "run-initialization");
  RUN_PLAN_INITIAL_DIR = path.join(DATA_DIR, "run-plan-initial");
  EVALUATION_SNAPSHOTS_DIR = path.join(DATA_DIR, "evaluation-snapshots");
  DIAGNOSTICS_DIR = path.join(DATA_DIR, "diagnostics");
  SCORECARDS_DIR = path.join(DATA_DIR, "scorecards");
  EVALUATIONS_DIR = path.join(DATA_DIR, "evaluations");
  REPLAYS_DIR = path.join(DATA_DIR, "replays");
  REPLAY_PLANS_DIR = path.join(DATA_DIR, "replay-plans");
  RUNTIME_COMPENSATIONS_DIR = path.join(DATA_DIR, "runtime-compensations");
  EXECUTION_REPLAYS_DIR = path.join(DATA_DIR, "execution-replays");
  OBSERVABILITY_RUN_INDEX_DIR = path.join(DATA_DIR, "observability-run-index");
  OBSERVABILITY_DIRTY_DIR = path.join(DATA_DIR, "observability-dirty");
  WORKSPACES_DIR = path.join(DATA_DIR, "workspaces");
  WORKSPACE_MEMBERS_DIR = path.join(DATA_DIR, "workspace-members");
  AUDIT_EVENTS_DIR = path.join(DATA_DIR, "audit-events");
  GOVERNANCE_POLICIES_DIR = path.join(DATA_DIR, "governance-policies");
  GOVERNANCE_CHANGES_DIR = path.join(DATA_DIR, "governance-changes");
  MISSION_MATERIALIZER_EVENTS_DIR = path.join(DATA_DIR, "mission-materializer-events");
  MISSION_MATERIALIZER_CHECKPOINTS_DIR = path.join(DATA_DIR, "mission-materializer-checkpoints");
  MISSION_MATERIALIZER_PROJECTIONS_DIR = path.join(DATA_DIR, "mission-materializer-projections");
  SUPERVISION_ALERTS_DIR = path.join(DATA_DIR, "supervision-alerts");
  AUTOPILOT_CONTROLLERS_DIR = path.join(DATA_DIR, "autopilot-controllers");
  WORKSPACE_BINDINGS_DIR = path.join(DATA_DIR, "workspace-bindings");
  LOCAL_PROJECTS_DIR = path.join(DATA_DIR, "local-projects");
  TASK_WORKSPACES_DIR = path.join(DATA_DIR, "task-workspaces");
  CONVERSATION_ACTIONS_DIR = path.join(DATA_DIR, "conversation-actions");
  WEB_SOURCES_DIR = path.join(DATA_DIR, "web-sources");
  BROWSER_PREVIEWS_DIR = path.join(DATA_DIR, "browser-previews");
  WORKSPACE_SERVICES_DIR = path.join(DATA_DIR, "workspace-services");
  CONVERSATION_EVENTS_DIR = path.join(DATA_DIR, "conversation-events");
  CONVERSATION_TURN_LEASES_DIR = path.join(DATA_DIR, "conversation-turn-leases");
  MCP_SERVERS_DIR = path.join(DATA_DIR, "mcp-servers");
  MCP_SECRETS_DIR = path.join(DATA_DIR, "mcp-secrets");
  MEMORIES_DIR = path.join(DATA_DIR, "memories");
  MEMORY_CANDIDATES_DIR = path.join(DATA_DIR, "memory-candidates");
  MEMORY_SNAPSHOTS_DIR = path.join(DATA_DIR, "memory-snapshots");
  MEMORY_SETTINGS_DIR = path.join(DATA_DIR, "memory-settings");
  MEMORY_OBSERVABILITY_DIR = path.join(DATA_DIR, "memory-observability");
  MEMORY_REVIEWS_DIR = path.join(DATA_DIR, "memory-reviews");
  MEMORY_MAINTENANCE_DIR = path.join(DATA_DIR, "memory-maintenance");
  MEMORY_SECRETS_DIR = path.join(DATA_DIR, "memory-secrets");
  MEMORY_TURN_CONTEXTS_DIR = path.join(DATA_DIR, "memory-turn-contexts");
  MEMORY_OVERLAYS_DIR = path.join(DATA_DIR, "memory-overlays");
  MEMORY_FEEDBACK_DIR = path.join(DATA_DIR, "memory-feedback");
  MEMORY_TIER_STATE_DIR = path.join(DATA_DIR, "memory-tier-state");
  CONTEXT_COMPACTION_LEASES_DIR = path.join(DATA_DIR, "context-compaction-leases");
  MEMORY_ONBOARDING_DIR = path.join(DATA_DIR, "memory-onboarding");
  MEMORY_OPERATIONS_DIR = path.join(DATA_DIR, "memory-operations");
  MEMORY_BACKUPS_DIR = path.join(DATA_DIR, "memory-backups");
  MEMORY_COLLECTIONS_DIR = path.join(DATA_DIR, "memory-collections");
  MEMORY_SHARES_DIR = path.join(DATA_DIR, "memory-shares");
  MEMORY_CONFLICTS_DIR = path.join(DATA_DIR, "memory-conflicts");
  MEMORY_EXTERNAL_SOURCES_DIR = path.join(DATA_DIR, "memory-external-sources");
  MEMORY_EXTERNAL_BINDINGS_DIR = path.join(DATA_DIR, "memory-external-bindings");
  MEMORY_SYNC_RUNS_DIR = path.join(DATA_DIR, "memory-sync-runs");
  SESSION_RECALL_INDEX_DIR = path.join(DATA_DIR, "_indexes", "session-recall");
  MEMORY_RETRIEVAL_INDEX_DIR = path.join(DATA_DIR, "_indexes", "memory-retrieval");
  MEMORY_KNOWLEDGE_INDEX_DIR = path.join(DATA_DIR, "_indexes", "memory-knowledge");
  MEMORY_LIFECYCLE_EVENTS_DIR = path.join(DATA_DIR, "_indexes", "memory-lifecycle");
  TASK_CHECKPOINTS_DIR = path.join(DATA_DIR, "task-checkpoints");
  USER_SCHEDULES_DIR = path.join(DATA_DIR, "user-schedules");
  USER_SCHEDULE_RUNS_DIR = path.join(DATA_DIR, "user-schedule-runs");
  NOTIFICATIONS_DIR = path.join(DATA_DIR, "notifications");
  COMPATIBILITY_TELEMETRY_DIR = path.join(DATA_DIR, "compatibility-telemetry");
  SESSION_BULK_OPERATIONS_DIR = path.join(DATA_DIR, "session-bulk-operations");
}
export const PORT = Number(process.env.PORT || 4010);
export const SCHEMAS_ROOT = path.join(REPO_ROOT, "schemas");
export const ENABLE_LOCAL_EXECUTION =
  (process.env.MY_MATE_ENABLE_LOCAL_EXECUTION || "true").toLowerCase() !== "false";
export const AUTO_APPROVE_HUMAN_GATES =
  (process.env.MY_MATE_AUTO_APPROVE_HUMAN_GATES || "false").toLowerCase() === "true";
export const LOCAL_EXECUTION_STEP_DELAY_MS = Number(
  process.env.MY_MATE_LOCAL_STEP_DELAY_MS || 150,
);
export const EXECUTION_ADAPTER_KIND = "local";
export const PUBLIC_BASE_URL = trimTrailingSlash(
  process.env.MY_MATE_PUBLIC_BASE_URL || `http://127.0.0.1:${PORT}`,
);
export const RUNTIME_REPORT_PATH =
  process.env.MY_MATE_RUNTIME_REPORT_PATH || "/api/internal/runtime/reports";
export const RUNTIME_REPORT_BASE_URL = trimTrailingSlash(
  process.env.MY_MATE_RUNTIME_REPORT_BASE_URL || PUBLIC_BASE_URL,
);
export const RUNTIME_REPORT_TOKEN =
  process.env.MY_MATE_RUNTIME_REPORT_TOKEN || "";
export const INTERNAL_AUTH_SECRET = process.env.MY_MATE_INTERNAL_AUTH_SECRET || "";
export const DESKTOP_BRIDGE_TOKEN = process.env.MY_MATE_DESKTOP_BRIDGE_TOKEN || "";
export const BIND_HOST = process.env.MY_MATE_BIND_HOST?.trim() || "127.0.0.1";
export const ALLOW_DEVELOPMENT_IDENTITY = process.env.MY_MATE_ALLOW_DEV_IDENTITY === "1";
export const RUNTIME_DISPATCHER_KIND = (
  process.env.MY_MATE_RUNTIME_DISPATCHER || "docker-worker"
).toLowerCase();

export type AgentDagExecutionBoundary = "control-plane-in-process" | "runtime-worker";

/**
 * Production requires the Worker boundary. Local development retains the
 * compatibility executor; a missing Worker bridge must fail closed.
 */
export function resolveAgentDagExecutionBoundary(
  value = process.env.MY_MATE_AGENT_DAG_EXECUTION_BOUNDARY,
  nodeEnv = process.env.NODE_ENV,
): AgentDagExecutionBoundary {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return nodeEnv === "production" ? "runtime-worker" : "control-plane-in-process";
  }
  if (normalized === "runtime-worker" || normalized === "worker") return "runtime-worker";
  if (normalized === "control-plane-in-process" || normalized === "in-process") {
    if (nodeEnv === "production") throw Object.assign(new Error("Production Agent execution requires the runtime-worker boundary."), { code: "agent_dag_execution_boundary_unsafe" });
    return "control-plane-in-process";
  }
  throw Object.assign(
    new Error(`Unsupported Agent DAG execution boundary: ${value}.`),
    { code: "agent_dag_execution_boundary_invalid" },
  );
}

export const AGENT_DAG_EXECUTION_BOUNDARY = resolveAgentDagExecutionBoundary();
export const RUNTIME_WORKER_RELEASE_VERSION =
  process.env.MY_MATE_RUNTIME_WORKER_RELEASE_VERSION || readRuntimeWorkerReleaseVersion();
export const RUNTIME_WORKER_IMAGE =
  process.env.MY_MATE_RUNTIME_WORKER_IMAGE ||
  `${process.env.MY_MATE_RUNTIME_WORKER_IMAGE_REPOSITORY || "my-mate-runtime-worker"}:${RUNTIME_WORKER_RELEASE_VERSION}`;
/** Trusted image used for the privileged firewall keeper, never a job-supplied worker image. */
export const RUNTIME_WORKER_FIREWALL_KEEPER_IMAGE =
  (process.env.MY_MATE_RUNTIME_WORKER_FIREWALL_KEEPER_IMAGE || RUNTIME_WORKER_IMAGE).trim() || RUNTIME_WORKER_IMAGE;
export const ARTIFACT_WORKER_RELEASE_VERSION =
  process.env.MY_MATE_ARTIFACT_WORKER_RELEASE_VERSION || "0.2.1";
export const ARTIFACT_WORKER_IMAGE =
  process.env.MY_MATE_ARTIFACT_WORKER_IMAGE ||
  `${process.env.MY_MATE_ARTIFACT_WORKER_IMAGE_REPOSITORY || "my-mate-artifact-worker"}:${ARTIFACT_WORKER_RELEASE_VERSION}`;
export const RUNTIME_DOCKER_BIN = process.env.MY_MATE_RUNTIME_DOCKER_BIN || "docker";
export const RUNTIME_WORKER_MANAGER_WS_URL = trimTrailingSlash(
  process.env.MY_MATE_RUNTIME_WORKER_MANAGER_WS_URL || "",
);
export const RUNTIME_WORKER_TOKEN = process.env.MY_MATE_RUNTIME_WORKER_TOKEN || "";
export const RUNTIME_WORKER_REGISTER_TIMEOUT_MS = Number(
  process.env.MY_MATE_RUNTIME_WORKER_REGISTER_TIMEOUT_MS || 30000,
);
export const RUNTIME_WORKER_ACK_TIMEOUT_MS = Number(
  process.env.MY_MATE_RUNTIME_WORKER_ACK_TIMEOUT_MS || 10000,
);
export const RUNTIME_WORKER_HEARTBEAT_INTERVAL_MS = Number(
  process.env.MY_MATE_RUNTIME_WORKER_HEARTBEAT_INTERVAL_MS || 10000,
);
export const RUNTIME_WORKER_STALE_AFTER_MS = Number(
  process.env.MY_MATE_RUNTIME_WORKER_STALE_AFTER_MS || 30000,
);
export const RUNTIME_WORKER_AUTO_REMOVE =
  (process.env.MY_MATE_RUNTIME_WORKER_AUTO_REMOVE || "true").toLowerCase() !== "false";
// Workers must reach the Manager WebSocket, but the network is explicit and
// operator-configurable so deployments can bind a dedicated egress policy.
export const RUNTIME_WORKER_NETWORK =
  (process.env.MY_MATE_RUNTIME_WORKER_NETWORK || "bridge").trim() || "bridge";
// Docker network selection alone does not enforce host/port ACLs. Production
// therefore requires an explicit acknowledgement that the deployment's
// host-level firewall, proxy, or CNI owns egress enforcement.
export const RUNTIME_WORKER_ALLOW_UNRESTRICTED_EGRESS =
  process.env.MY_MATE_RUNTIME_WORKER_ALLOW_UNRESTRICTED_EGRESS === "1";
export const RUNTIME_WORKER_EGRESS_ALLOWLIST =
  (process.env.MY_MATE_RUNTIME_WORKER_EGRESS_ALLOWLIST || "").trim();
/**
 * Egress policy is deliberately explicit.  A host list on its own only
 * protects Node's fetch implementation and must never be confused with a
 * network boundary for command harnesses.
 */
export const RUNTIME_WORKER_EGRESS_MODE =
  (process.env.MY_MATE_RUNTIME_WORKER_EGRESS_MODE || "").trim().toLowerCase();
export const RUNTIME_WORKER_EGRESS_PROXY_URL =
  (process.env.MY_MATE_RUNTIME_WORKER_EGRESS_PROXY_URL || "").trim();
export const RUNTIME_WORKER_EGRESS_PROXY_POLICY_ID =
  (process.env.MY_MATE_RUNTIME_WORKER_EGRESS_PROXY_POLICY_ID || "").trim();
/** Name of an already-injected secret, never a credential value. */
export const RUNTIME_WORKER_EGRESS_PROXY_AUTH_SECRET_REF =
  (process.env.MY_MATE_RUNTIME_WORKER_EGRESS_PROXY_AUTH_SECRET_REF || "").trim();
export const RUNTIME_WORKER_UNRESTRICTED_EGRESS_REASON =
  (process.env.MY_MATE_RUNTIME_WORKER_UNRESTRICTED_EGRESS_REASON || "").trim();
/** Applies to Command, Skill, and Workspace Service containers outside the Runtime Worker provisioner. */
export const EXECUTION_ALLOW_UNRESTRICTED_EGRESS =
  process.env.MY_MATE_EXECUTION_ALLOW_UNRESTRICTED_EGRESS === "1";
export const EXECUTION_UNRESTRICTED_EGRESS_REASON =
  (process.env.MY_MATE_EXECUTION_UNRESTRICTED_EGRESS_REASON || "").trim();
export const RUNTIME_WORKER_USER =
  (process.env.MY_MATE_RUNTIME_WORKER_USER || "node").trim() || "node";
export const RUNTIME_WORKER_TMPFS_SIZE =
  (process.env.MY_MATE_RUNTIME_WORKER_TMPFS_SIZE || "512m").trim() || "512m";
function positiveRuntimeNumber(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
export const RUNTIME_WORKER_MAX_CONCURRENT = Math.max(
  1,
  Math.floor(positiveRuntimeNumber("MY_MATE_RUNTIME_WORKER_MAX_CONCURRENT", 4)),
);
export const RUNTIME_WORKER_QUEUE_LIMIT = Math.max(
  1,
  Math.floor(positiveRuntimeNumber("MY_MATE_RUNTIME_WORKER_QUEUE_LIMIT", 100)),
);
export const RUNTIME_WORKER_SPOOL_MAX_RECORDS = Math.max(
  1,
  Math.floor(positiveRuntimeNumber("MY_MATE_RUNTIME_WORKER_SPOOL_MAX_RECORDS", 4096)),
);
export const RUNTIME_WORKER_SPOOL_ACK_RETENTION_MS = Math.max(
  60_000,
  Math.floor(positiveRuntimeNumber("MY_MATE_RUNTIME_WORKER_SPOOL_ACK_RETENTION_MS", 24 * 60 * 60 * 1000)),
);
export const RUNTIME_WORKER_SPOOL_MAX_ATTEMPTS = Math.max(
  1,
  Math.floor(positiveRuntimeNumber("MY_MATE_RUNTIME_WORKER_SPOOL_MAX_ATTEMPTS", 5)),
);
export const RUNTIME_WORKER_QUEUE_TIMEOUT_MS = Math.max(
  1000,
  Math.floor(positiveRuntimeNumber("MY_MATE_RUNTIME_WORKER_QUEUE_TIMEOUT_MS", 120000)),
);
export const RUNTIME_WORKER_HEALTH_TIMEOUT_MS = Math.max(
  1000,
  Math.floor(positiveRuntimeNumber("MY_MATE_RUNTIME_WORKER_HEALTH_TIMEOUT_MS", 15000)),
);
export const RUNTIME_WORKER_DEFAULT_CPUS = positiveRuntimeNumber(
  "MY_MATE_RUNTIME_WORKER_DEFAULT_CPUS",
  1,
);
export const RUNTIME_WORKER_DEFAULT_MEMORY_MB = Math.max(
  128,
  Math.floor(positiveRuntimeNumber("MY_MATE_RUNTIME_WORKER_DEFAULT_MEMORY_MB", 1024)),
);
export const RUNTIME_WORKER_DEFAULT_PIDS = Math.max(
  32,
  Math.floor(positiveRuntimeNumber("MY_MATE_RUNTIME_WORKER_DEFAULT_PIDS", 256)),
);
export const EVIDENCE_SETTLE_QUIET_MS = Number(
  process.env.MY_MATE_EVIDENCE_SETTLE_QUIET_MS || 500,
);
export const EVALUATOR_MODEL = process.env.MY_MATE_EVALUATOR_MODEL || "claude-haiku-4-5";
export const EVALUATOR_MAX_TOKENS = Number(process.env.MY_MATE_EVALUATOR_MAX_TOKENS || 1200);
export const EVALUATOR_TIMEOUT_MS = Number(process.env.MY_MATE_EVALUATOR_TIMEOUT_MS || 30000);
const configuredEvaluationAttempts = Number(process.env.MY_MATE_EVALUATION_MAX_ATTEMPTS || 2);
const configuredEvaluationStaleMs = Number(process.env.MY_MATE_EVALUATION_STALE_AFTER_MS || 60000);
export const EVALUATION_MAX_ATTEMPTS = Number.isFinite(configuredEvaluationAttempts)
  ? Math.max(1, Math.floor(configuredEvaluationAttempts))
  : 2;
export const EVALUATION_STALE_AFTER_MS = Number.isFinite(configuredEvaluationStaleMs)
  ? Math.max(1000, Math.floor(configuredEvaluationStaleMs))
  : 60000;

export function getObservabilityRetentionHours(): number | null {
  const configured = process.env.MY_MATE_OBSERVABILITY_RETENTION_HOURS;
  const parsed = configured === undefined ? 90 * 24 : Number(configured);
  if (!Number.isFinite(parsed) || parsed < 0) return 90 * 24;
  if (parsed === 0) return null;
  return Math.max(1, Math.floor(parsed));
}

/**
 * Conversation events are an audit/recovery log.  Keep a bounded hot tail for
 * low-latency WebSocket replay and move older records into immutable cold
 * segments.  Destructive expiry is intentionally opt-in: an operator must set
 * both a retention window and the explicit purge switch.
 */
export function getConversationEventRetentionConfig(): {
  hot_max_events: number;
  hot_max_age_hours: number | null;
  archive_batch_events: number;
  cold_retention_hours: number | null;
  allow_destructive_purge: boolean;
} {
  const positive = (name: string, fallback: number): number => {
    const parsed = Number(process.env[name]);
    return Number.isFinite(parsed) && parsed > 0 ? Math.max(1, Math.floor(parsed)) : fallback;
  };
  const optionalHours = (name: string): number | null => {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "" || raw === "0") return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? Math.max(1, Math.floor(parsed)) : null;
  };
  return {
    hot_max_events: positive("MY_MATE_CONVERSATION_EVENT_HOT_MAX_EVENTS", 2_000),
    hot_max_age_hours: optionalHours("MY_MATE_CONVERSATION_EVENT_HOT_MAX_AGE_HOURS"),
    archive_batch_events: positive("MY_MATE_CONVERSATION_EVENT_ARCHIVE_BATCH_EVENTS", 500),
    cold_retention_hours: optionalHours("MY_MATE_CONVERSATION_EVENT_COLD_RETENTION_HOURS"),
    allow_destructive_purge: (process.env.MY_MATE_CONVERSATION_EVENT_ALLOW_DESTRUCTIVE_PURGE || "false").toLowerCase() === "true",
  };
}

export const PLANNER_LLM_MODEL =
  process.env.MY_MATE_PLANNER_LLM_MODEL || "claude-haiku-4-5";
export function resolvePlannerLlmMaxTokens(value = process.env.MY_MATE_PLANNER_LLM_MAX_TOKENS): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(128, Math.min(16_384, Math.floor(parsed))) : 1_024;
}
export function resolvePlannerLlmTimeoutMs(value = process.env.MY_MATE_PLANNER_LLM_TIMEOUT_MS): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(1_000, Math.min(120_000, Math.floor(parsed))) : 8_000;
}
export const PLANNER_LLM_MAX_TOKENS = resolvePlannerLlmMaxTokens();
export const PLANNER_LLM_TIMEOUT_MS = resolvePlannerLlmTimeoutMs();
