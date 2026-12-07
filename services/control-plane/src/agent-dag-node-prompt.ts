// Prompt, handoff bundle, and review-evidence assembly for Agent DAG node dispatches.
import { createHash } from "node:crypto";
import { getAgentTask, saveAgentDag } from "./agent-orchestration-store.js";
import { workspaceScopesForSession } from "./conversation-tools.js";
import type { AgentDagNode, AgentDagRecord, AgentDependencyResultBundle, AgentRunRecord, AgentTaskRecord, SessionRecord } from "./types.js";
import { isPlainObject, nowIso } from "./utils.js";
import { normalizeContractSchema } from "./dag-state-contract.js";
import { requiredTextDownloadExtension } from "./agent-task-file-contract.js";
import { DEPENDENCY_SOURCE_READ_GUIDANCE, DEPENDENCY_WORKSPACE_RECEIPT_GUIDANCE } from "./dependency-result-content.js";
import { optionalWorkspaceInputPaths } from "./workspace-path-guard.js";
import { consumeAgentTaskInstructions, formatAgentTaskInstructionForModel } from "./agent-task-instruction-store.js";
import { inheritedTaskSources, nodeExecutionContractPrompt, projectInheritedDependencyBundle, taskContextPrompt } from "./agent-task-context.js";
import { dependencySelectionSource } from "./agent-dependency-processing.js";
import { dependencySelections } from "./agent-dependency-contract.js";
import { researchRequirements } from "./research-findings.js";
import { artifactRecoveryContractDigest, canResumePreparedArtifact, preparedArtifactAction } from "./conversation-artifact-recovery.js";
import { reviewerOutputContract } from "./agent-reviewer-contract.js";
import { runtimeNodeStatePath } from "./dag-definition-runtime-adapter.js";
import type { AgentTurnDispatcher } from "./agent-turn-dispatcher.js";
import { WRITE_TOOLS, activeLeaseFence } from "./agent-dag-runtime-shared.js";
import { allowedTools, runtimeCapabilityPrompt, completionFeedbackPrompt } from "./agent-dag-task-context.js";
import { valueAtPath } from "./agent-dag-routing.js";
import { taskFileInstructions, expectedTaskArtifacts } from "./agent-dag-completion.js";
import { bindReviewerResults, reviewerEvidenceBundle, jsonByteLength, unboundedDependencyResultBundle, projectNativeDependencyResults, dependencyResultManifestBundle, reviewedTaskIds, type ReviewerInputSelection } from "./agent-dag-dependencies.js";
import { agentEvidenceMode, type AgentEvidenceMode } from "./agent-dag-acceptance.js";
import { workerDependencyBundleValidationError } from "./agent-dag-scheduler.js";
import { compactStateInputMap, compactStateInputValue, webResearchEfficiencyPrompt } from "./agent-dag-context-compactor.js";
import { quorumCoveragePrompt } from "./agent-dag-quorum-policy.js";

export interface PreparedNodeDispatchPrompt {
  executableOutputContract: Record<string, unknown> | null;
  collectsResearch: boolean;
  reviewedNodes: AgentDagNode[];
  reviewerInputs: ReviewerInputSelection[];
  effectiveReviewEvidenceMode: AgentEvidenceMode;
  content: string;
  dispatchContent: string;
  remainingBudget: string;
  assignmentDigest: string;
  artifactDigest: string;
  resumeArtifactActionId: string | undefined;
}

export function prepareNodeDispatchPrompt(input: {
  dag: AgentDagRecord;
  node: AgentDagNode;
  task: AgentTaskRecord;
  session: SessionRecord;
  harness: string | null;
  turnDispatcher: AgentTurnDispatcher;
  executionToolRoundLimit: number;
  resumedToolRounds: number;
  dispatchRuntimeSeconds: number;
  explicitBlockedRetry: boolean;
  runtimeContinuation?: boolean;
  steeringContinuation?: boolean;
  recoveryRun: AgentRunRecord | null;
  ordinaryCompletion: boolean;
  completionContinuation: boolean;
}): PreparedNodeDispatchPrompt {
  const {
    dag,
    node,
    task,
    session,
    harness,
    turnDispatcher,
    executionToolRoundLimit,
    resumedToolRounds,
    dispatchRuntimeSeconds,
    explicitBlockedRetry,
    runtimeContinuation = false,
    steeringContinuation = false,
    recoveryRun,
    ordinaryCompletion,
    completionContinuation,
  } = input;

  const rawStateInput = Object.fromEntries(
    Object.entries(node.state_input).map(([name, statePath]) => [name, valueAtPath(dag.state, runtimeNodeStatePath(dag, statePath))]),
  );
  const textOnly = Boolean(harness);
  // Tool-capable nodes rely on taskContextPrompt's 16KB snapshot offloading
  // (losslessly readable via agent_task_context_read). Only compact stateInput
  // upfront for text-only external harnesses that cannot call tools.
  const stateInput = textOnly ? compactStateInputMap(rawStateInput) : rawStateInput;
  const missionInputs = isPlainObject(task.context.mission_inputs) ? task.context.mission_inputs : {};
  const inheritedSources = inheritedTaskSources(session, task.context.context_inheritance ?? node.metadata.context_inheritance, allowedTools(dag, task, node));
  const missionContext = taskContextPrompt(dag, task, stateInput, missionInputs, inheritedSources);
  // Re-evaluate allowedTools AFTER taskContextPrompt so large externalized
  // snapshots automatically include agent_task_context_read.
  const nodeAllowedTools = allowedTools(dag, task, node);
  const workspaceScopes = [...new Set(workspaceScopesForSession(session).map((scope) => JSON.stringify(scope)))].map((scope) => JSON.parse(scope));
  const nodeContract = nodeExecutionContractPrompt(dag, task, nodeAllowedTools) + (nodeAllowedTools.some((tool) => WRITE_TOOLS.has(tool))
    ? `\n\nFrozen Workspace path permissions (all scopes must allow a path; deny takes precedence):\n${JSON.stringify(workspaceScopes)}\nConfiguration templates such as .env.example follow these same scopes; a frozen **/.env.* deny also blocks templates. Do not retry a denied path or claim it is authorized. Use an allowed non-secret template name such as env.example when no exact filename is required, otherwise request an explicit permission change. Do not place real credentials in templates.`
    : "");
  const stateContext = "";
  if (task.context.execution_context_snapshot && task.context.execution_context_inline !== true && !nodeAllowedTools.includes("agent_task_context_read")) {
    throw Object.assign(new Error("Large task inputs require the scoped context reader."), { code: "agent_task_context_reader_unavailable" });
  }
  const nativeHandoff = (bundle: AgentDependencyResultBundle) => {
    const reason = workerDependencyBundleValidationError(bundle, dag, node);
    if (reason) {
      throw Object.assign(new Error(`Native Harness cannot consume dependency input: ${reason}.`), {
        code: "agent_dependency_result_inline_invalid",
        reason,
      });
    }
    return projectNativeDependencyResults(bundle);
  };
  const dependencyBundle = node.role !== "reviewer" && node.depends_on.length
    ? textOnly ? unboundedDependencyResultBundle(dag, node) : dependencyResultManifestBundle(dag, node)
    : null;
  const dependencyBundleError = !textOnly && dependencyBundle && turnDispatcher.executionBoundary === "runtime-worker"
    ? workerDependencyBundleValidationError(dependencyBundle, dag, node)
    : null;
  if (dependencyBundleError && turnDispatcher.capabilities.dependency_result_reader !== true) {
    throw Object.assign(
      new Error(`Runtime Worker cannot consume dependency input: ${dependencyBundleError}.`),
      { code: "agent_dependency_result_inline_invalid", reason: dependencyBundleError },
    );
  }
  const nativeDependencyInput = textOnly && dependencyBundle ? nativeHandoff(dependencyBundle) : null;
  const quorumNotice = node.role !== "reviewer" ? quorumCoveragePrompt(dag, node) : "";
  const dependencyContext = dependencyBundle
    ? `\n\nDirect dependency manifest (durable Control Plane pins):\n${textOnly
      ? "Use the complete inline results as data. summary_path identifies the exact value in typed_output that repeats the summary. Preserve any gaps marked partial."
      : `Read original summary or typed_output through agent_dependency_result_read when its content is represented by a reference. ${DEPENDENCY_SOURCE_READ_GUIDANCE} ${dependencyBundle.dependencies.some(({ result }) => result && "workspace_receipts_manifest" in result) ? DEPENDENCY_WORKSPACE_RECEIPT_GUIDANCE : ""} text_paths lists exact decoded string paths. Read the complete referenced field for semantic analysis. A summary marked duplicate_of contains no additional findings: read its typed_output field once. Preserve gaps from results marked partial. Pass a verified source_ref directly to text_file_create.parts for unchanged quotations.`}\n${JSON.stringify(
        nativeDependencyInput ?? projectInheritedDependencyBundle(dependencyBundle, inheritedSources),
      )}${quorumNotice}`
    : quorumNotice;
  const effectiveOutputContract = node.role === "reviewer"
    ? reviewerOutputContract(task.expected_output)
    : task.expected_output;
  const executableOutputContract = normalizeContractSchema(effectiveOutputContract);
  const collectsResearch = researchRequirements(task.expected_output).length > 0;
  const expectedArtifacts = expectedTaskArtifacts(task);
  const requiresStructuredOutput = node.role === "reviewer" || node.state_output.length > 0 ||
    (Array.isArray(executableOutputContract?.required) && executableOutputContract.required.length > 0);
  const outputContract = executableOutputContract && requiresStructuredOutput
    ? `\n\nReturn a JSON object matching this output schema:\n${JSON.stringify(executableOutputContract, null, 2)}${collectsResearch ? " Include research_findings as a separate top-level evidence field." : ""}`
    : collectsResearch ? "\n\nPresent the findings in the requested format and include the evidence JSON at the end." : "\n\nReturn the completed work as a normal reply in the requested format. No JSON wrapper or self-review is required.";
  const textDownloadExtension = requiredTextDownloadExtension(task.expected_output, taskFileInstructions(task));
  const requiredSources = dependencySelections(task.expected_output.required_source_inclusions)
    .map((selection) => dependencySelectionSource(session, selection));
  const sourceInclusionContract = requiredSources.length
    ? `\n\nRequired full-source inclusion contract: include every listed source unchanged together in the final downloadable file. These full-field references include the exact original tail; use them directly in text_file_create.parts. Never replace a full reference with a marker-selected excerpt or retype its tail. For semantic analysis read full content unless it is already inherited in frozen task inputs.\n${JSON.stringify(requiredSources.map(({ source, source_ref }) => ({ source, source_ref })))}`
    : "";
  const deliverableContract = sourceInclusionContract + (expectedArtifacts.length
    ? `\n\nExpected deliverables: ${expectedArtifacts.join(", ")}. Create real artifacts when the task and available tools require files; otherwise return auditable result evidence without inventing attachment references.`
    : "") + (textDownloadExtension
    ? `\n\nRequired downloadable file: .${textDownloadExtension}. Call text_file_create with output_name and complete content or ordered parts. Combine new analysis {text} with existing source {source_ref}; the backend inserts exact text without a model copy. mode=complete returns full content AND a full-field source_ref in one call, with optional numbering checks and intentional excerpt references. Use the full reference for complete verbatim inclusion, never a marker-selected excerpt or manually retyped tail. mode=inspect without selectors returns the full reference only when content is already available; pages remain available for larger sources. For structured typed_output use its exact decoded string path, not escaped JSON. Inherited full sources in frozen inputs are already available: reuse their source_ref without another read. Batch necessary reads and prepare every required part before publishing once. Deliberate requested revisions remain possible. Then reference download_url without another report or summary. Inline Markdown or JSON report_file alone is not a persisted file. Do not use DOCX/PDF tools for this text file.`
    : "");
  const reviewedIds = reviewedTaskIds(task, dag, node);
  const reviewedNodes = reviewedIds.flatMap((taskId) => {
    const reviewedNode = dag.nodes.find((candidate) => candidate.task_id === taskId);
    return reviewedNode ? [reviewedNode] : [];
  });
  const reviewedTasks = reviewedIds.flatMap((taskId) => {
    const reviewedTask = getAgentTask(dag.workspace_id, taskId);
    return reviewedTask ? [reviewedTask] : [];
  });
  const reviewerInputs = node.role === "reviewer"
    ? bindReviewerResults(dag, node, reviewedIds)
    : [];
  const acceptanceCriteria = node.role === "reviewer"
    ? [...new Set([...reviewedTasks.flatMap((reviewedTask) => reviewedTask.acceptance_criteria || []), ...(task.acceptance_criteria || [])])]
    : task.acceptance_criteria || [];
  const verificationSteps = node.role === "reviewer"
    ? [...new Set([...reviewedTasks.flatMap((reviewedTask) => reviewedTask.verification_steps || []), ...(task.verification_steps || [])])]
    : task.verification_steps || [];
  const acceptanceContract = acceptanceCriteria.length || verificationSteps.length
    ? `\n\nAcceptance criteria:\n${acceptanceCriteria.map((item, index) => `${index + 1}. ${item}`).join("\n")}\n\nVerification steps:\n${verificationSteps.map((item, index) => `${index + 1}. ${item}`).join("\n")}`
    : "";
  const reviewFeedback = task.context.review_feedback
    ? `\n\nReviewer feedback from the previous attempt:\n${JSON.stringify(compactStateInputValue(task.context.review_feedback), null, 2)}\nResolve every required revision before returning.`
    : "";
  const businessReworkPrompt = node.rework
    ? `\n\nExplicit business revision policy: ${JSON.stringify({ ...node.rework, allowed_target_node_ids: node.rework.allowed_target_node_ids.map((target) => { const candidate = dag.nodes.find((item) => item.node_id === target); return candidate?.definition_node_id || candidate?.metadata.definition_node_id || target; }) })}\nIf changes are needed, return the selected allowed target IDs in ${node.rework.target_node_ids_path || "the declared output"}, with actionable findings. The scheduler will run those workers and return here for review. Do not call subagent_followup on completed workers or promise unexecuted revisions. Human feedback in review_feedback must be addressed before approval.`
    : "";
  const controlledLoopFeedback = task.context.controlled_loop_feedback
    ? `\n\nControlled loop feedback from the previous iteration:\n${JSON.stringify(compactStateInputValue(task.context.controlled_loop_feedback), null, 2)}\nProduce a materially improved result and satisfy the loop completion condition.`
    : "";
  const completionFeedback = completionFeedbackPrompt(task.context.completion_feedback);
  const optionalInputs = optionalWorkspaceInputPaths(node.metadata.optional_workspace_inputs);
  const mandatoryInputs = optionalWorkspaceInputPaths(node.metadata.required_workspace_inputs);
  const optionalInputPrompt = optionalInputs.length
    ? `\n\nThe approved plan permits partial delivery if these exact workspace files are missing: ${JSON.stringify(optionalInputs)}. Read them normally with workspace_read_text. If the tool reports workspace_path_not_found for one of them, report that gap, keep any available facts, and do not retry or infer the missing contents. Other failures and other paths remain required.`
    : "";
  const requiredInputPrompt = mandatoryInputs.length
    ? `\n\nRequired workspace inputs: ${JSON.stringify(mandatoryInputs)}. Use workspace_read_text and obtain a successful read of every listed path before completing. Report any unavailable required file; do not substitute upstream summaries or inferred values.`
    : "";
  const remainingBudget = `\n\nNode execution limits: ${Math.max(0, executionToolRoundLimit - resumedToolRounds)} tool rounds in this dispatch and ${dispatchRuntimeSeconds} runtime seconds remain.${task.budget.tool_round_slice ? ` The task has ${Math.max(0, task.budget.max_tool_rounds - resumedToolRounds)} authorized tool rounds remaining across dispatches; the scheduler can continue this same conversation within the shared DAG budget. A dispatch boundary is not a request to shorten or abandon the deliverable.` : ""} Complete the assigned acceptance criteria first. Fetch auxiliary details only when required; identify unavailable optional fields without inventing them. Stop research once required evidence is sufficient.${webResearchEfficiencyPrompt(nodeAllowedTools)} These limits apply across automatic corrections.`;
  const workspaceRecovery = task.context.workspace_recovery
    ? `\n\nPersisted Workspace recovery checkpoint (authoritative Control Plane evidence):\n${JSON.stringify(task.context.workspace_recovery, null, 2)}\nResume from the persisted Workspace state. Do not repeat successful actions listed above. Retry only the failed or unfinished work after its prerequisite is available.`
    : "";
  const instructions = consumeAgentTaskInstructions(session);
  task.context = getAgentTask(dag.workspace_id, task.task_id)?.context || task.context;
  const followupInstruction = instructions.length
    ? `\n\nSubagent instructions:\n${instructions.map((item) => formatAgentTaskInstructionForModel(item, { includeMetadata: true })).join("\n\n")}`
    : "";
  const reviewerEvidence = node.role === "reviewer"
    ? reviewerEvidenceBundle(dag, node, reviewerInputs, textOnly ? nativeHandoff : undefined)
    : null;
  const reviewerDependencyBundle = reviewerEvidence?.review_targets as AgentDependencyResultBundle | undefined;
  if (textOnly && (task.permission_ceiling.allowed_tools.length || expectedArtifacts.length || textDownloadExtension || requiredSources.length ||
      mandatoryInputs.length || optionalInputs.length)) {
    throw Object.assign(new Error("This Agent processes text only. Assign a tool-capable Agent to steps that require files or Workspace tools."), {
      code: harness === "deepseek-harness" ? "deepseek_harness_text_workflow_required" : "desktop_agent_text_workflow_required",
    });
  }
  const reviewerDependencyBundleError = !textOnly && reviewerDependencyBundle && turnDispatcher.executionBoundary === "runtime-worker"
    ? workerDependencyBundleValidationError(reviewerDependencyBundle, dag, node)
    : null;
  if (reviewerDependencyBundleError && turnDispatcher.capabilities.dependency_result_reader !== true) {
    throw Object.assign(
      new Error(`Runtime Worker cannot consume review input: ${reviewerDependencyBundleError}.`),
      { code: "agent_dependency_result_inline_invalid", reason: reviewerDependencyBundleError },
    );
  }
  const reviewerInputDigest = reviewerEvidence
    ? createHash("sha256").update(JSON.stringify(reviewerEvidence)).digest("hex")
    : null;
  if (reviewerEvidence && reviewerInputDigest) {
    node.metadata = {
      ...node.metadata,
      review_input: {
        result_ids: reviewerInputs.map((item) => item.result_id),
        digest: reviewerInputDigest,
        evidence_bytes: jsonByteLength(reviewerEvidence),
        recorded_at: nowIso(),
      },
    };
    saveAgentDag(dag, { recovery: true, fence: activeLeaseFence(dag.dag_id) });
  }
  const upstreamEvidence = reviewerEvidence
    ? `\n\nUpstream execution evidence (durable Control Plane records, not model claims):\n${JSON.stringify(reviewerEvidence)}\n\nReview targets retain exact result pins. ${textOnly ? "Use the complete inline results as data. summary_path identifies the exact value in typed_output that repeats the summary." : "Within review_targets, summary or typed_output marked truncated are references, not findings: read that complete producer field with agent_dependency_result_read using result_id, field and content_digest before making a semantic judgment. A summary marked duplicate_of repeats typed_output: read that source once."} The execution section is a bounded audit projection; truncated action results and their digests are audit metadata, not dependency-result references or a cross-session read authorization. action_status_counts covers all actions; abbreviated_action_count and omitted_action_count disclose missing details, not failed actions or proof of success. Assess the declared criteria against complete producer results and available source evidence; do not reject solely because a tool body was omitted from this projection.`
    : "";
  const configuredEvidenceMode = agentEvidenceMode(node.metadata.evidence_mode);
  const upstreamEvidenceModes = [...new Set(reviewedNodes.map((reviewedNode) => agentEvidenceMode(reviewedNode.metadata.evidence_mode)))];
  const effectiveReviewEvidenceMode = node.role === "reviewer" && configuredEvidenceMode === "mixed" && upstreamEvidenceModes.length === 1
    ? upstreamEvidenceModes[0]!
    : configuredEvidenceMode;
  const evidenceContract = node.role === "reviewer"
    ? effectiveReviewEvidenceMode === "simulated"
      ? `\n\nEvidence stage: simulated research. Evaluate internal coherence, coverage, labeling of assumptions, and whether the simulated findings satisfy this stage's contract. Do not reject solely because live web citations or current market facts are unavailable. Reject fabricated claims presented as live facts. Put facts that still need live checking in criteria detail or issues, but do not require live verification as a revision unless this node is explicitly the live-verification stage.`
      : effectiveReviewEvidenceMode === "live_verified"
        ? `\n\nEvidence stage: live factual verification. Require auditable current sources or durable tool evidence for factual claims; simulated assumptions alone do not satisfy this stage.`
        : `\n\nEvidence stage: mixed. Distinguish simulated assumptions from live-verified facts and evaluate each against its declared evidence level.`
    : configuredEvidenceMode === "simulated"
      ? `\n\nEvidence mode: simulated. Produce a clearly labeled scenario analysis, identify assumptions, and never present simulated findings as current live facts. List claims that need later factual verification.`
      : configuredEvidenceMode === "live_verified"
        ? `\n\nEvidence mode: live factual verification. Use available research tools and return auditable source identifiers for current factual claims; do not substitute simulated assumptions.`
        : `\n\nUse actual evidence where available and state material uncertainty. Return the useful result naturally; no separate evidence classification or quality verdict is required.`;
  const content = node.role === "reviewer"
    ? `${nodeContract}${missionContext}${stateContext}${outputContract}${deliverableContract}${acceptanceContract}${upstreamEvidence}${reviewFeedback}${businessReworkPrompt}${completionFeedback}${followupInstruction}${evidenceContract}\n\nReturn exactly one raw JSON object with: verdict ('accepted' or 'rejected'), criteria [{name, passed, detail}], issues (an array of strings), and required_revisions (an array of strings). Include every field declared by the output schema using its exact field name. Treat the upstream execution evidence above as authoritative Control Plane evidence. The evidence_snapshot_revision is the bundle assembly version and naturally advances after node completion; do not reject solely because an upstream result cites an earlier revision. Do not use Markdown or add prose before or after the JSON.`
    : `The DAG Proposal has been confirmed and this is an execution turn. Perform the assigned work now; do not return another Proposal or merely announce future work.\n\n${runtimeCapabilityPrompt(dag, task, node)}\n\n${nodeContract}${missionContext}${stateContext}${dependencyContext}${requiredInputPrompt}${optionalInputPrompt}${outputContract}${deliverableContract}${acceptanceContract}${reviewFeedback}${businessReworkPrompt}${controlledLoopFeedback}${completionFeedback}${workspaceRecovery}${followupInstruction}${evidenceContract}`;
  const assignmentDigest = createHash("sha256").update(content.replace(completionFeedback, "")).digest("hex");
  const artifactDigest = artifactRecoveryContractDigest(task, node, followupInstruction);
  const prepared = (explicitBlockedRetry || runtimeContinuation) && recoveryRun && turnDispatcher.executionBoundary === "control-plane-in-process"
    ? preparedArtifactAction(session.session_id)
    : null;
  const resumeArtifactActionId = prepared && recoveryRun && canResumePreparedArtifact({
    task,
    node,
    previousRun: recoveryRun,
    digest: artifactDigest,
    action: prepared,
    steering: followupInstruction,
  }) ? prepared.action_id : undefined;
  const dispatchContent = ordinaryCompletion && (
    (completionContinuation && recoveryRun?.metadata.assignment_digest === assignmentDigest) ||
    (steeringContinuation && Boolean(followupInstruction))
  )
    ? `Continue the unfinished assignment for node ${node.node_id} in this same conversation. The frozen task contract, dependency pins, model route and permissions are unchanged; use the existing messages and receipts instead of repeating completed work.${completionFeedback}${followupInstruction}`
    : content;

  return {
    executableOutputContract,
    collectsResearch,
    reviewedNodes,
    reviewerInputs,
    effectiveReviewEvidenceMode,
    content,
    dispatchContent,
    remainingBudget,
    assignmentDigest,
    artifactDigest,
    resumeArtifactActionId,
  };
}
