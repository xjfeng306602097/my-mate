import { slugify } from "../utils.js";

export type PlannerNodeRole =
  | "product"
  | "architecture"
  | "research"
  | "frontend"
  | "backend"
  | "implementation"
  | "analyst"
  | "test"
  | "review"
  | "documentation"
  | "deployment"
  | "specialist";

export interface PlannerNodeContract {
  role: PlannerNodeRole;
  phase: number;
  objective: string;
  input_contract: Record<string, unknown>;
  output_contract: Record<string, unknown>;
  acceptance_criteria: string[];
  verification_steps: string[];
}

interface RoleContract {
  phase: number;
  action: string;
  receipts: string[];
  deliverables: string[];
  acceptance: string[];
  verification: string[];
  recordsFiles?: boolean;
}

const ROLE_CONTRACTS: Record<PlannerNodeRole, RoleContract> = {
  product: {
    phase: 10,
    action: "Clarify the goal, scope, user flows, constraints, non-goals, risks, and measurable acceptance baseline",
    receipts: ["mission_brief", "constraints"],
    deliverables: ["scope-brief", "acceptance-baseline"],
    acceptance: [
      "Scope, non-goals, constraints, and user-visible success conditions are explicit.",
      "Risks and acceptance criteria are concrete enough for implementation and test Agents to act on.",
    ],
    verification: ["Check every downstream implementation requirement maps to the scope brief or an explicit constraint."],
  },
  architecture: {
    phase: 20,
    action: "Define the bounded architecture, component responsibilities, interfaces, state flow, and technical risk controls",
    receipts: ["scope_brief", "constraints", "research_report"],
    deliverables: ["architecture-decision", "component-contracts", "risk-register"],
    acceptance: [
      "Component boundaries, dependencies, data flow, and failure boundaries are explicit.",
      "Material architectural decisions include trade-offs and constraints for implementation Agents.",
    ],
    verification: ["Trace each implementation work package to an architecture boundary and declared interface."],
  },
  research: {
    phase: 20,
    action: "Research the relevant facts, constraints, and solution options, citing sources and marking uncertainty",
    receipts: ["mission_brief", "research_questions"],
    deliverables: ["research-report", "source-register"],
    acceptance: [
      "Every material conclusion is traceable to evidence or clearly marked as an assumption.",
      "Trade-offs, constraints, and unresolved uncertainty are recorded for downstream decisions.",
    ],
    verification: ["Open each cited source or evidence item and confirm it supports the associated conclusion."],
  },
  frontend: {
    phase: 30,
    action: "Implement the assigned user interaction, UI states, responsive behavior, and accessibility boundary",
    receipts: ["scope_brief", "api_contract", "upstream_outputs"],
    deliverables: ["frontend-implementation", "ui-state-contract", "frontend-change-summary"],
    acceptance: [
      "The assigned critical user flow works, including loading, empty, error, and waiting states.",
      "Responsive layout and keyboard-accessible interaction are verified for the changed surface.",
    ],
    verification: ["Run the relevant frontend checks and exercise the changed critical flow at desktop and mobile widths."],
    recordsFiles: true,
  },
  backend: {
    phase: 30,
    action: "Implement the assigned service contract, data behavior, error handling, and observability boundary",
    receipts: ["scope_brief", "research_report", "upstream_outputs"],
    deliverables: ["backend-implementation", "api-contract", "backend-change-summary"],
    acceptance: [
      "Service boundaries, validation, failure behavior, and compatibility constraints are covered.",
      "Relevant automated checks pass and the changed contract is documented for downstream consumers.",
    ],
    verification: ["Run the focused backend tests and record the exact command and result."],
    recordsFiles: true,
  },
  implementation: {
    phase: 35,
    action: "Implement the assigned core behavior within the declared architecture and integration boundaries",
    receipts: ["scope_brief", "architecture_decision", "upstream_outputs"],
    deliverables: ["core-implementation", "integration-contract", "implementation-change-summary"],
    acceptance: [
      "Core behavior and boundary conditions satisfy the assigned acceptance criteria.",
      "Changed interfaces, files, and focused verification evidence are recorded for downstream testing.",
    ],
    verification: ["Run the focused implementation checks and record exact commands, results, and affected paths."],
    recordsFiles: true,
  },
  analyst: {
    phase: 40,
    action: "Synthesize upstream results, check consistency and gaps, and produce an evidence-backed decision",
    receipts: ["upstream_outputs", "acceptance_baseline"],
    deliverables: ["analysis-report", "decision-summary"],
    acceptance: [
      "Every conclusion maps to upstream evidence and conflicting evidence is called out.",
      "Open gaps, trade-offs, and the recommended decision are explicit.",
    ],
    verification: ["Cross-check every recommendation against the cited upstream result and acceptance baseline."],
  },
  test: {
    phase: 50,
    action: "Verify the assigned acceptance criteria with focused regression, smoke, and failure-path coverage",
    receipts: ["implementations", "acceptance_baseline", "upstream_outputs"],
    deliverables: ["test-report", "verification-evidence", "defect-list"],
    acceptance: [
      "Commands, results, failures, and environment assumptions are recorded without hiding failed checks.",
      "Critical paths and relevant negative or recovery paths are covered.",
    ],
    verification: ["Execute the declared test commands and preserve their pass/fail evidence; do not modify business behavior while acting as Tester."],
  },
  review: {
    phase: 60,
    action: "Independently review the completed work and evidence, returning a pass/fail decision and blocking findings",
    receipts: ["all_deliverables", "verification_evidence", "acceptance_baseline"],
    deliverables: ["review-decision", "findings"],
    acceptance: [
      "Every acceptance criterion has an explicit evidence mapping and verdict.",
      "Blocking findings, regressions, and missing evidence are not omitted.",
    ],
    verification: ["Re-run or inspect the highest-risk evidence before issuing the final verdict."],
  },
  documentation: {
    phase: 65,
    action: "Document the delivered behavior, setup, decisions, constraints, and operator or user workflow",
    receipts: ["approved_outputs", "verification_evidence", "architecture_decision"],
    deliverables: ["documentation", "usage-guide", "decision-log"],
    acceptance: [
      "Instructions match the verified behavior and do not claim unavailable capabilities.",
      "Setup, usage, constraints, and recovery guidance are complete for the intended reader.",
    ],
    verification: ["Follow the documented primary workflow from a clean starting point and correct any mismatch."],
    recordsFiles: true,
  },
  deployment: {
    phase: 70,
    action: "Validate startup, configuration, health checks, operational handoff, and rollback readiness",
    receipts: ["approved_build", "test_report", "runtime_constraints"],
    deliverables: ["deployment-report", "runbook"],
    acceptance: [
      "A clean startup and health check succeed in the declared environment.",
      "Configuration requirements and rollback steps are executable and documented.",
    ],
    verification: ["Perform a clean-start health check and dry-run the documented rollback boundary."],
    recordsFiles: true,
  },
  specialist: {
    phase: 35,
    action: "Complete the bounded specialist work assigned to this stage and produce a result usable by the next stage",
    receipts: ["mission_brief", "upstream_outputs"],
    deliverables: ["specialist-result", "change-summary"],
    acceptance: [
      "The result directly answers this node's bounded objective.",
      "Outputs and remaining assumptions are explicit enough for the next dependent node to consume.",
    ],
    verification: ["Inspect the produced result against this node's objective and declared output contract."],
    recordsFiles: true,
  },
};

function normalizedRoleToken(value: string): PlannerNodeRole | null {
  const token = value.trim().toLowerCase();
  if (!token) return null;
  if (/product|planner|requirements?/u.test(token)) return "product";
  if (/architect|system design|technical design/u.test(token)) return "architecture";
  if (/research|investigat|discovery|customer/u.test(token)) return "research";
  if (/front[ -]?end|\bui\b|ux|design/u.test(token)) return "frontend";
  if (/back[ -]?end|\bapi\b|server|database/u.test(token)) return "backend";
  if (/implementation|implementer|core logic|engineer/u.test(token)) return "implementation";
  if (/analy|synthesi|insight/u.test(token)) return "analyst";
  if (/\btest|\bqa\b|quality/u.test(token)) return "test";
  if (/review|audit/u.test(token)) return "review";
  if (/document|\bdocs?\b|writer|technical writ/u.test(token)) return "documentation";
  if (/deploy|release|\bops\b|operation/u.test(token)) return "deployment";
  return null;
}

export function resolvePlannerNodeRole(input: {
  requiredRole?: string | null;
  domains?: string[];
  nodeName?: string | null;
  agentName?: string | null;
}): PlannerNodeRole {
  const required = normalizedRoleToken(input.requiredRole || "");
  if (required) return required;
  for (const domain of input.domains || []) {
    const resolved = normalizedRoleToken(domain);
    if (resolved) return resolved;
  }
  return normalizedRoleToken(`${input.nodeName || ""} ${input.agentName || ""}`) || "specialist";
}

function artifactNames(role: PlannerNodeRole, nodeName: string, index: number, names: string[]): string[] {
  const identity = slugify(nodeName).slice(0, 40) || `${role}-${index + 1}`;
  return names.map((name) => `${identity}-${name}`);
}

function receiptSchema(receipts: string[]): Record<string, unknown> {
  return {
    type: "object",
    properties: Object.fromEntries(receipts.map((name) => [name, {
      description: `Receipt supplied by the Orchestrator or a declared dependency: ${name.replaceAll("_", " ")}.`,
    }])),
    // Mission inputs and upstream results are injected by the Runner outside
    // state_input. They are receipts for the Agent prompt, not mandatory DAG
    // state keys unless a future planner emits explicit state mappings.
    required: [],
  };
}

function outputSchema(expectedArtifacts: string[], recordsFiles: boolean): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    summary: { type: "string", description: "Concise account of the completed bounded work." },
    deliverables: {
      type: "array",
      items: { type: "string" },
      description: "Produced deliverables, using the names declared in expected_artifacts.",
    },
    evidence: {
      type: "array",
      items: {
        type: "object",
        properties: {
          kind: { type: "string" },
          command_or_path: { type: "string" },
          result: { type: "string" },
        },
        required: ["kind", "result"],
      },
    },
  };
  if (recordsFiles) {
    properties.files = {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: { type: "string" },
          change_type: { type: "string", enum: ["added", "modified", "deleted"] },
          summary: { type: "string" },
        },
        required: ["path", "change_type", "summary"],
      },
      description: "Files created, modified, or deleted during this node.",
    };
  }
  return {
    type: "object",
    properties,
    // Keep the contract advisory for legacy providers and deterministic test
    // handlers. The Runner still records and displays the declared fields;
    // providers that support structured output can return the full shape.
    required: [],
    // Logical deliverable labels are not expected_artifacts: the Runner
    // reserves that field for real, durable attachment references.
    deliverable_labels: expectedArtifacts,
  };
}

export function buildPlannerNodeContract(input: {
  requiredRole?: string | null;
  domains?: string[];
  nodeName: string;
  agentName?: string | null;
  missionObjective: string;
  index: number;
}): PlannerNodeContract {
  const role = resolvePlannerNodeRole(input);
  const contract = ROLE_CONTRACTS[role];
  const domainScope = (input.domains || []).filter(Boolean).slice(0, 3).join(", ");
  const scope = domainScope ? ` Scope: ${domainScope}.` : "";
  const expectedArtifacts = artifactNames(role, input.nodeName, input.index, contract.deliverables);
  return {
    role,
    phase: contract.phase,
    objective: `${contract.action} for stage "${input.nodeName}".${scope} Deliver ${expectedArtifacts.join(", ")}; do not take ownership of work assigned to other stages.`.slice(0, 32_000),
    input_contract: receiptSchema(contract.receipts),
    output_contract: outputSchema(expectedArtifacts, contract.recordsFiles === true),
    acceptance_criteria: contract.acceptance,
    verification_steps: contract.verification,
  };
}
