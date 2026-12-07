import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config.js";
import { migrateLegacyWorkspaceRecords } from "./workspace-migration.js";
import { migrateLegacyConversationArtifacts } from "./artifact-productization-migration.js";
import { repairStaleArtifactWorkerFailureStates } from "./app-helpers/conversation-turn-support.js";
import { pruneTaskScopedAgents, recoverOrphanedAgentRuns } from "./agent-runtime-store.js";
import { listAllAgentDags } from "./agent-orchestration-store.js";
import { listAllDagProposals } from "./dag-proposal-store.js";
import { listSessions } from "./session-store.js";
import { recoverInterruptedRuntimeWorkspaceChangeSetApplies } from "./runtime/workspace-change-set.js";
import {
  auditAllPersistedWorkflowLifecycles,
  auditAllPersistedWorkflowLifecyclesChunked,
  type WorkflowLifecycleAuditReport,
} from "./workflow-lifecycle-audit.js";

const STARTUP_MIGRATION_MARKER_VERSION = 1;

interface StartupMigrationMarker {
  schema_version: number;
  completed_at: string;
}

function startupMigrationMarkerPath(): string {
  return path.join(DATA_DIR, "_runtime", "startup-migrations-v1.json");
}

function hasCompletedStartupMigrationMarker(): boolean {
  try {
    const raw = fs.readFileSync(startupMigrationMarkerPath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<StartupMigrationMarker>;
    return parsed?.schema_version === STARTUP_MIGRATION_MARKER_VERSION;
  } catch {
    return false;
  }
}

function writeStartupMigrationMarker(): void {
  try {
    const markerPath = startupMigrationMarkerPath();
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    const payload: StartupMigrationMarker = {
      schema_version: STARTUP_MIGRATION_MARKER_VERSION,
      completed_at: new Date().toISOString(),
    };
    fs.writeFileSync(markerPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  } catch {
    // Non-fatal: worst case the next boot re-runs the idempotent migrations.
  }
}

export interface StartupMaintenanceOptions {
  onWorkflowLifecycleAudit?: (report: WorkflowLifecycleAuditReport) => void;
  onDeferredAuditReady?: (reports: WorkflowLifecycleAuditReport[]) => void;
}

const TASK_SCOPED_PRUNE_THROTTLE_MS = 15 * 60 * 1000;
const lastTaskScopedPruneByWorkspace = new Map<string, number>();
const TERMINAL_SESSION_STATUSES = new Set(["completed", "failed", "cancelled", "archived"]);
const ACTIVE_PROPOSAL_STATUSES = new Set(["draft", "review_ready", "confirmed"]);

export function runTaskScopedAgentMaintenance(input: {
  workspaceId?: string;
  throttleMs?: number;
  archiveAfterMs?: number;
  deleteAfterMs?: number;
  nowMs?: number;
  force?: boolean;
} = {}): { skipped: boolean; archived: string[]; deleted: string[] } {
  const workspaceId = input.workspaceId || "default";
  const nowMs = input.nowMs ?? Date.now();
  const throttleMs = input.throttleMs ?? TASK_SCOPED_PRUNE_THROTTLE_MS;
  const lastRunAt = lastTaskScopedPruneByWorkspace.get(workspaceId);
  if (!input.force && lastRunAt !== undefined && nowMs - lastRunAt < throttleMs) {
    return { skipped: true, archived: [], deleted: [] };
  }
  try {
    const activeSessionIds = new Set<string>();
    for (const session of listSessions()) {
      if ((session.workspace_id || "default") !== workspaceId) continue;
      if (!TERMINAL_SESSION_STATUSES.has(session.status)) {
        activeSessionIds.add(session.session_id);
      }
    }
    const referencedAgentIds = new Set<string>();
    for (const proposal of listAllDagProposals()) {
      if (!ACTIVE_PROPOSAL_STATUSES.has(proposal.status)) continue;
      if (proposal.orchestrator_agent_id) referencedAgentIds.add(proposal.orchestrator_agent_id);
      for (const assignment of proposal.assignments || []) {
        if (assignment.agent_id) referencedAgentIds.add(assignment.agent_id);
      }
      for (const node of proposal.dag_definition?.nodes || []) {
        if (node.agent_selector?.agent_id) referencedAgentIds.add(node.agent_selector.agent_id);
      }
    }
    for (const dag of listAllAgentDags()) {
      if ((dag.workspace_id || "default") !== workspaceId) continue;
      if (dag.orchestrator_binding?.agent_id) referencedAgentIds.add(dag.orchestrator_binding.agent_id);
      for (const node of dag.nodes || []) {
        if (node.binding_snapshot?.agent_id) referencedAgentIds.add(node.binding_snapshot.agent_id);
      }
    }
    const result = pruneTaskScopedAgents({
      workspaceId,
      activeSessionIds,
      referencedAgentIds,
      archiveAfterMs: input.archiveAfterMs,
      deleteAfterMs: input.deleteAfterMs,
      nowMs,
    });
    lastTaskScopedPruneByWorkspace.set(workspaceId, nowMs);
    return { skipped: false, ...result };
  } catch {
    return { skipped: true, archived: [], deleted: [] };
  }
}

export function runControlPlaneStartupMaintenance(
  options: StartupMaintenanceOptions = {},
): WorkflowLifecycleAuditReport[] {
  const isDesktopRuntime = process.env.MY_MATE_DESKTOP_RUNTIME === "1";
  const forceMigrations = process.env.MY_MATE_FORCE_STARTUP_MIGRATIONS === "1";

  if (!isDesktopRuntime || forceMigrations || !hasCompletedStartupMigrationMarker()) {
    migrateLegacyWorkspaceRecords();
    migrateLegacyConversationArtifacts();
    repairStaleArtifactWorkerFailureStates();
    if (isDesktopRuntime) {
      writeStartupMigrationMarker();
    }
  }

  recoverOrphanedAgentRuns("default");
  recoverInterruptedRuntimeWorkspaceChangeSetApplies();
  runTaskScopedAgentMaintenance({ workspaceId: "default" });

  // In Desktop runtime with no synchronous audit listener, defer the multi-second
  // historical workflow audit well past initial boot and first-screen session loads,
  // and yield between small batches so it never blocks /health or user clicks.
  if (isDesktopRuntime && !options.onWorkflowLifecycleAudit) {
    const delayMs = Math.max(0, Number(process.env.MY_MATE_DEFERRED_AUDIT_DELAY_MS || 15_000));
    const timer = setTimeout(() => {
      auditAllPersistedWorkflowLifecyclesChunked(
        (reports) => options.onDeferredAuditReady?.(reports),
        (error) => console.error("Deferred workflow lifecycle audit failed:", error),
      );
    }, delayMs);
    timer.unref?.();
    return [];
  }

  const reports = auditAllPersistedWorkflowLifecycles();
  for (const report of reports) {
    options.onWorkflowLifecycleAudit?.(report);
  }
  return reports;
}
