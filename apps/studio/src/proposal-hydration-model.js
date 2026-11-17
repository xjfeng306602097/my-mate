export const PROPOSAL_HYDRATION_RETRY_DELAYS_MS = Object.freeze([0, 120, 320, 700]);

export async function loadDagProposalCollection({
  sessionId,
  request,
  requestOptions = {},
  activeProposal = null,
  proposalSessionId = "",
  isStale = () => false,
}) {
  const { retryWhenEmpty = false, ...fetchOptions } = requestOptions;
  let response = null;
  let items = [];
  const retryDelays = retryWhenEmpty ? PROPOSAL_HYDRATION_RETRY_DELAYS_MS : [0];
  for (const delayMs of retryDelays) {
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (fetchOptions.signal?.aborted || isStale()) return { cancelled: true, fetchOptions, response, items };
    response = await request(
      `/api/sessions/${encodeURIComponent(sessionId)}/dag-proposals`,
      fetchOptions,
    );
    if (fetchOptions.signal?.aborted || isStale()) return { cancelled: true, fetchOptions, response, items };
    items = response.items || [];
    if (items.length) break;
  }
  return {
    cancelled: false,
    fetchOptions,
    response,
    items,
    preservedProposal: shouldPreserveActiveProposal({ sessionId, proposalSessionId, activeProposal, items })
      ? activeProposal
      : null,
  };
}

export async function loadDagProposalDetail({ sessionId, proposalId, request, requestOptions = {} }) {
  if (!sessionId || !proposalId) return null;
  const response = await request(
    `/api/sessions/${encodeURIComponent(sessionId)}/dag-proposals/${encodeURIComponent(proposalId)}`,
    requestOptions,
  );
  return response.proposal || null;
}

export function createProposalSessionLoader({
  applyDurableProposalToPlanner,
  preferredDagProposalId,
  proposalConfirmationErrorPresentation,
  render,
  request,
  resetDurableProposalState,
  state,
  getWorkspaceLoadSeq,
}) {
  return async function loadSessionDagProposals(
    sessionId,
    shouldRender = true,
    workspaceSeq = null,
    requestOptions = {},
  ) {
    if (!sessionId) {
      resetDurableProposalState("");
      if (shouldRender) render();
      return null;
    }
    const sessionChanged = state.planner.proposalSessionId && state.planner.proposalSessionId !== sessionId;
    if (sessionChanged) {
      state.planner.candidatePlan = null;
      state.planner.dagDraft = null;
      resetDurableProposalState(sessionId);
    }
    state.planner.proposalLoading = true;
    if (shouldRender) render();
    try {
      const proposalCollection = await loadDagProposalCollection({
        sessionId,
        request,
        requestOptions,
        activeProposal: state.planner.activeProposal,
        proposalSessionId: state.planner.proposalSessionId,
        isStale: () => workspaceSeq !== null && workspaceSeq !== getWorkspaceLoadSeq(),
      });
      if (proposalCollection.cancelled) return null;
      const { fetchOptions, items, response } = proposalCollection;
      if (proposalCollection.preservedProposal) {
        state.planner.error = null;
        return proposalCollection.preservedProposal;
      }
      state.planner.dagProposals = items;
      state.planner.confirmedProposalId = response.confirmed_proposal_id || null;
      state.planner.proposalSessionId = sessionId;
      const preferredId = preferredDagProposalId(items, {
        activeProposalId: state.planner.activeProposal?.proposal_id || "",
        confirmedProposalId: state.planner.confirmedProposalId || "",
      });
      const proposal = preferredId
        ? await loadDagProposalDetail({ sessionId, proposalId: preferredId, request, requestOptions: fetchOptions })
        : null;
      // Proposal creation can provision the default Agent after the initial
      // registry load. Verify its current catalog entry before showing repair UI.
      const missingAgent = proposal?.assignments?.some((assignment) =>
        assignment.agent_id && assignment.metadata?.task_scoped !== true &&
        !(state.agentDefinitions || []).some((agent) => agent.agent_id === assignment.agent_id));
      if (missingAgent) {
        const catalog = await request("/api/agent-catalog", fetchOptions);
        if (fetchOptions.signal?.aborted || (workspaceSeq !== null && workspaceSeq !== getWorkspaceLoadSeq())) return null;
        state.agentDefinitions = catalog.items || [];
        state.agentVersions = catalog.versions || [];
        state.agentDeployments = catalog.deployments || [];
        state.agentReadiness = catalog.readiness || [];
        state.agentCapabilities = catalog.capabilities || [];
      }
      if (workspaceSeq !== null && workspaceSeq !== getWorkspaceLoadSeq()) return null;
      applyDurableProposalToPlanner(proposal);
      state.planner.proposalConfirmationError = proposalConfirmationErrorPresentation(
        proposal,
        state.planner.proposalConfirmationError,
      );
      state.planner.error = null;
      return proposal;
    } catch (error) {
      if (error?.name === "AbortError") return null;
      if (workspaceSeq === null || workspaceSeq === getWorkspaceLoadSeq()) {
        state.planner.error = error.message || "Failed to load DAG proposals.";
      }
      return null;
    } finally {
      if (workspaceSeq === null || workspaceSeq === getWorkspaceLoadSeq()) {
        state.planner.proposalLoading = false;
        if (shouldRender) render();
      }
    }
  };
}

export function hasProposalHydrationSignal(detail = {}) {
  const metadata = detail?.session?.metadata;
  const workspaceState = detail?.workspace_state;
  const intent = String(metadata?.latest_orchestrator_intent || "").trim();
  return Boolean(
    (typeof metadata?.latest_proposal_id === "string" && metadata.latest_proposal_id.trim()) ||
    (typeof workspaceState?.latest_proposal_id === "string" && workspaceState.latest_proposal_id.trim()) ||
    ["dag_proposal_review_ready", "dag_proposal_redraft_required"].includes(intent),
  );
}

export function shouldRetryMissingProposal({ detail, conversationStream, sessionId } = {}) {
  return hasProposalHydrationSignal(detail) || (
    conversationStream?.sessionId === sessionId && conversationStream?.completed === true
  );
}

export function shouldPreserveActiveProposal({ sessionId, proposalSessionId, activeProposal, items } = {}) {
  return proposalSessionId === sessionId &&
    Array.isArray(items) &&
    items.length === 0 &&
    typeof activeProposal?.proposal_id === "string" &&
    activeProposal.proposal_id.trim() !== "";
}
