import type { AgentDagRecord } from "./types.js";

export interface AgentDagSupervisorSummary {
  scanned: number;
  eligible: number;
  started: string[];
  already_in_flight: string[];
  waiting_human: string[];
  recovered: string[];
}

export interface AgentDagSupervisorOptions {
  listDags: () => AgentDagRecord[];
  recoverInterrupted: () => AgentDagRecord[];
  run: (input: { workspaceId: string; dagId: string }) => Promise<unknown>;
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
  private tickRunning = false;

  constructor(private readonly options: AgentDagSupervisorOptions) {}

  superviseOnce(): AgentDagSupervisorSummary {
    if (this.tickRunning) {
      return {
        scanned: 0,
        eligible: 0,
        started: [],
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
      const summary: AgentDagSupervisorSummary = {
        scanned: dags.length,
        eligible: 0,
        started: [],
        already_in_flight: [],
        waiting_human: dags.filter((dag) => dag.status === "waiting_human").map((dag) => dag.dag_id),
        recovered: recovered.map((dag) => dag.dag_id),
      };
      for (const dag of dags) {
        if (dag.status !== "ready" && dag.status !== "running") continue;
        summary.eligible += 1;
        const input = { workspaceId: dag.workspace_id, dagId: dag.dag_id };
        const key = executionKey(input);
        if (this.inFlight.has(key)) {
          summary.already_in_flight.push(dag.dag_id);
          continue;
        }
        const execution = Promise.resolve()
          .then(() => this.options.run(input))
          .catch((error) => this.options.onError?.(error, input))
          .finally(() => {
            this.inFlight.delete(key);
          });
        this.inFlight.set(key, execution);
        summary.started.push(dag.dag_id);
      }
      return summary;
    } finally {
      this.tickRunning = false;
    }
  }

  activeExecutions(): number {
    return this.inFlight.size;
  }

  async waitForIdle(): Promise<void> {
    await Promise.allSettled([...this.inFlight.values()]);
  }
}
