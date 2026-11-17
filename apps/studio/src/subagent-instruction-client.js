/** Keep human steering in the delegated task instead of opening a competing turn. */
export async function submitSubagentInstruction(state, session, content, ui) {
  if (state.attachmentSaving || state.pendingConversationFiles?.length || ui.workspaceMentionFiles().length) {
    state.planner.error = "Send attachments through the main task. Your draft and file selections are retained.";
    ui.renderTaskWorkspaceSurface();
    return;
  }
  if (ui.isActionLoading("subagent-instruction", session.session_id)) return;
  ui.setActionLoading("subagent-instruction", session.session_id, true);
  try {
    await ui.request(`/api/sessions/${encodeURIComponent(session.session_id)}/messages`, {
      method: "POST", headers: { "x-request-id": crypto.randomUUID() }, body: JSON.stringify({ content }),
    });
    if (state.selectedSessionId === session.session_id && state.planner.intent.trim() === content) {
      state.planner.intent = "";
      state.planner.error = null;
      state.notice = "Instruction saved. The Agent will apply it at its next continuation point.";
      ui.saveTaskComposerContinuity();
    }
  } catch (error) {
    if (state.selectedSessionId === session.session_id) state.planner.error = error.message;
  } finally {
    ui.setActionLoading("subagent-instruction", session.session_id, false);
    ui.renderTaskWorkspaceSurface();
  }
}
