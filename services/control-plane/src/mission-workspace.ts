import type {
  MissionCheckpoint,
  MissionOutput,
  MissionPipeline,
  MissionSnapshot,
  MissionSpecContract,
  MissionSpecSummary,
  MissionStageSummary,
  MissionWorkspaceSection,
  SessionMessageKind,
  SessionMessageRecord,
  SessionRecord,
  RunRouteSnapshot,
  RouteCompareOption,
  WorkspaceArtifactSurface,
} from "./types.js";
import { isPlainObject } from "./utils.js";

export const MISSION_WORKSPACE_CONTRACT_VERSION = 1;

type PlanOptionValue = RouteCompareOption;

type MissionPlanContext = {
  latestPlanningMessage: SessionMessageRecord | null;
  confirmedPlanningMessage: SessionMessageRecord | null;
  activePlanningMessage: SessionMessageRecord | null;
  activePlanOption: PlanOptionValue | null;
  activePlanContent: Record<string, unknown> | null;
  latestPlanRevision: number | null;
  sourceRevision: number | null;
  sourceOption: PlanOptionValue | null;
};

export type MissionWorkspaceProjection = {
  missionSpec: MissionSpecSummary;
  missionSpecContract: MissionSpecContract;
  missionSnapshot: MissionSnapshot;
};

function alternativePlanExists(message: SessionMessageRecord): boolean {
  return message.kind === "plan_options_card" && isPlainObject(message.content.alternative);
}

function isExecutionAnchoredSessionStatus(status: SessionRecord["status"]): boolean {
  return ["running", "waiting_human", "completed", "failed", "cancelled"].includes(status);
}

function resolvePlanningMessageOption(
  message: SessionMessageRecord | null,
  fallbackOption?: PlanOptionValue | null,
): PlanOptionValue | null {
  if (!message) {
    return null;
  }
  if (message.kind === "plan_options_card") {
    if (message.content.selected_option === "alternative") {
      return "alternative";
    }
    if (fallbackOption === "alternative" && isPlainObject(message.content.alternative)) {
      return "alternative";
    }
    return "primary";
  }
  if (message.kind === "plan_card") {
    return "primary";
  }
  return null;
}

function isPlanOptionValue(value: unknown): value is PlanOptionValue {
  return value === "primary" || value === "alternative";
}

function extractPlanningOptionContent(
  message: SessionMessageRecord | null,
  option: PlanOptionValue | null,
): Record<string, unknown> | null {
  if (!message || !option) {
    return null;
  }
  if (message.kind === "plan_options_card") {
    const content = option === "alternative" ? message.content.alternative : message.content.primary;
    return isPlainObject(content) ? content : null;
  }
  if (message.kind === "plan_card" && option === "primary") {
    return message.content;
  }
  return null;
}

function isMetaDraftChoiceQuestion(question: string): boolean {
  return /draft a DAG first|go straight to full plan options/i.test(question);
}

function getConversationMessageText(message: SessionMessageRecord | null): string | null {
  if (!message) {
    return null;
  }

  if (message.kind === "orchestrator_turn") {
    if (typeof message.content.narrative_reply === "string" && message.content.narrative_reply.trim()) {
      return message.content.narrative_reply.trim();
    }
    if (typeof message.content.summary === "string" && message.content.summary.trim()) {
      return message.content.summary.trim();
    }
  }

  if (message.kind === "text" && typeof message.content.text === "string" && message.content.text.trim()) {
    return message.content.text.trim();
  }

  return null;
}

function isConversationTextMessage(message: SessionMessageRecord): boolean {
  return (
    message.kind === "text" ||
    message.kind === "system" ||
    message.kind === "orchestrator_turn"
  );
}

function uniqueMessageKinds(values: SessionMessageKind[]): SessionMessageKind[] {
  return [...new Set(values)];
}

function buildMissionConversationRailFromSession(input: {
  messages: SessionMessageRecord[];
  workspaceState: Record<string, unknown>;
}): MissionSnapshot["conversationRail"] {
  const { messages, workspaceState } = input;
  const conversationMessages = messages.filter((message) => isConversationTextMessage(message));
  const latestUserText =
    [...messages]
      .reverse()
      .find((message) => message.role === "user" && message.kind === "text") || null;
  const latestReply =
    [...messages]
      .reverse()
      .find((message) => message.role === "orchestrator" && isConversationTextMessage(message)) || null;
  const latestDecision =
    [...messages]
      .reverse()
      .find((message) => message.kind === "decision_card") || null;
  const latestDecisionText =
    latestDecision && typeof latestDecision.content.pending_decision === "string" && latestDecision.content.pending_decision.trim()
      ? latestDecision.content.pending_decision.trim()
      : typeof workspaceState.pending_decision === "string" && workspaceState.pending_decision.trim()
        ? workspaceState.pending_decision.trim()
        : null;
  const latestExplanation = getConversationMessageText(latestReply);

  return {
    title: "Mission coordination",
    summary:
      latestExplanation ||
      "Conversation records user intent, orchestrator explanation, decisions, and audit context while the workspace owns mission state.",
    responsibilities: [
      "intent_record",
      "orchestrator_explanation",
      "decision_record",
      "audit_trail",
    ],
    latestIntent: getConversationMessageText(latestUserText),
    latestExplanation,
    latestDecision: latestDecisionText,
    auditMessageCount: conversationMessages.length,
  };
}

function buildMissionEvidenceSummaryFromSession(
  messages: SessionMessageRecord[],
): MissionSnapshot["evidenceSummary"] {
  const evidenceMessages = messages.filter((message) => !isConversationTextMessage(message));
  const plannerKinds = new Set<SessionMessageKind>([
    "goal_update_card",
    "decision_card",
    "workspace_snapshot_card",
    "draft_card",
    "plan_card",
    "plan_options_card",
  ]);
  const runtimeKinds = new Set<SessionMessageKind>([
    "run_card",
    "summary_card",
    "subtask_card",
    "approval_card",
    "human_input_card",
  ]);
  const patchKinds = new Set<SessionMessageKind>(["intervention_card", "dag_patch_card"]);
  const plannerSignals = evidenceMessages.filter((message) => plannerKinds.has(message.kind)).length;
  const runtimeSignals = evidenceMessages.filter((message) => runtimeKinds.has(message.kind)).length;
  const artifactSignals = evidenceMessages.filter((message) => message.kind === "artifact_card").length;
  const patchSignals = evidenceMessages.filter((message) => patchKinds.has(message.kind)).length;
  const drilldownLabels = [
    plannerSignals > 0 ? "planner details" : null,
    runtimeSignals > 0 ? "runtime updates" : null,
    artifactSignals > 0 ? "artifact trace" : null,
    patchSignals > 0 ? "patch history" : null,
  ].filter((item): item is string => !!item);

  return {
    title:
      evidenceMessages.length > 0
        ? `${evidenceMessages.length} evidence signal${evidenceMessages.length === 1 ? "" : "s"} preserved`
        : "Evidence not attached yet",
    summary:
      evidenceMessages.length > 0
        ? "Raw planner, route, runtime, patch, and artifact records are preserved for drilldown and audit."
        : "Raw technical evidence will remain available here after planning or execution emits signals.",
    role: "technical_evidence",
    defaultState: "collapsed",
    totalSignals: evidenceMessages.length,
    plannerSignals,
    runtimeSignals,
    artifactSignals,
    patchSignals,
    drilldownLabels,
  };
}

function buildMissionRawCardPolicyFromSession(
  messages: SessionMessageRecord[],
): MissionSnapshot["rawCardPolicy"] {
  const rawMessages = messages.filter((message) => !isConversationTextMessage(message));
  const planningMessages = rawMessages.filter(
    (message) => message.kind === "plan_options_card" || message.kind === "plan_card",
  );
  const foldedPlanningRevisionCount = Math.max(0, planningMessages.length - 1);

  return {
    role: "secondary_audit",
    defaultState: "collapsed",
    drilldownOnly: true,
    hiddenFromConversationCount: rawMessages.length,
    foldedPlanningRevisionCount,
    preservedKinds: uniqueMessageKinds(rawMessages.map((message) => message.kind)),
    summary:
      rawMessages.length > 0
        ? "Raw cards are preserved as collapsed audit drilldowns and do not define the primary mission workspace."
        : "No raw cards are attached yet; future planner, route, run, patch, and artifact records stay secondary.",
  };
}

function getThreadTaskBriefFromMessages(
  session: SessionRecord,
  messages: SessionMessageRecord[],
): string | null {
  const firstUserText =
    messages.find((message) => message.role === "user" && message.kind === "text") || null;
  const firstUserValue =
    firstUserText && typeof firstUserText.content.text === "string" && firstUserText.content.text.trim()
      ? firstUserText.content.text.trim()
      : null;
  const metadata = isPlainObject(session.metadata) ? session.metadata : {};
  const workingGoal =
    typeof metadata.working_goal === "string" && metadata.working_goal.trim()
      ? metadata.working_goal.trim()
      : null;
  return workingGoal || firstUserValue || session.current_goal || null;
}

function getRunTone(status: string | null | undefined): "neutral" | "warn" | "success" | "danger" {
  if (status === "completed") {
    return "success";
  }
  if (status === "failed" || status === "cancelled") {
    return "danger";
  }
  if (status === "waiting_human" || status === "paused" || status === "blocked") {
    return "warn";
  }
  if (status === "queued" || status === "running") {
    return "success";
  }
  return "neutral";
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const normalized = typeof value === "string" ? value.trim() : "";
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function slugKey(value: string, fallback: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || fallback;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asPlanOption(value: unknown): PlanOptionValue | null {
  return isPlanOptionValue(value) ? value : null;
}

function getSessionMetadataObject(session: SessionRecord): Record<string, unknown> {
  return isPlainObject(session.metadata) ? session.metadata : {};
}

function getMetadataObject(
  session: SessionRecord,
  key: string,
): Record<string, unknown> | null {
  const metadata = getSessionMetadataObject(session);
  return isPlainObject(metadata[key]) ? metadata[key] : null;
}

function getPersistedRequestedOutputs(session: SessionRecord): string[] {
  const metadata = getSessionMetadataObject(session);
  return Array.isArray(metadata.mission_requested_outputs)
    ? uniqueStrings(
        metadata.mission_requested_outputs.filter(
          (item): item is string => typeof item === "string" && !!item.trim(),
        ),
      )
    : [];
}

function getPersistedRouteState(session: SessionRecord): Record<string, unknown> | null {
  return getMetadataObject(session, "mission_route_state");
}

function getPersistedRevisionLineage(session: SessionRecord): Record<string, unknown> | null {
  return getMetadataObject(session, "mission_revision_lineage");
}

function getMissionPlanContext(
  session: SessionRecord,
  messages: SessionMessageRecord[],
): MissionPlanContext {
  const latestPlanningMessage =
    [...messages]
      .reverse()
      .find((message) => message.kind === "plan_options_card" || message.kind === "plan_card") || null;
  const confirmedPlanningMessage =
    typeof session.confirmed_plan_revision === "number"
      ? [...messages]
          .reverse()
          .find(
            (message) =>
              (message.kind === "plan_options_card" || message.kind === "plan_card") &&
              typeof message.content.revision === "number" &&
              message.content.revision === session.confirmed_plan_revision,
          ) || null
      : null;
  const activePlanningMessage = isExecutionAnchoredSessionStatus(session.status)
    ? confirmedPlanningMessage || latestPlanningMessage
    : latestPlanningMessage || confirmedPlanningMessage;
  const activePlanOption =
    activePlanningMessage === confirmedPlanningMessage && session.confirmed_plan_option
      ? session.confirmed_plan_option
      : resolvePlanningMessageOption(activePlanningMessage, session.confirmed_plan_option);
  const activePlanContent = extractPlanningOptionContent(activePlanningMessage, activePlanOption);
  const latestPlanRevision =
    latestPlanningMessage && typeof latestPlanningMessage.content.revision === "number"
      ? latestPlanningMessage.content.revision
      : null;
  const sourceRevision =
    latestPlanningMessage && typeof latestPlanningMessage.content.source_revision === "number"
      ? latestPlanningMessage.content.source_revision
      : null;
  const sourceOption = isPlanOptionValue(latestPlanningMessage?.content.source_option)
    ? latestPlanningMessage.content.source_option
    : null;

  return {
    latestPlanningMessage,
    confirmedPlanningMessage,
    activePlanningMessage,
    activePlanOption,
    activePlanContent,
    latestPlanRevision,
    sourceRevision,
    sourceOption,
  };
}

function buildMissionPipelineSummary(pipelines: MissionPipeline[]) {
  return {
    total: pipelines.length,
    ready: pipelines.filter((pipeline) => pipeline.readyCount > 0).length,
    active: pipelines.filter((pipeline) => pipeline.status === "active").length,
    blocked: pipelines.filter((pipeline) => pipeline.status === "blocked").length,
    completed: pipelines.filter((pipeline) => pipeline.status === "done").length,
    primaryAgentLabels: uniqueStrings(pipelines.map((pipeline) => pipeline.primaryAgentLabel)),
  };
}

function buildMissionCheckpointSummary(checkpoints: MissionCheckpoint[]) {
  return {
    total: checkpoints.length,
    completed: checkpoints.filter((checkpoint) => checkpoint.status === "done").length,
    active: checkpoints.filter((checkpoint) => checkpoint.status === "active").length,
    pending: checkpoints.filter((checkpoint) => checkpoint.status === "pending").length,
    labels: checkpoints.map((checkpoint) => checkpoint.label),
  };
}

function buildMissionPipelinesFromSession(
  session: SessionRecord,
  messages: SessionMessageRecord[],
  runRoute?: RunRouteSnapshot | null,
): MissionPipeline[] {
  const planContext = getMissionPlanContext(session, messages);
  if (!planContext.activePlanContent) {
    if (!runRoute) {
      return [];
    }
    const status: MissionPipeline["status"] =
      session.status === "completed"
        ? "done"
        : session.status === "failed" || session.status === "cancelled"
          ? "blocked"
          : session.status === "running" || session.status === "waiting_human"
            ? "active"
            : "pending";
    return runRoute.work_packages.map((workPackage) => ({
      key: workPackage.key,
      title: workPackage.label,
      summary: `${workPackage.node_run_ids.length} compiled node(s) in the persisted run route.`,
      status,
      tone:
        status === "blocked"
          ? "danger"
          : status === "active" || status === "done"
            ? "success"
            : "neutral",
      stageKey: status === "pending" ? "work" : "execution",
      nodeCount: workPackage.node_run_ids.length,
      readyCount: 0,
      primaryAgentLabel: null,
      artifactExpectation: null,
      outputKeys: [],
      checkpointKeys: ["route-compiled", "runtime-state"],
      blocker: status === "blocked" ? "This work package needs runtime intervention." : null,
      activeNodeName: status === "active" || status === "blocked" ? workPackage.label : null,
      nextActionLabel: status === "done" ? "Review outputs" : status === "blocked" ? "Inspect runtime" : "Monitor execution",
    }));
  }

  const candidatePlan = isPlainObject(planContext.activePlanContent.candidate_plan)
    ? planContext.activePlanContent.candidate_plan
    : null;
  const compiledNodes = Array.isArray(candidatePlan?.compiled_nodes)
    ? candidatePlan.compiled_nodes.filter((node): node is Record<string, unknown> => isPlainObject(node))
    : [];

  return compiledNodes.map((node, index) => {
    const nodeStatus =
      typeof node.status === "string" && node.status.trim()
        ? node.status.trim()
        : null;
    const title =
      typeof node.name === "string" && node.name.trim()
        ? node.name.trim()
        : typeof node.node_id === "string" && node.node_id.trim()
          ? node.node_id.trim()
          : `Pipeline ${index + 1}`;
    const allowedSkills = Array.isArray(node.allowed_skills)
      ? node.allowed_skills.filter((item): item is string => typeof item === "string" && !!item.trim())
      : [];
    const expectedArtifacts =
      isPlainObject(node.output_contract) && Array.isArray(node.output_contract.expected_artifacts)
        ? node.output_contract.expected_artifacts.filter(
            (item): item is string => typeof item === "string" && !!item.trim(),
          )
        : [];
    const status: MissionPipeline["status"] =
      nodeStatus === "completed" || nodeStatus === "skipped"
        ? "done"
        : nodeStatus === "running" || nodeStatus === "ready"
          ? "active"
          : nodeStatus === "waiting_human" ||
              nodeStatus === "failed" ||
              nodeStatus === "cancelled" ||
              nodeStatus === "blocked"
            ? "blocked"
            : index === 0
              ? "active"
              : "pending";
    const tone: MissionPipeline["tone"] =
      nodeStatus === "failed" || nodeStatus === "cancelled"
        ? "danger"
        : status === "blocked"
          ? "warn"
          : status === "done" || status === "active"
            ? "success"
            : "neutral";
    return {
      key:
        typeof node.node_id === "string" && node.node_id.trim()
          ? node.node_id.trim()
          : `pipeline_${index + 1}`,
      title,
      summary:
        allowedSkills.length > 0
          ? `This work package is bound to ${allowedSkills.join(", ")}.`
          : "This work package is compiled and ready for orchestration.",
      status,
      tone,
      stageKey: status === "pending" ? "work" : "execution",
      nodeCount: 1,
      readyCount: nodeStatus === "ready" ? 1 : 0,
      primaryAgentLabel:
        typeof node.agent_profile === "string" && node.agent_profile.trim()
          ? node.agent_profile.trim()
          : null,
      artifactExpectation: expectedArtifacts.length > 0 ? expectedArtifacts.slice(0, 2).join(", ") : null,
      outputKeys: expectedArtifacts.map((artifact) => slugKey(artifact, `pipeline_${index + 1}`)),
      checkpointKeys: [
        "route-compiled",
        status === "active" || status === "blocked" || status === "done" ? "runtime-state" : null,
      ].filter((item): item is string => !!item),
      blocker:
        nodeStatus === "waiting_human"
          ? "This pipeline is waiting on human input or approval."
          : nodeStatus === "failed" || nodeStatus === "cancelled" || nodeStatus === "blocked"
            ? "This pipeline needs intervention before it can continue."
            : null,
      activeNodeName: status === "active" || status === "blocked" ? title : null,
      nextActionLabel:
        status === "blocked"
          ? "Resolve blocker"
          : status === "active"
            ? "Track execution"
            : status === "done"
              ? expectedArtifacts.length > 0
                ? "Review outputs"
                : "Review package"
              : "Queue after route",
    };
  });
}

function buildMissionCheckpointsFromSession(
  session: SessionRecord,
  messages: SessionMessageRecord[],
  workspaceState: Record<string, unknown>,
): MissionCheckpoint[] {
  const latestDraftMessage =
    [...messages].reverse().find((message) => message.kind === "draft_card") || null;
  const latestPlanMessage =
    [...messages]
      .reverse()
      .find((message) => message.kind === "plan_options_card" || message.kind === "plan_card") || null;
  const latestRunMessage =
    [...messages].reverse().find((message) => message.kind === "run_card") || null;
  const latestSummaryMessage =
    [...messages].reverse().find((message) => message.kind === "summary_card") || null;
  const approvalCount = messages.filter((message) => message.kind === "approval_card").length;
  const humanInputCount = messages.filter((message) => message.kind === "human_input_card").length;
  const interventionCount = messages.filter((message) => message.kind === "intervention_card").length;
  const dagPatchCount = messages.filter((message) => message.kind === "dag_patch_card").length;
  const artifactMessages = messages.filter((message) => message.kind === "artifact_card");
  const artifactCount = artifactMessages.length;
  const latestRunId =
    (typeof workspaceState.latest_run_id === "string" && workspaceState.latest_run_id.trim()
      ? workspaceState.latest_run_id.trim()
      : null) ||
    session.latest_run_id;
  const latestPlanRevision =
    latestPlanMessage && typeof latestPlanMessage.content.revision === "number"
      ? latestPlanMessage.content.revision
      : null;
  const returnedOutputKeys = uniqueStrings(
    artifactMessages.map((message) => {
      const artifactName =
        (typeof message.content.name === "string" && message.content.name.trim()
          ? message.content.name.trim()
          : null) ||
        (typeof message.content.artifact_id === "string" && message.content.artifact_id.trim()
          ? message.content.artifact_id.trim()
          : null);
      return artifactName ? slugKey(artifactName, message.message_id) : null;
    }),
  );

  const checkpoints: MissionCheckpoint[] = [
    {
      key: "brief-captured",
      type: "objective",
      label: "Mission brief",
      detail:
        typeof workspaceState.working_goal === "string" && workspaceState.working_goal.trim()
          ? String(workspaceState.working_goal).trim()
          : "Mission brief has not been stabilized yet.",
      tone:
        typeof workspaceState.working_goal === "string" && workspaceState.working_goal.trim()
          ? "success"
          : "neutral",
      status:
        typeof workspaceState.working_goal === "string" && workspaceState.working_goal.trim()
          ? "done"
          : "active",
      relatedRouteRevision: null,
      relatedPipelineKeys: [],
      relatedOutputKeys: [],
      relatedRunId: null,
      nextActionLabel:
        typeof workspaceState.working_goal === "string" && workspaceState.working_goal.trim()
          ? "Review objective"
          : "Capture objective",
    },
    {
      key: "draft-shaped",
      type: "route",
      label: "Workflow draft",
      detail: latestDraftMessage
        ? "A draft workflow shape exists and can be promoted into full route options."
        : "No DAG draft has been shaped yet.",
      tone: latestDraftMessage ? "warn" : "neutral",
      status: latestDraftMessage ? "done" : "pending",
      relatedRouteRevision: null,
      relatedPipelineKeys: [],
      relatedOutputKeys: [],
      relatedRunId: null,
      nextActionLabel: latestDraftMessage ? "Create route options" : "Draft workflow",
    },
    {
      key: "route-compiled",
      type: "route",
      label: "Route comparison",
      detail:
        typeof latestPlanRevision === "number"
          ? `Revision v${latestPlanRevision} is available in the workspace.`
          : "Comparable routes are not compiled yet.",
      tone: latestPlanMessage ? "warn" : "neutral",
      status: latestPlanMessage ? "done" : "pending",
      relatedRouteRevision: latestPlanRevision,
      relatedPipelineKeys: [],
      relatedOutputKeys: [],
      relatedRunId: null,
      nextActionLabel: latestPlanMessage ? "Review route" : "Compile route",
    },
    {
      key: "launch-gate",
      type: "launch",
      label: "Launch gate",
      detail:
        typeof session.confirmed_plan_revision === "number"
          ? `Execution is anchored to route v${session.confirmed_plan_revision} / ${session.confirmed_plan_option || "primary"}.`
          : "No route has been confirmed for execution yet.",
      tone: typeof session.confirmed_plan_revision === "number" ? "success" : "warn",
      status:
        typeof session.confirmed_plan_revision === "number"
          ? "done"
          : latestPlanMessage
            ? "active"
            : "pending",
      relatedRouteRevision:
        typeof session.confirmed_plan_revision === "number"
          ? session.confirmed_plan_revision
          : latestPlanRevision,
      relatedPipelineKeys: [],
      relatedOutputKeys: [],
      relatedRunId: null,
      nextActionLabel:
        typeof session.confirmed_plan_revision === "number" ? "Launch run" : "Confirm route",
    },
    {
      key: "runtime-state",
      type: "runtime",
      label: "Runtime",
      detail:
        latestRunMessage
          ? latestSummaryMessage &&
            typeof latestSummaryMessage.content.current_summary === "string" &&
            latestSummaryMessage.content.current_summary.trim()
            ? latestSummaryMessage.content.current_summary.trim()
            : typeof workspaceState.latest_run_summary === "string" &&
                workspaceState.latest_run_summary.trim()
              ? String(workspaceState.latest_run_summary).trim()
              : "A real run is in flight and projecting state back."
          : "No real run has been opened yet.",
      tone:
        latestRunMessage && typeof latestRunMessage.content.status === "string"
          ? getRunTone(latestRunMessage.content.status)
          : "neutral",
      status: latestRunMessage ? "active" : "pending",
      relatedRouteRevision:
        typeof session.confirmed_plan_revision === "number"
          ? session.confirmed_plan_revision
          : latestPlanRevision,
      relatedPipelineKeys: [],
      relatedOutputKeys: [],
      relatedRunId: latestRunId,
      nextActionLabel: latestRunMessage ? "Review execution" : "Launch run",
    },
  ];

  if (approvalCount > 0 || humanInputCount > 0) {
    checkpoints.push({
      key: "human-gates",
      type: "human_gate",
      label: "Human gates",
      detail:
        approvalCount > 0
          ? `${approvalCount} approval gate(s) are waiting on review.`
          : `${humanInputCount} structured input request(s) are blocking the next step.`,
      tone: "warn",
      status: "active",
      relatedRouteRevision:
        typeof session.confirmed_plan_revision === "number"
          ? session.confirmed_plan_revision
          : latestPlanRevision,
      relatedPipelineKeys: [],
      relatedOutputKeys: [],
      relatedRunId: latestRunId,
      nextActionLabel: approvalCount > 0 ? "Review approval" : "Provide input",
    });
  }

  if (artifactCount > 0) {
    checkpoints.push({
      key: "outputs-returned",
      type: "output",
      label: "Outputs returned",
      detail: `${artifactCount} artifact(s) have been projected back into the mission record.`,
      tone: "success",
      status: session.status === "completed" ? "done" : "active",
      relatedRouteRevision:
        typeof session.confirmed_plan_revision === "number"
          ? session.confirmed_plan_revision
          : latestPlanRevision,
      relatedPipelineKeys: [],
      relatedOutputKeys: returnedOutputKeys,
      relatedRunId: latestRunId,
      nextActionLabel: "Review outputs",
    });
  }

  if (interventionCount > 0 || dagPatchCount > 0) {
    checkpoints.push({
      key: "runtime-steering",
      type: "runtime_steering",
      label: "Runtime steering",
      detail:
        dagPatchCount > 0
          ? `${dagPatchCount} runtime patch proposal(s) are attached to the mission for review or replay.`
          : `${interventionCount} runtime intervention record(s) are attached to the mission.`,
      tone: dagPatchCount > 0 ? "warn" : "neutral",
      status: "active",
      relatedRouteRevision:
        typeof session.confirmed_plan_revision === "number"
          ? session.confirmed_plan_revision
          : latestPlanRevision,
      relatedPipelineKeys: [],
      relatedOutputKeys: [],
      relatedRunId: latestRunId,
      nextActionLabel: dagPatchCount > 0 ? "Review patch" : "Review intervention",
    });
  }

  return checkpoints;
}

function buildWorkspaceArtifactSurfacesFromSession(
  messages: SessionMessageRecord[],
): WorkspaceArtifactSurface[] {
  const draftCount = messages.filter((message) => message.kind === "draft_card").length;
  const planCount = messages.filter(
    (message) => message.kind === "plan_card" || message.kind === "plan_options_card",
  ).length;
  const runCount = messages.filter((message) => message.kind === "run_card").length;
  const artifactCount = messages.filter((message) => message.kind === "artifact_card").length;
  const approvalCount = messages.filter((message) => message.kind === "approval_card").length;
  const inputCount = messages.filter((message) => message.kind === "human_input_card").length;
  const interventionCount = messages.filter((message) => message.kind === "intervention_card").length;
  const dagPatchCount = messages.filter((message) => message.kind === "dag_patch_card").length;

  const surfaces: WorkspaceArtifactSurface[] = [];
  if (draftCount > 0) {
    surfaces.push({
      key: "drafts",
      title: "Draft workflow shapes",
      summary: `${draftCount} draft artifact(s) are available for promotion into routes.`,
      tone: "warn",
      chips: ["draft"],
      detailLines: ["Draft outputs stay visible as workspace evidence until a route is confirmed."],
    });
  }
  if (planCount > 0) {
    surfaces.push({
      key: "routes",
      title: "Route options",
      summary: `${planCount} route artifact(s) are preserved as planning evidence.`,
      tone: "warn",
      chips: ["route", "compare"],
      detailLines: ["Compiled route options remain auditable even after the mission moves into runtime."],
    });
  }
  if (runCount > 0 || artifactCount > 0) {
    surfaces.push({
      key: "runtime",
      title: "Runtime outputs",
      summary:
        artifactCount > 0
          ? `${artifactCount} returned artifact(s) are attached to the mission.`
          : `${runCount} run artifact(s) are attached to the mission.`,
      tone: "success",
      chips: ["run", "output"],
      detailLines: ["Runtime summaries and returned artifacts stay attached to the mission record."],
    });
  }
  if (approvalCount > 0 || inputCount > 0) {
    surfaces.push({
      key: "human-gates",
      title: "Human checkpoints",
      summary:
        approvalCount > 0
          ? `${approvalCount} approval gate(s) need review.`
          : `${inputCount} structured input request(s) need response.`,
      tone: "warn",
      chips: ["approval", "input"],
      detailLines: ["Human checkpoints remain first-class artifacts in the mission workspace."],
    });
  }
  if (interventionCount > 0 || dagPatchCount > 0) {
    surfaces.push({
      key: "runtime-steering",
      title: "Runtime steering record",
      summary:
        dagPatchCount > 0
          ? `${dagPatchCount} patch proposal(s) and ${interventionCount} intervention record(s) are preserved in the mission workspace.`
          : `${interventionCount} runtime intervention record(s) are preserved in the mission workspace.`,
      tone: dagPatchCount > 0 ? "warn" : "neutral",
      chips: ["intervention", dagPatchCount > 0 ? "patch" : null].filter(
        (item): item is string => !!item,
      ),
      detailLines: [
        "Runtime steering stays attached to the mission as first-class audit evidence.",
      ],
    });
  }

  return surfaces;
}

function getMissionOutputTone(status: MissionOutput["status"]): MissionOutput["tone"] {
  if (status === "returned") {
    return "success";
  }
  if (status === "prepared" || status === "in_progress") {
    return "warn";
  }
  return "neutral";
}

function buildMissionOutputsFromSession(input: {
  requestedOutputs: string[];
  pipelines: MissionPipeline[];
  messages: SessionMessageRecord[];
  workspaceState: Record<string, unknown>;
  session: SessionRecord;
}): MissionOutput[] {
  const outputs = new Map<string, MissionOutput>();
  const statusRank: Record<MissionOutput["status"], number> = {
    requested: 1,
    prepared: 2,
    in_progress: 3,
    returned: 4,
  };

  function mergeOutputHistory(
    left: MissionOutput["history"],
    right: MissionOutput["history"],
  ): MissionOutput["history"] {
    const history = new Map<string, MissionOutput["history"][number]>();
    for (const entry of [...left, ...right]) {
      history.set(entry.key, entry);
    }
    return [...history.values()].sort((leftEntry, rightEntry) => {
      const leftTime = leftEntry.createdAt || "";
      const rightTime = rightEntry.createdAt || "";
      return rightTime.localeCompare(leftTime);
    });
  }

  function upsert(inputOutput: MissionOutput) {
    const existing = outputs.get(inputOutput.key);
    if (!existing) {
      outputs.set(inputOutput.key, inputOutput);
      return;
    }
    const status =
      statusRank[inputOutput.status] > statusRank[existing.status]
        ? inputOutput.status
        : existing.status;
    const preferInput = statusRank[inputOutput.status] >= statusRank[existing.status];
    outputs.set(inputOutput.key, {
      ...existing,
      title: inputOutput.title || existing.title,
      summary: preferInput ? inputOutput.summary : existing.summary,
      status,
      tone: getMissionOutputTone(status),
      source: preferInput ? inputOutput.source : existing.source,
      stageKey: preferInput ? inputOutput.stageKey : existing.stageKey,
      pipelineKeys: uniqueStrings([...existing.pipelineKeys, ...inputOutput.pipelineKeys]),
      artifactMessageIds: uniqueStrings([
        ...existing.artifactMessageIds,
        ...inputOutput.artifactMessageIds,
      ]),
      relatedCheckpointKeys: uniqueStrings([
        ...existing.relatedCheckpointKeys,
        ...inputOutput.relatedCheckpointKeys,
      ]),
      latestArtifactMessageId: inputOutput.latestArtifactMessageId || existing.latestArtifactMessageId,
      currentActionLabel: preferInput
        ? inputOutput.currentActionLabel
        : existing.currentActionLabel || inputOutput.currentActionLabel,
      history: mergeOutputHistory(existing.history, inputOutput.history),
      detailLines: uniqueStrings([...existing.detailLines, ...inputOutput.detailLines]),
    });
  }

  for (const output of input.requestedOutputs) {
    const key = slugKey(output, "requested-output");
    upsert({
      key,
      title: output,
      summary: "Requested by the mission contract.",
      status: "requested",
      tone: "neutral",
      source: "mission_spec",
      stageKey: "plan",
      pipelineKeys: [],
      artifactMessageIds: [],
      relatedCheckpointKeys: ["route-compiled"],
      latestArtifactMessageId: null,
      currentActionLabel: "Plan route for output",
      history: [
        {
          key: `${key}:requested`,
          title: output,
          summary: "Requested by the mission contract.",
          status: "requested",
          source: "mission_spec",
          createdAt: null,
          pipelineKeys: [],
          artifactMessageIds: [],
        },
      ],
      detailLines: ["Tracked from MissionSpec requested outputs."],
    });
  }

  for (const pipeline of input.pipelines) {
    const expectedOutputs = pipeline.artifactExpectation
      ? pipeline.artifactExpectation
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : [];
    for (const output of expectedOutputs) {
      const key = slugKey(output, pipeline.key);
      upsert({
        key,
        title: output,
        summary: `${pipeline.title} is prepared to produce this output.`,
        status: pipeline.status === "done" ? "in_progress" : "prepared",
        tone: pipeline.status === "done" ? "warn" : "warn",
        source: "pipeline",
        stageKey: pipeline.stageKey,
        pipelineKeys: [pipeline.key],
        artifactMessageIds: [],
        relatedCheckpointKeys: pipeline.checkpointKeys.length > 0 ? pipeline.checkpointKeys : ["route-compiled"],
        latestArtifactMessageId: null,
        currentActionLabel:
          pipeline.status === "done" || pipeline.status === "active"
            ? "Track output"
            : "Prepare output",
        history: [
          {
            key: `${key}:prepared:${pipeline.key}`,
            title: output,
            summary: `${pipeline.title} is prepared to produce this output.`,
            status: pipeline.status === "done" ? "in_progress" : "prepared",
            source: "pipeline",
            createdAt: null,
            pipelineKeys: [pipeline.key],
            artifactMessageIds: [],
          },
        ],
        detailLines: [
          `Prepared by ${pipeline.title}.`,
          pipeline.primaryAgentLabel ? `Lead agent: ${pipeline.primaryAgentLabel}` : null,
        ].filter((item): item is string => !!item),
      });
    }
  }

  const artifactMessages = input.messages.filter((message) => message.kind === "artifact_card");
  for (const message of artifactMessages) {
    const artifactName =
      (typeof message.content.name === "string" && message.content.name.trim()
        ? message.content.name.trim()
        : null) ||
      (typeof message.content.artifact_id === "string" && message.content.artifact_id.trim()
        ? message.content.artifact_id.trim()
        : null) ||
      "Returned artifact";
    const storageUri =
      typeof message.content.storage_uri === "string" && message.content.storage_uri.trim()
        ? message.content.storage_uri.trim()
        : null;
    const mimeType =
      typeof message.content.mime_type === "string" && message.content.mime_type.trim()
        ? message.content.mime_type.trim()
        : null;
    upsert({
      key: slugKey(artifactName, message.message_id),
      title: artifactName,
      summary: "Returned by runtime and attached to the mission record.",
      status: "returned",
      tone: "success",
      source: "artifact",
      stageKey: "execution",
      pipelineKeys: [],
      artifactMessageIds: [message.message_id],
      relatedCheckpointKeys: ["outputs-returned"],
      latestArtifactMessageId: message.message_id,
      currentActionLabel: "Review returned output",
      history: [
        {
          key: `${slugKey(artifactName, message.message_id)}:returned:${message.message_id}`,
          title: artifactName,
          summary: "Returned by runtime and attached to the mission record.",
          status: "returned",
          source: "artifact",
          createdAt: message.created_at,
          pipelineKeys: [],
          artifactMessageIds: [message.message_id],
        },
      ],
      detailLines: [
        storageUri ? `Storage: ${storageUri}` : null,
        mimeType ? `Type: ${mimeType}` : null,
      ].filter((item): item is string => !!item),
    });
  }

  const latestSummaryMessage =
    [...input.messages].reverse().find((message) => message.kind === "summary_card") || null;
  const latestRunMessage =
    [...input.messages].reverse().find((message) => message.kind === "run_card") || null;
  const hasRuntimeSignal =
    !!latestRunMessage ||
    !!latestSummaryMessage ||
    !!input.session.latest_run_id ||
    ["running", "waiting_human", "completed", "failed", "cancelled"].includes(input.session.status);
  const runStatus =
    (typeof input.workspaceState.run_status === "string" && input.workspaceState.run_status.trim()
      ? input.workspaceState.run_status.trim()
      : null) ||
    (typeof latestSummaryMessage?.content.status === "string" && latestSummaryMessage.content.status.trim()
      ? latestSummaryMessage.content.status.trim()
      : null) ||
    (typeof latestRunMessage?.content.status === "string" && latestRunMessage.content.status.trim()
      ? latestRunMessage.content.status.trim()
      : null) ||
    input.session.status;
  const runSummary =
    (typeof input.workspaceState.latest_run_summary === "string" &&
    input.workspaceState.latest_run_summary.trim()
      ? input.workspaceState.latest_run_summary.trim()
      : null) ||
    (typeof latestSummaryMessage?.content.current_summary === "string" &&
    latestSummaryMessage.content.current_summary.trim()
      ? latestSummaryMessage.content.current_summary.trim()
      : null);
  if (hasRuntimeSignal && outputs.size === 0) {
    const status: MissionOutput["status"] = runStatus === "completed" ? "returned" : "in_progress";
    upsert({
      key: "runtime-handoff",
      title: "Runtime handoff",
      summary: runSummary || "Runtime state is being projected back into the mission.",
      status,
      tone: getMissionOutputTone(status),
      source: "runtime",
      stageKey: "execution",
      pipelineKeys: [],
      artifactMessageIds: [],
      relatedCheckpointKeys: ["runtime-state"],
      latestArtifactMessageId: null,
      currentActionLabel: status === "returned" ? "Review handoff" : "Track run",
      history: [
        {
          key: `runtime-handoff:${status}`,
          title: "Runtime handoff",
          summary: runSummary || "Runtime state is being projected back into the mission.",
          status,
          source: "runtime",
          createdAt: null,
          pipelineKeys: [],
          artifactMessageIds: [],
        },
      ],
      detailLines: [
        input.session.latest_run_id ? `Run: ${input.session.latest_run_id}` : null,
        runStatus ? `Status: ${runStatus}` : null,
      ].filter((item): item is string => !!item),
    });
  }

  if (hasRuntimeSignal && runStatus && runStatus !== "completed") {
    for (const output of outputs.values()) {
      if (output.status !== "requested" && output.status !== "returned") {
        output.status = "in_progress";
        output.tone = getMissionOutputTone(output.status);
        output.source = output.source === "artifact" ? output.source : "runtime";
        output.stageKey = "execution";
        output.relatedCheckpointKeys = uniqueStrings([
          ...output.relatedCheckpointKeys,
          "runtime-state",
        ]);
        output.currentActionLabel = "Track run";
        output.summary = runSummary || output.summary;
      }
    }
  }

  return [...outputs.values()];
}

function buildMissionWorkspaceSectionsFromSession(input: {
  missionSpec: MissionSpecSummary;
  pipelines: MissionPipeline[];
  checkpoints: MissionCheckpoint[];
  outputs: MissionOutput[];
  workspaceState: Record<string, unknown>;
  session: SessionRecord;
  messages: SessionMessageRecord[];
}): MissionWorkspaceSection[] {
  const returnedOutputCount = input.outputs.filter((output) => output.status === "returned").length;
  const preparedOutputCount = input.outputs.filter(
    (output) => output.status === "prepared" || output.status === "in_progress",
  ).length;
  const blockedPipelineCount = input.pipelines.filter((pipeline) => pipeline.status === "blocked").length;
  const activeCheckpointCount = input.checkpoints.filter((checkpoint) => checkpoint.status === "active").length;
  const route = input.missionSpec.route;
  const routeRevision = route.confirmedRevision ?? route.activeRevision ?? route.latestRevision;
  const routeTone =
    route.stale
      ? "warn"
      : typeof route.confirmedRevision === "number"
        ? "success"
        : typeof routeRevision === "number"
          ? "warn"
          : "neutral";
  const routeStatus =
    route.stale
      ? "active"
      : typeof route.confirmedRevision === "number"
        ? "done"
        : typeof routeRevision === "number"
          ? "active"
          : "pending";
  const activeRunId =
    (typeof input.workspaceState.latest_run_id === "string" && input.workspaceState.latest_run_id.trim()
      ? input.workspaceState.latest_run_id.trim()
      : null) ||
    input.session.latest_run_id;
  const runStatus =
    (typeof input.workspaceState.run_status === "string" && input.workspaceState.run_status.trim()
      ? input.workspaceState.run_status.trim()
      : null) ||
    input.session.status;
  const runSummary =
    typeof input.workspaceState.latest_run_summary === "string" &&
    input.workspaceState.latest_run_summary.trim()
      ? input.workspaceState.latest_run_summary.trim()
      : null;
  const workspaceString = (key: string): string | null => {
    const value = input.workspaceState[key];
    return typeof value === "string" && value.trim() ? value.trim() : null;
  };
  const pendingDecisionLines = uniqueStrings([
    input.missionSpec.decisionFocus,
    workspaceString("pending_decision"),
    workspaceString("next_recommended_label"),
    workspaceString("next_recommended_detail"),
    ...input.missionSpec.openQuestions,
  ]);
  const conversationTurnCount = input.messages.filter((message) => message.kind === "text").length;
  const evidenceMessageCount = input.messages.filter((message) => message.kind !== "text").length;
  const artifactMessageCount = input.messages.filter((message) => message.kind === "artifact_card").length;
  const hasRuntimeSignal =
    !!activeRunId ||
    ["running", "waiting_human", "completed", "failed", "cancelled"].includes(input.session.status);

  return [
    {
      key: "objective",
      label: "Objective",
      title: input.missionSpec.objective || "Mission objective not set",
      summary:
        input.missionSpec.sourceBrief ||
        input.missionSpec.decisionFocus ||
        "Mission context is still being shaped before execution can be routed.",
      tone: input.missionSpec.objective ? "success" : "neutral",
      status: input.missionSpec.objective ? "done" : "active",
      itemCount: input.missionSpec.constraints.length + input.missionSpec.openQuestions.length,
      detailLines: [
        input.missionSpec.constraints.length > 0
          ? `Constraints: ${input.missionSpec.constraints.join(" / ")}`
          : "No explicit constraints yet.",
        input.missionSpec.openQuestions.length > 0
          ? `${input.missionSpec.openQuestions.length} open question(s).`
          : "No open questions are blocking the brief.",
      ],
    },
    {
      key: "route",
      label: "Route",
      title:
        route.stale
          ? "Route needs refresh"
          : typeof route.confirmedRevision === "number"
            ? `Confirmed route v${route.confirmedRevision}`
            : typeof route.activeRevision === "number"
              ? `Active route v${route.activeRevision}`
              : typeof route.latestRevision === "number"
                ? `Route revision v${route.latestRevision}`
                : "Route not selected",
      summary:
        route.staleReason ||
        (route.selectedTemplateName || route.selectedTemplateId
          ? `Selected template: ${route.selectedTemplateName || route.selectedTemplateId}.`
          : input.missionSpec.decisionFocus || "A normalized route will appear after planning."),
      tone: routeTone,
      status: routeStatus,
      itemCount:
        (typeof route.activeRevision === "number" ? 1 : 0) +
        (typeof route.confirmedRevision === "number" ? 1 : 0) +
        (route.alternativeAvailable ? 1 : 0),
      detailLines: [
        route.selectedTemplateName || route.selectedTemplateId
          ? `Template: ${route.selectedTemplateName || route.selectedTemplateId}`
          : "No selected route template yet.",
        typeof route.activeRevision === "number"
          ? `Active: v${route.activeRevision} / ${route.activeOption || "primary"}`
          : "No active route revision.",
        typeof route.confirmedRevision === "number"
          ? `Confirmed: v${route.confirmedRevision} / ${route.confirmedOption || "primary"}`
          : "No confirmed route revision.",
        route.alternativeAvailable ? "Alternative route is available." : null,
      ].filter((item): item is string => !!item),
    },
    {
      key: "work_packages",
      label: "Work Packages",
      title:
        input.pipelines.length > 0
          ? `${input.pipelines.length} work package${input.pipelines.length === 1 ? "" : "s"} materialized`
          : "Work packages not materialized",
      summary:
        blockedPipelineCount > 0
          ? `${blockedPipelineCount} work package(s) need attention before execution can continue.`
          : input.pipelines[0]?.summary ||
            "Compiled work packages will appear here once a route exists.",
      tone: blockedPipelineCount > 0 ? "warn" : input.pipelines.length > 0 ? "success" : "neutral",
      status:
        blockedPipelineCount > 0
          ? "blocked"
          : input.pipelines.some((pipeline) => pipeline.status === "active")
            ? "active"
            : input.pipelines.length > 0
              ? "done"
              : "pending",
      itemCount: input.pipelines.length,
      detailLines: [
        `${input.pipelines.filter((pipeline) => pipeline.status === "active").length} active.`,
        `${input.pipelines.filter((pipeline) => pipeline.status === "done").length} complete.`,
        `${preparedOutputCount} output target(s) prepared by work packages.`,
      ],
    },
    {
      key: "checkpoints",
      label: "Checkpoints",
      title: `${input.missionSpec.checkpointSummary.completed}/${input.missionSpec.checkpointSummary.total} checkpoints complete`,
      summary:
        activeCheckpointCount > 0
          ? `${activeCheckpointCount} checkpoint(s) are currently active.`
          : "Mission checkpoints are waiting for the next orchestration step.",
      tone: activeCheckpointCount > 0 ? "warn" : input.checkpoints.length > 0 ? "success" : "neutral",
      status:
        activeCheckpointCount > 0
          ? "active"
          : input.checkpoints.length > 0 &&
              input.missionSpec.checkpointSummary.completed === input.missionSpec.checkpointSummary.total
            ? "done"
            : "pending",
      itemCount: input.checkpoints.length,
      detailLines: input.checkpoints.slice(0, 4).map((checkpoint) => checkpoint.label),
    },
    {
      key: "outputs",
      label: "Outputs",
      title:
        input.outputs.length > 0
          ? `${input.outputs.length} mission output${input.outputs.length === 1 ? "" : "s"} tracked`
          : "Outputs not defined",
      summary:
        returnedOutputCount > 0
          ? `${returnedOutputCount} output(s) have returned to the mission.`
          : preparedOutputCount > 0
            ? `${preparedOutputCount} output target(s) are prepared or in progress.`
            : "Requested outputs will appear here after the mission is routed.",
      tone: returnedOutputCount > 0 ? "success" : preparedOutputCount > 0 ? "warn" : "neutral",
      status: returnedOutputCount > 0 ? "done" : preparedOutputCount > 0 ? "active" : "pending",
      itemCount: input.outputs.length,
      detailLines: input.outputs.slice(0, 4).map((output) => `${output.title}: ${output.status}`),
    },
    {
      key: "pending_decisions",
      label: "Pending Decisions",
      title:
        pendingDecisionLines.length > 0
          ? "Decision needed before the mission moves"
          : "No blocking decision",
      summary:
        pendingDecisionLines[0] ||
        "No human decision is currently blocking progress or changing mission direction.",
      tone: pendingDecisionLines.length > 0 ? "warn" : "neutral",
      status: pendingDecisionLines.length > 0 ? "active" : "pending",
      itemCount: pendingDecisionLines.length,
      detailLines:
        pendingDecisionLines.length > 0
          ? pendingDecisionLines.slice(0, 4)
          : ["No pending decision is recorded in mission state."],
    },
    {
      key: "execution_summary",
      label: "Execution Summary",
      title: activeRunId ? `Execution run ${activeRunId}` : "Execution not launched",
      summary:
        runSummary ||
        (input.session.status === "completed"
          ? "Mission execution has completed."
          : "Execution summary will appear after launch."),
      tone: getRunTone(runStatus),
      status:
        input.session.status === "failed" || input.session.status === "cancelled"
          ? "blocked"
          : activeRunId || hasRuntimeSignal
            ? input.session.status === "completed"
              ? "done"
              : "active"
            : "pending",
      itemCount: activeRunId ? 1 : 0,
      detailLines: [
        runStatus ? `Status: ${runStatus}` : "No runtime status yet.",
        activeRunId ? `Run id: ${activeRunId}` : "No active run id.",
      ],
    },
    {
      key: "evidence_summary",
      label: "Evidence Summary",
      title:
        evidenceMessageCount > 0
          ? `${evidenceMessageCount} evidence signal${evidenceMessageCount === 1 ? "" : "s"} attached`
          : "Evidence not attached yet",
      summary:
        evidenceMessageCount > 0
          ? "Planner, route, run, patch, and artifact details are preserved as audit context."
          : "Raw evidence and drilldown entries will appear after planning or execution signals exist.",
      tone: "neutral",
      status: evidenceMessageCount > 0 ? "done" : "pending",
      itemCount: evidenceMessageCount,
      detailLines: [
        `${conversationTurnCount} conversation turn(s).`,
        `${evidenceMessageCount} evidence signal(s).`,
        `${artifactMessageCount} artifact signal(s).`,
      ],
    },
  ];
}

function buildMissionSpecSummaryFromSession(
  session: SessionRecord,
  messages: SessionMessageRecord[],
  workspaceState: Record<string, unknown>,
  pipelines: MissionPipeline[],
  checkpoints: MissionCheckpoint[],
  runRoute?: RunRouteSnapshot | null,
): MissionSpecSummary {
  const latestGoalUpdate =
    [...messages].reverse().find((message) => message.kind === "goal_update_card") || null;
  const latestDecision =
    [...messages].reverse().find((message) => message.kind === "decision_card") || null;
  const planContext = getMissionPlanContext(session, messages);
  const activePlanContent = planContext.activePlanContent;
  const candidatePlan = isPlainObject(activePlanContent?.candidate_plan)
    ? activePlanContent.candidate_plan
    : null;
  const compiledNodes = Array.isArray(candidatePlan?.compiled_nodes)
    ? candidatePlan.compiled_nodes.filter((node): node is Record<string, unknown> => isPlainObject(node))
    : [];

  const requestedOutputs = uniqueStrings(
    compiledNodes.flatMap((node) => {
      const outputContract = isPlainObject(node.output_contract) ? node.output_contract : null;
      const expectedArtifacts = Array.isArray(outputContract?.expected_artifacts)
        ? outputContract.expected_artifacts
        : [];
      return expectedArtifacts.filter(
        (item): item is string => typeof item === "string" && !!item.trim(),
      );
    }),
  );
  const persistedRouteState = getPersistedRouteState(session);
  const persistedRevisionLineage = getPersistedRevisionLineage(session);
  const persistedRequestedOutputs = getPersistedRequestedOutputs(session);
  const stableRequestedOutputs = uniqueStrings([
    ...persistedRequestedOutputs,
    ...requestedOutputs,
  ]);

  const openQuestions = uniqueStrings([
    ...(Array.isArray(latestGoalUpdate?.content.open_questions)
      ? latestGoalUpdate.content.open_questions.filter(
          (item): item is string => typeof item === "string" && !!item.trim(),
        )
      : []),
    ...(Array.isArray(workspaceState.open_questions)
      ? workspaceState.open_questions.filter(
          (item): item is string => typeof item === "string" && !!item.trim(),
        )
      : []),
  ]).filter((item) => !isMetaDraftChoiceQuestion(item));

  const activeRevision =
    typeof workspaceState.active_plan_revision === "number"
      ? workspaceState.active_plan_revision
      : planContext.activePlanningMessage && typeof planContext.activePlanningMessage.content.revision === "number"
        ? planContext.activePlanningMessage.content.revision
        : asNumber(persistedRouteState?.active_revision) ?? runRoute?.plan_revision ?? null;
  const activeOption = isPlanOptionValue(workspaceState.active_plan_option)
    ? workspaceState.active_plan_option
    : planContext.activePlanOption || asPlanOption(persistedRouteState?.active_option) || runRoute?.plan_option || null;
  const latestRevision =
    typeof workspaceState.latest_plan_revision === "number"
      ? workspaceState.latest_plan_revision
      : planContext.latestPlanRevision ??
        asNumber(persistedRevisionLineage?.latest_revision) ??
        asNumber(persistedRouteState?.latest_revision) ?? runRoute?.plan_revision ?? null;
  const confirmedRevision =
    typeof workspaceState.confirmed_plan_revision === "number"
      ? workspaceState.confirmed_plan_revision
      : session.confirmed_plan_revision ??
        asNumber(persistedRevisionLineage?.confirmed_revision) ??
        asNumber(persistedRouteState?.confirmed_revision) ?? runRoute?.plan_revision ?? null;
  const confirmedOption = isPlanOptionValue(workspaceState.confirmed_plan_option)
    ? workspaceState.confirmed_plan_option
    : session.confirmed_plan_option ||
      asPlanOption(persistedRevisionLineage?.confirmed_option) ||
      asPlanOption(persistedRouteState?.confirmed_option) || runRoute?.plan_option || null;
  // Older direct Change Sets stored a display marker in the template ID field.
  const selectedTemplateId = [
    workspaceState.active_plan_template_id,
    activePlanContent?.template_id,
    activePlanContent?.execution_template_id,
    persistedRouteState?.selected_template_id,
    runRoute?.template_id,
  ].map((value) => typeof value === "string" ? value.trim() : "")
    .find((value) => value && value.toLowerCase() !== "conversation-direct") || null;
  const selectedTemplateName = selectedTemplateId ? (
    (typeof workspaceState.active_plan_template_name === "string" &&
    workspaceState.active_plan_template_name.trim()
      ? workspaceState.active_plan_template_name.trim()
      : null) ||
    (typeof activePlanContent?.template_name === "string" && activePlanContent.template_name.trim()
      ? activePlanContent.template_name.trim()
      : null) ||
    (persistedRouteState?.selected_template_id === selectedTemplateId &&
    typeof persistedRouteState?.selected_template_name === "string" &&
    persistedRouteState.selected_template_name.trim()
      ? persistedRouteState.selected_template_name.trim()
      : null) ||
    runRoute?.template_name ||
    selectedTemplateId) : null;
  const sourceRevision =
    planContext.sourceRevision ??
    asNumber(persistedRevisionLineage?.source_revision);
  const sourceOption =
    planContext.sourceOption ||
    asPlanOption(persistedRevisionLineage?.source_option);
  const alternativeAvailable = !!planContext.latestPlanningMessage
    ? alternativePlanExists(planContext.latestPlanningMessage)
    : persistedRouteState?.alternative_available === true;
  const routeStale =
    typeof workspaceState.plan_stale === "boolean"
      ? workspaceState.plan_stale
      : persistedRouteState?.stale === true;
  const routeStaleReason =
    typeof workspaceState.stale_reason === "string" && workspaceState.stale_reason.trim()
      ? workspaceState.stale_reason.trim()
      : typeof persistedRouteState?.stale_reason === "string" && persistedRouteState.stale_reason.trim()
        ? persistedRouteState.stale_reason.trim()
        : null;

  return {
    objective:
      (latestGoalUpdate &&
      typeof latestGoalUpdate.content.working_goal === "string" &&
      latestGoalUpdate.content.working_goal.trim()
        ? latestGoalUpdate.content.working_goal.trim()
        : null) ||
      (typeof workspaceState.working_goal === "string" && workspaceState.working_goal.trim()
        ? String(workspaceState.working_goal).trim()
        : null) ||
      getThreadTaskBriefFromMessages(session, messages),
    sourceBrief: getThreadTaskBriefFromMessages(session, messages),
    constraints: uniqueStrings([
      latestGoalUpdate &&
      typeof latestGoalUpdate.content.constraints_summary === "string" &&
      latestGoalUpdate.content.constraints_summary.trim()
        ? latestGoalUpdate.content.constraints_summary.trim()
        : null,
      typeof workspaceState.constraints_summary === "string" && workspaceState.constraints_summary.trim()
        ? String(workspaceState.constraints_summary).trim()
        : null,
    ]),
    requestedOutputs: stableRequestedOutputs,
    openQuestions,
    decisionFocus:
      (latestDecision &&
      typeof latestDecision.content.pending_decision === "string" &&
      latestDecision.content.pending_decision.trim()
        ? latestDecision.content.pending_decision.trim()
        : null) ||
      (typeof workspaceState.pending_decision === "string" && workspaceState.pending_decision.trim()
        ? String(workspaceState.pending_decision).trim()
        : null) ||
      (typeof workspaceState.next_recommended_detail === "string" &&
      workspaceState.next_recommended_detail.trim()
        ? String(workspaceState.next_recommended_detail).trim()
        : null),
    route: {
      activeRevision,
      activeOption,
      latestRevision,
      confirmedRevision,
      confirmedOption,
      selectedTemplateId,
      selectedTemplateName,
      alternativeAvailable,
      stale: routeStale,
      staleReason: routeStaleReason,
    },
    pipelineSummary: buildMissionPipelineSummary(pipelines),
    checkpointSummary: buildMissionCheckpointSummary(checkpoints),
    revisionLineage: {
      sourceRevision,
      sourceOption,
      latestRevision,
      confirmedRevision,
      confirmedOption,
    },
  };
}

function getLatestMessage(
  messages: SessionMessageRecord[],
  predicate?: (message: SessionMessageRecord) => boolean,
): SessionMessageRecord | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!predicate || predicate(message)) {
      return message;
    }
  }
  return null;
}

function getLatestTimestamp(
  session: SessionRecord,
  messages: SessionMessageRecord[],
): string {
  return uniqueStrings([
    session.updated_at,
    ...messages.map((message) => message.created_at),
  ]).sort((left, right) => right.localeCompare(left))[0] || session.updated_at;
}

function isAgentDagAcceptanceBlocked(
  session: SessionRecord,
  messages: SessionMessageRecord[],
): boolean {
  if (session.status !== "completed") return false;
  const metadata = session.metadata || {};
  if (metadata.latest_agent_dag_acceptance_status === "succeeded") return false;
  const currentDagId = typeof metadata.latest_agent_dag_id === "string"
    ? metadata.latest_agent_dag_id
    : null;
  const aggregatedDagId = typeof metadata.latest_aggregated_agent_dag_id === "string"
    ? metadata.latest_aggregated_agent_dag_id
    : null;
  const currentCompletedDag = currentDagId && currentDagId === aggregatedDagId &&
    metadata.latest_agent_dag_aggregation_dag_status === "completed";
  if (!currentCompletedDag) return false;
  if (metadata.latest_agent_dag_acceptance_status === "blocked") return true;
  const summary = getLatestMessage(messages, (message) =>
    message.content.orchestration_summary === true &&
    message.content.agent_dag_id === currentDagId &&
    message.content.agent_dag_status === "completed"
  );
  const nodes = summary?.content.runtime_facts && typeof summary.content.runtime_facts === "object"
    ? (summary.content.runtime_facts as { nodes?: unknown }).nodes
    : null;
  return Array.isArray(nodes) && nodes.some((node) =>
    typeof node === "object" && node !== null &&
    ["agent_task", "reviewer", "repeat_until", "review_loop", "subworkflow"].includes(String((node as { kind?: unknown }).kind || "")) &&
    (node as { verification?: { status?: unknown } }).verification?.status !== "verified"
  );
}

function buildExecutionContract(
  session: SessionRecord,
  missionSpec: MissionSpecSummary,
  messages: SessionMessageRecord[],
): NonNullable<MissionSpecContract["executionContract"]> {
  const conversationText = messages
    .filter((message) => message.role === "user" && message.kind === "text")
    .map((message) => String(message.content.text || ""))
    .join("\n")
    .toLocaleLowerCase();
  const deliverables = uniqueStrings(missionSpec.requestedOutputs);
  const acceptanceCriteria = uniqueStrings([
    ...deliverables.map((deliverable) => `${deliverable} exists and is available for review.`),
    ...(missionSpec.constraints.length ? ["All stated constraints remain satisfied."] : []),
    ...(/test|测试|回归|e2e|验收/u.test(conversationText)
      ? ["Relevant automated checks complete successfully and their evidence is recorded."]
      : []),
    "No blocking execution error or unresolved required decision remains.",
  ]);
  const verificationSteps = uniqueStrings([
    ...(deliverables.length ? ["Verify every requested deliverable exists and can be opened."] : []),
    ...(/build|compile|编译|构建/u.test(conversationText) ? ["Run the required build or compile command."] : []),
    ...(/test|测试|回归|e2e|验收/u.test(conversationText) ? ["Run the requested automated and end-to-end checks."] : []),
    "Record Reviewer or user acceptance before closing the Task.",
  ]);
  const acceptanceBlocked = isAgentDagAcceptanceBlocked(session, messages);
  const status: NonNullable<MissionSpecContract["executionContract"]>["status"] = acceptanceBlocked
    ? "awaiting_acceptance"
    : session.status === "completed"
    ? "satisfied"
    : session.status === "failed"
      ? "blocked"
      : session.status === "waiting_human"
        ? "awaiting_acceptance"
        : session.status === "running"
          ? "executing"
          : missionSpec.openQuestions.length || !missionSpec.objective
            ? "forming"
            : "ready";
  return {
    schemaVersion: 1,
    status,
    deliverables,
    acceptanceCriteria,
    verificationSteps,
    boundaries: uniqueStrings(missionSpec.constraints),
    openQuestions: uniqueStrings(missionSpec.openQuestions),
    completionRule: "all_required_deliverables_and_acceptance_criteria",
  };
}

function buildMissionSpecContract(input: {
  session: SessionRecord;
  messages: SessionMessageRecord[];
  missionSpec: MissionSpecSummary;
  workspaceState: Record<string, unknown>;
}): MissionSpecContract {
  const { session, messages, missionSpec, workspaceState } = input;
  const projectedStatus = isAgentDagAcceptanceBlocked(session, messages)
    ? "waiting_human"
    : session.status;
  const latestMessage = getLatestMessage(messages);
  const latestUserMessage = getLatestMessage(
    messages,
    (message) => message.role === "user" && message.kind === "text",
  );
  const latestPlanMessage = getLatestMessage(
    messages,
    (message) => message.kind === "plan_options_card" || message.kind === "plan_card",
  );
  const activeRunId =
    (typeof workspaceState.latest_run_id === "string" && workspaceState.latest_run_id.trim()
      ? workspaceState.latest_run_id.trim()
      : null) ||
    session.latest_run_id;

  return {
    specId: `mission_spec:${session.session_id}`,
    missionId: session.session_id,
    sessionId: session.session_id,
    schemaVersion: 1,
    title: session.title || missionSpec.objective || "Mission",
    status: projectedStatus,
    objective: missionSpec.objective,
    sourceBrief: missionSpec.sourceBrief,
    constraints: [...missionSpec.constraints],
    requestedOutputs: [...missionSpec.requestedOutputs],
    openQuestions: [...missionSpec.openQuestions],
    decisionFocus: missionSpec.decisionFocus,
    route: { ...missionSpec.route },
    pipelineSummary: {
      ...missionSpec.pipelineSummary,
      primaryAgentLabels: [...missionSpec.pipelineSummary.primaryAgentLabels],
    },
    checkpointSummary: {
      ...missionSpec.checkpointSummary,
      labels: [...missionSpec.checkpointSummary.labels],
    },
    revisionLineage: { ...missionSpec.revisionLineage },
    executionContract: buildExecutionContract(session, missionSpec, messages),
    activeRunId,
    latestMessageId: latestMessage?.message_id || null,
    latestUserMessageId: latestUserMessage?.message_id || null,
    latestPlanMessageId: latestPlanMessage?.message_id || null,
    createdAt: session.created_at,
    updatedAt: getLatestTimestamp(session, messages),
  };
}

export function buildMissionWorkspaceProjection(input: {
  session: SessionRecord;
  messages: SessionMessageRecord[];
  workspaceState: Record<string, unknown>;
  runRoute?: RunRouteSnapshot | null;
}): MissionWorkspaceProjection {
  const { session, messages, workspaceState, runRoute } = input;
  const pipelines = buildMissionPipelinesFromSession(session, messages, runRoute);
  const checkpoints = buildMissionCheckpointsFromSession(session, messages, workspaceState);
  const missionSpec = buildMissionSpecSummaryFromSession(
    session,
    messages,
    workspaceState,
    pipelines,
    checkpoints,
    runRoute,
  );
  const missionSpecContract = buildMissionSpecContract({
    session,
    messages,
    missionSpec,
    workspaceState,
  });
  const artifactSurfaces = buildWorkspaceArtifactSurfacesFromSession(messages);
  const outputs = buildMissionOutputsFromSession({
    requestedOutputs: missionSpec.requestedOutputs,
    pipelines,
    messages,
    workspaceState,
    session,
  });
  const workspaceSections = buildMissionWorkspaceSectionsFromSession({
    missionSpec,
    pipelines,
    checkpoints,
    outputs,
    workspaceState,
    session,
    messages,
  });
  const latestReply =
    [...messages]
      .reverse()
      .find((message) => message.role === "orchestrator" && isConversationTextMessage(message)) || null;
  const latestUserText =
    [...messages]
      .reverse()
      .find((message) => message.role === "user" && message.kind === "text") || null;
  const latestPlanningMessage =
    [...messages]
      .reverse()
      .find((message) => message.kind === "plan_options_card" || message.kind === "plan_card") || null;
  const latestDraftMessage =
    [...messages]
      .reverse()
      .find((message) => message.kind === "draft_card") || null;
  const activeRouteRevision = missionSpec.route.activeRevision;
  const activeRouteOption = missionSpec.route.activeOption;
  const directConversationDelivery = !missionSpec.route.selectedTemplateId
    && !session.latest_run_id
    && !session.confirmed_proposal_id
    && session.metadata?.latest_workspace_change_set_status === "applied";
  const conversationRail = buildMissionConversationRailFromSession({
    messages,
    workspaceState,
  });
  const evidenceSummary = buildMissionEvidenceSummaryFromSession(messages);
  const rawCardPolicy = buildMissionRawCardPolicyFromSession(messages);

  const activeStageKey: MissionStageSummary["key"] =
    session.status === "running" || session.status === "waiting_human" || session.latest_run_id
      ? "execution"
      : latestPlanningMessage || latestDraftMessage
        ? "plan"
        : pipelines.length > 0
          ? "work"
          : latestReply || latestUserText
            ? "thread"
            : "briefing";

  const stages: MissionStageSummary[] = [
    {
      key: "briefing",
      label: "Mission brief",
      title: missionSpec.objective || "Mission intake",
      detail:
        missionSpec.constraints.length > 0
          ? `Constraints: ${missionSpec.constraints.join(" / ")}`
          : missionSpec.decisionFocus || "Mission context is still being shaped.",
      metric:
        missionSpec.openQuestions.length > 0 ? `${missionSpec.openQuestions.length} open question(s)` : "brief ready",
      tone:
        typeof workspaceState.plan_stale === "boolean" && workspaceState.plan_stale
          ? "warn"
          : "neutral",
      status: activeStageKey === "briefing" ? "active" : missionSpec.objective ? "done" : "pending",
    },
    {
      key: "work",
      label: "Work",
      title:
        pipelines.length > 1
          ? `${pipelines.length} work packages are materialized`
          : pipelines[0]?.title || "Work packages not materialized",
      detail:
        pipelines[0]?.summary ||
        "The orchestrator will expose concrete pipelines here after a route is compiled.",
      metric: `${pipelines.reduce((total, item) => total + item.nodeCount, 0)} node(s)`,
      tone:
        pipelines.some((item) => item.status === "blocked")
          ? "warn"
          : pipelines.some((item) => item.status === "active" || item.status === "done")
            ? "success"
            : "neutral",
      status: activeStageKey === "work" ? "active" : pipelines.length > 0 ? "done" : "pending",
    },
    {
      key: "plan",
      label: "Route",
      title:
        typeof activeRouteRevision === "number"
          ? `Route revision v${activeRouteRevision}`
          : latestDraftMessage
            ? "Draft workflow shape is ready"
            : missionSpec.route.selectedTemplateName
              ? missionSpec.route.selectedTemplateName
            : directConversationDelivery
              ? "Direct conversation execution"
            : "No route yet",
      detail:
        typeof workspaceState.stale_reason === "string" && workspaceState.stale_reason.trim()
          ? workspaceState.stale_reason.trim()
          : missionSpec.decisionFocus || "Route comparison will appear after DAG drafting or plan compilation.",
      metric:
        latestPlanningMessage?.kind === "plan_options_card"
          ? `${isPlainObject(latestPlanningMessage.content.alternative) ? 2 : 1} option(s)`
          : latestDraftMessage
            ? `${typeof workspaceState.draft_node_count === "number" ? workspaceState.draft_node_count : 0} draft node(s)`
            : missionSpec.route.selectedTemplateName
              ? "route selected"
            : directConversationDelivery
              ? "direct execution"
            : "route pending",
      tone:
        typeof workspaceState.plan_stale === "boolean" && workspaceState.plan_stale
          ? "warn"
          : latestPlanningMessage || latestDraftMessage
            ? "warn"
            : missionSpec.route.selectedTemplateName || directConversationDelivery
              ? "success"
            : "neutral",
      status:
        activeStageKey === "plan"
          ? "active"
          : latestPlanningMessage || latestDraftMessage
            ? "done"
            : missionSpec.route.selectedTemplateName || directConversationDelivery
              ? "done"
            : "pending",
    },
    {
      key: "execution",
      label: "Runtime",
      title:
        typeof workspaceState.latest_subtask === "object" &&
        workspaceState.latest_subtask &&
        typeof (workspaceState.latest_subtask as Record<string, unknown>).node_name === "string"
          ? String((workspaceState.latest_subtask as Record<string, unknown>).node_name)
          : "Runtime story",
      detail:
        typeof workspaceState.latest_run_summary === "string" && workspaceState.latest_run_summary.trim()
          ? workspaceState.latest_run_summary.trim()
          : "Runtime events will be condensed here after launch.",
      metric:
        typeof workspaceState.latest_run_id === "string" && workspaceState.latest_run_id.trim()
          ? typeof workspaceState.run_status === "string" && workspaceState.run_status.trim()
            ? workspaceState.run_status.trim()
            : "run active"
          : "not launched",
      tone:
        typeof workspaceState.run_status === "string"
          ? getRunTone(workspaceState.run_status)
          : "neutral",
      status:
        activeStageKey === "execution"
          ? "active"
          : session.status === "completed"
            ? "done"
          : typeof workspaceState.latest_run_id === "string" && workspaceState.latest_run_id.trim()
            ? "done"
            : "pending",
    },
    {
      key: "thread",
      label: "Conversation",
      title: latestReply ? "Live mission thread" : "Conversation has not started",
      detail:
        getConversationMessageText(latestReply) ||
        "The mission thread stays live while the workspace holds the evolving orchestration state.",
      metric: `${messages.filter((message) => isConversationTextMessage(message)).length} turn(s)`,
      tone: "neutral",
      status: activeStageKey === "thread" ? "active" : latestReply || latestUserText ? "done" : "pending",
    },
  ];

  return {
    missionSpec,
    missionSpecContract,
    missionSnapshot: {
      workspace_contract_version: MISSION_WORKSPACE_CONTRACT_VERSION,
      missionTitle: session.title || "Mission",
      missionSummary:
        getConversationMessageText(latestReply) ||
        (workspaceState.plan_stale === true &&
        typeof workspaceState.stale_reason === "string" &&
        workspaceState.stale_reason.trim()
          ? workspaceState.stale_reason.trim()
          : null) ||
        (typeof workspaceState.pending_decision === "string" && workspaceState.pending_decision.trim()
          ? workspaceState.pending_decision.trim()
          : typeof workspaceState.next_recommended_detail === "string" &&
              workspaceState.next_recommended_detail.trim()
            ? workspaceState.next_recommended_detail.trim()
          : "Mission workspace is ready for the next orchestration move."),
      missionStatusLabel:
        session.status === "running"
          ? "Running"
          : session.status === "waiting_human"
            ? "Waiting"
            : session.status === "completed"
              ? "Completed"
              : session.status === "failed"
                ? "Failed"
                : session.status === "cancelled"
                  ? "Cancelled"
                  : latestPlanningMessage
                    ? "Planning"
                    : "Briefing",
      missionStatusTone:
        session.status === "completed"
          ? "success"
          : session.status === "failed" || session.status === "cancelled"
            ? "danger"
            : session.status === "running"
              ? "success"
              : session.status === "waiting_human" || latestPlanningMessage
                ? "warn"
                : "neutral",
      objective: missionSpec.objective,
      spec: missionSpec,
      stages,
      pipelines,
      checkpoints,
      outputs,
      workspaceSections,
      artifactSurfaces,
      nextActionLabel:
        typeof workspaceState.next_recommended_label === "string" && workspaceState.next_recommended_label.trim()
          ? workspaceState.next_recommended_label.trim()
          : null,
      nextActionDetail:
        typeof workspaceState.next_recommended_detail === "string" && workspaceState.next_recommended_detail.trim()
          ? workspaceState.next_recommended_detail.trim()
          : null,
      latestUserInstruction: getConversationMessageText(latestUserText),
      orchestratorReadback:
        latestReply && typeof latestReply.content.user_read === "string" && latestReply.content.user_read.trim()
          ? latestReply.content.user_read.trim()
          : getConversationMessageText(latestReply),
      latestOrchestratorReply: getConversationMessageText(latestReply),
      activeRouteRevision,
      activeRouteOption,
      activeRunId:
        typeof workspaceState.latest_run_id === "string" && workspaceState.latest_run_id.trim()
          ? workspaceState.latest_run_id.trim()
          : session.latest_run_id,
      conversationTurns: messages.filter((message) => isConversationTextMessage(message)).length,
      evidenceCount: messages.filter((message) => !isConversationTextMessage(message)).length,
      conversationRail,
      evidenceSummary,
      rawCardPolicy,
    },
  };
}
