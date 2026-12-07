import type { ConversationDesktopCapabilityRequest } from "./conversation-tools.js";
import type { AgentDagBudgetReservation } from "./agent-dag-budget-store.js";
import type { AgentDagExecutionLease } from "./agent-dag-lease-store.js";
import type { WorkflowAuthorityClaim } from "./workflow-authority-store.js";
import type { AgentTurnDispatcher, AgentTurnExecutionBoundary } from "./agent-turn-dispatcher.js";
import type { TurnHandler } from "./agent-dag-runtime-shared.js";
import type { AgentDagNode, AgentDagRecord, AgentTaskRecord } from "./types.js";


export type AgentDagRunnerOptions = {
  turnHandler: TurnHandler;
  /** Optional execution boundary adapter; defaults to the in-process Control Plane adapter. */
  turnDispatcher?: AgentTurnDispatcher;
  workerTurnDispatcher?: AgentTurnDispatcher;
  /**
   * Production callers set this to prevent a missing Worker adapter from
   * silently selecting the in-process compatibility dispatcher.
   */
  requiredExecutionBoundary?: AgentTurnExecutionBoundary;
  onNodeCompleted?: (input: { sessionId: string; dagId: string; nodeId: string; summary: string; reviewerAccepted: boolean }) => void | Promise<void>;
  onNodeActivity?: (input: {
    parentSessionId: string;
    dagId: string;
    parentDagId: string | null;
    nodeId: string;
    taskId: string;
    agentRunId: string | null;
    childSessionId: string | null;
    status: "started" | "waiting_human" | "completed" | "failed" | "cancelled" | "incomplete";
    summary: string;
    agentName: string;
    role: string;
    model: string;
  }) => void | Promise<void>;
  onDagFinished?: (input: { workspaceId: string; sessionId: string; dagId: string; status: AgentDagRecord["status"] }) => void | Promise<void>;
  /**
   * Routes Desktop capability requests (e.g. workspace.authorize) raised by
   * background DAG turns to a connected My Mate Desktop. Session ids are
   * rewritten to the Workspace-owning Session before invocation.
   */
  desktopCapabilityHandler?: (request: ConversationDesktopCapabilityRequest, signal?: AbortSignal) => void | Promise<void>;
  /** Optional preflight check for the sandboxed Artifact Worker before dispatching artifact-producing DAGs. */
  checkArtifactWorkerAvailability?: () => Promise<void>;
  /** Receives errors from asynchronous resume requests that callers cannot await. */
  onError?: (error: unknown, input: { workspaceId: string; dagId: string }) => void;
  ownerId?: string;
  leaseTtlMs?: number;
  /**
   * Waits (seconds) before each automatic retry after a model-service
   * interruption with no completed work; its length is the retry count.
   */
  transportRetryBackoffSeconds?: readonly number[];
};

/**
 * Narrow surface the extracted agent-dag-* modules need from the runner.
 * Extracted modules depend on this interface, never on the class.
 */
export interface AgentDagRunnerHost {
  readonly options: AgentDagRunnerOptions;
  readonly ownerId: string;
  readonly leaseTtlMs: number;
  readonly turnDispatcher: AgentTurnDispatcher;
  readonly running: Set<string>;
  readonly activeDags: Map<string, AgentDagRecord>;
  readonly wakeups: Map<string, () => void>;
  readonly pendingWakeups: Set<string>;
  readonly controllers: Map<string, AbortController>;
  readonly activeLeases: Map<string, AgentDagExecutionLease>;
  readonly activeAuthorities: Map<string, WorkflowAuthorityClaim>;
  readonly resumeAfterStop: Set<string>;
  saveDag(dag: AgentDagRecord, options?: { recovery?: boolean; fork?: boolean }): AgentDagRecord;
  emitNodeActivity(
    dag: AgentDagRecord,
    node: AgentDagNode,
    task: AgentTaskRecord,
    input: {
      agentRunId?: string | null;
      childSessionId?: string | null;
      status: "started" | "waiting_human" | "completed" | "failed" | "cancelled" | "incomplete";
      summary: string;
    },
  ): Promise<void>;
  recoverFailedParentSession(dag: AgentDagRecord, intent: string): void;
  reportBackgroundRunError(error: unknown, input: { workspaceId: string; dagId: string }): void;
  resumeInBackground(input: { workspaceId: string; dagId: string }): void;
  executeNode(dag: AgentDagRecord, node: AgentDagNode, dagSignal: AbortSignal, dagDeadlineMs: number, budgetReservation?: AgentDagBudgetReservation | null, allocatedToolRounds?: number): Promise<void>;
}
