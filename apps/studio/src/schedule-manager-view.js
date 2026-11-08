export function renderScheduleRunControl(run, escapeHtml, saving = false) {
  if (!run || ["completed", "failed", "cancelled"].includes(run.status)) return "";
  if (run.cancel_requested_at) return '<small role="status">Stopping…</small>';
  const abandon = ["waiting_human", "recovery_required"].includes(run.status);
  return `<button type="button" class="mini-button danger-action" data-action="cancel-schedule-run" data-schedule-id="${escapeHtml(run.schedule_id)}" data-run-id="${escapeHtml(run.run_id)}" ${saving ? "disabled" : ""}>${abandon ? "Abandon task" : "Cancel task"}</button>`;
}

export function renderScheduledTaskControl(detail, runs, escapeHtml, saving) {
  const session = detail?.session;
  const scheduleId = session?.metadata?.schedule_id, runId = session?.metadata?.schedule_run_id;
  if (!session?.metadata?.schedule_invocation || !scheduleId || !runId) return "";
  const checkpoint = detail.task_checkpoint?.status;
  const saved = (runs?.[scheduleId] || []).find(run => run.run_id === runId);
  return renderScheduleRunControl({ ...saved, schedule_id: scheduleId, run_id: runId,
    status: checkpoint === "superseded" ? "cancelled" : checkpoint === "completed" ? "completed" : saved?.status || (checkpoint === "resumable" ? "recovery_required" : session.status),
  }, escapeHtml, saving);
}

export function renderScheduleManagerView({ state, getConversationTargets, conversationTargetValue, asyncResourcePresentation, escapeHtml, renderResourceStatus, AUTONOMY_MODES, autonomyModeCopy, scheduleAuthorizationCopy, formatWorkspaceTimestamp, renderResourceSkeleton }) {
  const scheduleDraft = state.schedules.draft;
  const scheduleDraftValid = scheduleDraft.name.trim() && scheduleDraft.prompt.trim() && scheduleDraft.timezone.trim() &&
    scheduleDraft.providerConnectionId && scheduleDraft.model &&
    (scheduleDraft.taskMode !== "resume_task" || scheduleDraft.sessionId) &&
    (scheduleDraft.recurrenceKind !== "once" || scheduleDraft.onceAt) &&
    (scheduleDraft.recurrenceKind !== "cron" || scheduleDraft.cronExpression.trim());
  const conversationTargets = getConversationTargets();
  const selectedTargetValue = scheduleDraft.providerConnectionId && scheduleDraft.model
    ? conversationTargetValue(scheduleDraft.providerConnectionId, scheduleDraft.model)
    : "";
  const scheduleResourcePresentation = asyncResourcePresentation(state.resources.schedules, state.schedules.items.length);
  return `
    <section class="schedule-settings-panel scheduled-workspace-panel">
      <div class="autonomy-policy-heading">
        <div><h3>Scheduled Tasks</h3><p>${escapeHtml(`${state.schedules.items.length} schedule${state.schedules.items.length === 1 ? "" : "s"}`)}</p></div>
      </div>
      ${scheduleResourcePresentation === "stale" || scheduleResourcePresentation === "error" ? renderResourceStatus(state.resources.schedules, state.schedules.items.length, { errorTitle: "Scheduled Tasks unavailable", staleTitle: "Showing saved schedules" }) : ""}
      ${state.schedules.editorOpen ? `
        <div class="schedule-editor">
          <div class="schedule-editor-grid">
            <label><span>Name</span><input data-field="schedule.name" value="${escapeHtml(scheduleDraft.name)}" placeholder="Daily project review" /></label>
            <label><span>Timezone</span><input data-field="schedule.timezone" value="${escapeHtml(scheduleDraft.timezone)}" placeholder="Asia/Shanghai" /></label>
            <label><span>Task</span><select data-field="schedule.taskMode"><option value="new_task" ${scheduleDraft.taskMode === "new_task" ? "selected" : ""}>Create a new Task</option><option value="resume_task" ${scheduleDraft.taskMode === "resume_task" ? "selected" : ""}>Resume an existing Task</option></select></label>
            ${scheduleDraft.taskMode === "resume_task" ? `<label><span>Existing Task</span><select data-field="schedule.sessionId"><option value="">Select Task</option>${state.sessions.map((session) => `<option value="${escapeHtml(session.session_id)}" ${scheduleDraft.sessionId === session.session_id ? "selected" : ""}>${escapeHtml(session.title || session.session_id)}</option>`).join("")}</select></label>` : `<label><span>Task title</span><input data-field="schedule.taskTitle" value="${escapeHtml(scheduleDraft.taskTitle)}" placeholder="Defaults to schedule name" /></label>`}
            <label class="span-2"><span>Model</span><select data-field="schedule.conversationTarget" ${conversationTargets.length ? "" : "disabled"}><option value="">Select verified model</option>${conversationTargets.map((target) => `<option value="${escapeHtml(conversationTargetValue(target.connection.connection_id, target.model))}" ${selectedTargetValue === conversationTargetValue(target.connection.connection_id, target.model) ? "selected" : ""}>${escapeHtml(`${target.connection.name} / ${target.model}`)}</option>`).join("")}</select></label>
            <label><span>Autonomy</span><select data-field="schedule.autonomyMode">${AUTONOMY_MODES.map((mode) => `<option value="${mode}" ${scheduleDraft.autonomyMode === mode ? "selected" : ""}>${escapeHtml(autonomyModeCopy(mode).label)}</option>`).join("")}</select></label>
            <label><span>Recurrence</span><select data-field="schedule.recurrenceKind"><option value="once" ${scheduleDraft.recurrenceKind === "once" ? "selected" : ""}>Once</option><option value="interval" ${scheduleDraft.recurrenceKind === "interval" ? "selected" : ""}>Interval</option><option value="cron" ${scheduleDraft.recurrenceKind === "cron" ? "selected" : ""}>Cron</option></select></label>
            ${scheduleDraft.recurrenceKind === "once" ? `<label><span>Run at</span><input type="datetime-local" data-field="schedule.onceAt" value="${escapeHtml(scheduleDraft.onceAt)}" /></label>` : scheduleDraft.recurrenceKind === "interval" ? `<label><span>Every (minutes)</span><input type="number" min="1" max="525600" data-field="schedule.intervalMinutes" value="${escapeHtml(String(scheduleDraft.intervalMinutes))}" /></label>` : `<label><span>Cron expression</span><input data-field="schedule.cronExpression" value="${escapeHtml(scheduleDraft.cronExpression)}" placeholder="0 9 * * *" /></label>`}
            <label class="schedule-enabled-field"><input type="checkbox" data-field="schedule.enabled" ${scheduleDraft.enabled ? "checked" : ""} /><span>Enabled</span></label>
            <label class="schedule-prompt-field"><span>Instruction</span><textarea rows="4" data-field="schedule.prompt" placeholder="What should My Mate do when this schedule runs?">${escapeHtml(scheduleDraft.prompt)}</textarea></label>
          </div>
          <div class="schedule-preauthorization"><strong>Pre-authorization</strong><span>${escapeHtml(scheduleAuthorizationCopy(scheduleDraft.autonomyMode))}</span></div>
          <div class="schedule-editor-actions"><button class="secondary" data-action="cancel-schedule-editor">Cancel</button><button class="primary" data-action="save-schedule" ${state.schedules.saving || !scheduleDraftValid ? "disabled" : ""}>${state.schedules.editingId ? "Save changes" : "Create schedule"}</button></div>
        </div>
      ` : ""}
      <div class="schedule-list">
        ${state.schedules.items.map((schedule) => {
          const recurrence = schedule.recurrence?.kind === "cron"
            ? `${schedule.recurrence.expression} / ${schedule.timezone}`
            : schedule.recurrence?.kind === "interval"
              ? `Every ${schedule.recurrence.interval_minutes} minutes / ${schedule.timezone}`
              : `Once / ${formatWorkspaceTimestamp(schedule.recurrence?.run_at)}`;
          const historyOpen = state.schedules.historyId === schedule.schedule_id;
          const runs = state.schedules.runs[schedule.schedule_id] || [];
          const modelLabel = schedule.model || state.providerConnections.find((connection) => connection.connection_id === schedule.provider_connection_id)?.default_model || "Workspace default";
          const agentLabel = schedule.agent_binding_snapshot
            ? `${schedule.agent_binding_snapshot.agent_name || schedule.agent_binding_snapshot.agent_id}@${schedule.agent_binding_snapshot.agent_version}`
            : "Legacy Agent binding";
          return `<article class="schedule-row ${schedule.enabled ? "" : "is-disabled"}">
            <div class="schedule-row-main"><span class="status-dot ${schedule.enabled ? "success" : "neutral"}"></span><span><strong title="${escapeHtml(schedule.name)}">${escapeHtml(schedule.name)}</strong><small title="${escapeHtml(schedule.prompt)}">${escapeHtml(recurrence)} / ${escapeHtml(modelLabel)} / ${escapeHtml(agentLabel)} / next ${escapeHtml(schedule.next_run_at ? formatWorkspaceTimestamp(schedule.next_run_at) : "disabled")}</small></span></div>
            <div class="schedule-row-actions">
              <button class="secondary" data-action="run-schedule" data-schedule-id="${escapeHtml(schedule.schedule_id)}" ${state.schedules.saving ? "disabled" : ""}>Run now</button>
              <button class="secondary" data-action="toggle-schedule-history" data-schedule-id="${escapeHtml(schedule.schedule_id)}">History</button>
              <button class="secondary" data-action="edit-schedule" data-schedule-id="${escapeHtml(schedule.schedule_id)}">Edit</button>
              <button class="secondary" data-action="toggle-schedule" data-schedule-id="${escapeHtml(schedule.schedule_id)}" data-enabled="${schedule.enabled ? "false" : "true"}" ${state.schedules.saving ? "disabled" : ""}>${schedule.enabled ? "Pause" : "Enable"}</button>
              ${state.schedules.deleteConfirmId === schedule.schedule_id ? `<button class="secondary" data-action="cancel-delete-schedule">Cancel</button><button class="secondary danger-action" data-action="confirm-delete-schedule" data-schedule-id="${escapeHtml(schedule.schedule_id)}">Confirm delete</button>` : `<button class="secondary danger-action" data-action="prepare-delete-schedule" data-schedule-id="${escapeHtml(schedule.schedule_id)}">Delete</button>`}
            </div>
            ${historyOpen ? `<div class="schedule-history">${runs.map((run) => `<div><span class="status-dot ${run.status === "completed" ? "success" : run.status === "failed" ? "danger" : "warn"}"></span><strong>${escapeHtml(run.status.replaceAll("_", " "))}</strong><small>${escapeHtml(formatWorkspaceTimestamp(run.started_at || run.queued_at))}${run.error_message ? ` / ${escapeHtml(run.error_message)}` : ""}</small>${run.session_id ? `<button class="mini-button" data-action="open-schedule-task" data-session-id="${escapeHtml(run.session_id)}">Open Task</button>` : ""}${renderScheduleRunControl(run, escapeHtml, state.schedules.saving)}</div>`).join("") || '<p class="muted">No runs yet.</p>'}</div>` : ""}
          </article>`;
        }).join("") || (scheduleResourcePresentation === "loading" ? renderResourceSkeleton("Loading Scheduled Tasks", 4) : '<div class="product-empty"><strong>No scheduled Tasks</strong><span>Create one here or ask My Mate in a conversation.</span></div>')}
      </div>
    </section>
  `;
}

