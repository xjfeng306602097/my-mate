import type { AgentDagRecord } from "./types.js";

export interface AgentDagSupervisorSummary {
  scanned: number;
  eligible: number;
  started: string[];
  executed: string[];
  already_in_flight: string[];
  waiting_human: string[];
  recovered: string[];
}

export interface AgentDagSupervisorOptions {
  listDags: () => AgentDagRecord[];
  recoverInterrupted: () => AgentDagRecord[];
  run: (input: { workspaceId: string; dagId: string }) => Promise<unknown>;
  shouldExecute?: (dag: AgentDagRecord) => boolean;
  needsReconciliation?: (dag: AgentDagRecord) => boolean;
  maxReconciliationChecksPerTick?: number;
  reconcile?: (input: { workspaceId: string; dagId: string }) => Promise<unknown>;
  onError?: (error: unknown, input: { workspaceId: string; dagId: string }) => void;
}

function executionKey(input: { workspaceId: string; dagId: string }): string {
  return `${input.workspaceId}:${input.dagId}`;
}

/**
 * Durable discovery and takeover for Agent DAGs. The runner remains the only
 * execution engine; this class only dispatches eligible persisted records.
 */
export class AgentDagSupervisor {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly reconciling = new Map<string, Promise<unknown>>();
  private tickRunning = false;
  private readonly pendingReconciliationChecks = new Set<string>();

  constructor(private readonly options: AgentDagSupervisorOptions) {}

  superviseOnce(): AgentDagSupervisorSummary {
    if (this.tickRunning) {
      return {
        scanned: 0,
        eligible: 0,
        started: [],
        executed: [],
        already_in_flight: [...this.inFlight.keys()],
        waiting_human: [],
        recovered: [],
      };
    }
    this.tickRunning = true;
    try {
      let recovered: AgentDagRecord[] = [];
      try {
        recovered = this.options.recoverInterrupted();
      } catch (error) {
        this.options.onError?.(error, { workspaceId: "*", dagId: "*" });
      }
      const dags = this.options.listDags();
      // Historical delivery audits can read entire workflows. Rotate a bounded
      // batch so the watchdog leaves time for Provider streams and local HTTP.
      // ponytail: fallback audits take ceil(DAG count / batch size) ticks;
      // use incremental async audits if a single audit outgrows the UI budget.
      const currentKeys = new Set(dags.map((dag) => executionKey({ workspaceId: dag.workspace_id, dagId: dag.dag_id })));
      for (const key of this.pendingReconciliationChecks) {
        if (!currentKeys.has(key)) this.pendingReconciliationChecks.delete(key);
      }
      for (const key of currentKeys) this.pendingReconciliationChecks.add(key);
      const checkLimit = Math.max(1, this.options.maxReconciliationChecksPerTick ?? dags.length);
      const checkKeys = new Set([...this.pendingReconciliationChecks].slice(0, checkLimit));
      for (const key of checkKeys) this.pendingReconciliationChecks.delete(key);
      const summary: AgentDagSupervisorSummary = {
        scanned: dags.length,
        eligible: 0,
        started: [],
        executed: [],
        already_in_flight: [],
        waiting_human: dags.filter((dag) => dag.status === "waiting_human").map((dag) => dag.dag_id),
        recovered: recovered.map((dag) => dag.dag_id),
      };
      for (const dag of dags) {
        const execute = (dag.status === "ready" || dag.status === "running") && this.options.shouldExecute?.(dag) !== false;
        const input = { workspaceId: dag.workspace_id, dagId: dag.dag_id };
        const key = executionKey(input);
        const reconcile = checkKeys.has(key) && this.options.reconcile && this.options.needsReconciliation?.(dag);
        if (!execute && !reconcile) continue;
        summary.eligible += 1;
        if (this.inFlight.has(key)) {
          summary.already_in_flight.push(dag.dag_id);
          if (reconcile) void this.reconcileOnce(input);
          continue;
        }
        const execution = Promise.resolve()
          .then(async () => {
            if (execute) await this.options.run(input);
            await this.reconcileOnce(input);
          })
          .catch((error) => this.options.onError?.(error, input))
          .finally(() => {
            this.inFlight.delete(key);
          });
        this.inFlight.set(key, execution);
        summary.started.push(dag.dag_id);
        if (execute) summary.executed.push(dag.dag_id);
      }
      return summary;
    } finally {
      this.tickRunning = false;
    }
  }

  activeExecutions(): number {
    return this.inFlight.size;
  }

  private reconcileOnce(input: { workspaceId: string; dagId: string }): Promise<unknown> {
    const key = executionKey(input);
    const existing = this.reconciling.get(key);
    if (existing) return existing;
    const continuation = Promise.resolve().then(() => this.options.reconcile?.(input))
      .catch((error) => this.options.onError?.(error, input))
      .finally(() => this.reconciling.delete(key));
    this.reconciling.set(key, continuation);
    return continuation;
  }

  async waitForIdle(): Promise<void> {
    while (this.inFlight.size || this.reconciling.size) {
      await Promise.allSettled([...this.inFlight.values(), ...this.reconciling.values()]);
    }
  }
}
