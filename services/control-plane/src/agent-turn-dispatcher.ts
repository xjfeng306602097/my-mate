import type {
  ConversationStreamTurnInput,
  ConversationStreamTurnResult,
} from "./app.js";

export const AGENT_TURN_CONTRACT_VERSION = 1 as const;

export type AgentTurnExecutionBoundary =
  | "control-plane-in-process"
  | "runtime-worker";

export interface AgentTurnContractCapabilities {
  stream_delta: boolean;
  reasoning_delta: boolean;
  tool_progress: boolean;
  checkpoint: boolean;
  completion_contract: boolean;
  desktop_capability: boolean;
  /** Receives a complete, immutable dependency bundle in the turn input. */
  dependency_result_inline?: boolean;
  /** Can resolve compacted dependency page references from Control Plane storage. */
  dependency_result_reader?: boolean;
}

export interface AgentTurnDispatcher {
  readonly kind: string;
  readonly executionBoundary: AgentTurnExecutionBoundary;
  readonly contractVersion: typeof AGENT_TURN_CONTRACT_VERSION;
  readonly capabilities: AgentTurnContractCapabilities;
  dispatch(input: ConversationStreamTurnInput): Promise<ConversationStreamTurnResult>;
}

export class InProcessAgentTurnDispatcher implements AgentTurnDispatcher {
  readonly kind = "control-plane-in-process";
  readonly executionBoundary = "control-plane-in-process" as const;
  readonly contractVersion = AGENT_TURN_CONTRACT_VERSION;
  readonly capabilities: AgentTurnContractCapabilities = Object.freeze({
    stream_delta: true,
    reasoning_delta: true,
    tool_progress: true,
    checkpoint: true,
    completion_contract: true,
    desktop_capability: true,
    dependency_result_inline: true,
    dependency_result_reader: true,
  });

  constructor(
    private readonly turnHandler: (
      input: ConversationStreamTurnInput,
    ) => Promise<ConversationStreamTurnResult>,
  ) {}

  dispatch(input: ConversationStreamTurnInput): Promise<ConversationStreamTurnResult> {
    return this.turnHandler(input);
  }
}

export function assertAgentTurnDispatcherContract(
  dispatcher: AgentTurnDispatcher,
): void {
  if (dispatcher.contractVersion !== AGENT_TURN_CONTRACT_VERSION) {
    throw Object.assign(new Error("Unsupported Agent turn contract version."), {
      code: "agent_turn_contract_unsupported",
      contract_version: dispatcher.contractVersion,
    });
  }
  if (!dispatcher.kind || !dispatcher.executionBoundary) {
    throw Object.assign(new Error("Agent turn dispatcher identity is required."), {
      code: "agent_turn_dispatcher_identity_missing",
    });
  }
  const requiredCapabilities: Array<keyof AgentTurnContractCapabilities> = [
    "stream_delta",
    "reasoning_delta",
    "tool_progress",
    "completion_contract",
  ];
  const missing = requiredCapabilities.filter((capability) => dispatcher.capabilities[capability] !== true);
  if (missing.length) {
    throw Object.assign(new Error(`Agent turn dispatcher is missing required capabilities: ${missing.join(", ")}.`), {
      code: "agent_turn_capability_missing",
      missing_capabilities: missing,
    });
  }
}

/**
 * A caller that owns the execution boundary must make it explicit. In
 * particular, a production workflow must never silently fall back to the
 * Control Plane implementation merely because its Worker adapter was omitted.
 */
export function assertAgentTurnDispatcherExecutionBoundary(
  dispatcher: AgentTurnDispatcher,
  requiredBoundary: AgentTurnExecutionBoundary,
): void {
  if (dispatcher.executionBoundary === requiredBoundary) return;
  throw Object.assign(
    new Error(
      `Agent turn dispatcher ${dispatcher.kind} uses ${dispatcher.executionBoundary}, but ${requiredBoundary} is required.`,
    ),
    {
      code: "agent_turn_execution_boundary_required",
      required_execution_boundary: requiredBoundary,
      actual_execution_boundary: dispatcher.executionBoundary,
      dispatcher_kind: dispatcher.kind,
    },
  );
}

/**
 * DAG turns need a durable recovery point. Keep this separate from the
 * generic conversation contract because a direct conversation may still be
 * useful with a dispatcher that only streams a completed turn.
 */
export function assertAgentTurnDispatcherDagCapabilities(
  dispatcher: AgentTurnDispatcher,
): void {
  const required: Array<keyof AgentTurnContractCapabilities> = ["checkpoint"];
  const missing = required.filter((capability) => dispatcher.capabilities[capability] !== true);
  if (missing.length) {
    throw Object.assign(
      new Error(`Agent DAG dispatcher is missing required capabilities: ${missing.join(", ")}.`),
      {
        code: "agent_dag_turn_capability_missing",
        missing_capabilities: missing,
        dispatcher_kind: dispatcher.kind,
        execution_boundary: dispatcher.executionBoundary,
      },
    );
  }
}
