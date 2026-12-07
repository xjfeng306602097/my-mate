import { buildSteeringContextPayload } from "./subagent-steering-client.js";

/** Keep human steering in the delegated task instead of opening a competing turn. */
export async function submitSubagentInstruction(state, session, content, ui, options = {}) {
  if (state.attachmentSaving || state.pendingConversationFiles?.length) {
    state.planner.error = "Send binary attachments through the main task. Workspace @file references are supported directly.";
    ui.renderTaskWorkspaceSurface();
    return;
  }
  if (ui.isActionLoading("subagent-instruction", session.session_id)) return;
  ui.setActionLoading("subagent-instruction", session.session_id, true);
  try {
    const workspacePaths = typeof ui.workspaceMentionFiles === "function" ? ui.workspaceMentionFiles() : [];
    const context = options.context || buildSteeringContextPayload({ workspacePaths });
    const mode = options.mode === "interrupt_now" ? "interrupt_now" : "next_round";
    await ui.request(`/api/sessions/${encodeURIComponent(session.session_id)}/messages`, {
      method: "POST",
      headers: { "x-request-id": crypto.randomUUID() },
      body: JSON.stringify({
        content,
        mode,
        ...(context ? { context } : {}),
      }),
    });
    if (state.selectedSessionId === session.session_id && state.planner.intent.trim() === content) {
      state.planner.intent = "";
      state.planner.error = null;
      state.notice = mode === "interrupt_now"
        ? "Steering sent. Interrupting current round and resuming with your instruction."
        : "Steering saved. The Sub Agent will apply it at its next continuation boundary.";
      ui.clearWorkspaceMentions?.();
      ui.saveTaskComposerContinuity();
    }
  } catch (error) {
    if (state.selectedSessionId === session.session_id) state.planner.error = error.message;
  } finally {
    ui.setActionLoading("subagent-instruction", session.session_id, false);
    ui.renderTaskWorkspaceSurface();
  }
}
