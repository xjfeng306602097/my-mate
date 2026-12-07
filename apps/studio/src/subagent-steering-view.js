import {
  canInterruptDelegation,
  canPauseDelegation,
  isSteerableDelegation,
  unfinishedSteerableDelegations,
} from "./subagent-steering-client.js";

function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function statusShortLabel(status) {
  const value = String(status || "").toLowerCase();
  if (value === "running" || value === "working" || value === "accepted") return "运行中";
  if (value === "queued") return "排队中";
  if (value === "blocked" || value === "waiting_human") return "已暂停";
  if (value === "failed") return "失败可恢复";
  return value || "待执行";
}

function statusDotTone(status) {
  const value = String(status || "").toLowerCase();
  if (value === "running" || value === "working" || value === "accepted") return "info";
  if (value === "blocked" || value === "waiting_human") return "warn";
  if (value === "failed") return "danger";
  return "neutral";
}

export function renderSteeringHistoryChips(steering, { escapeHtml = defaultEscapeHtml } = {}) {
  const pending = Array.isArray(steering?.pending) ? steering.pending : [];
  const applied = Array.isArray(steering?.recent_applied) ? steering.recent_applied : [];
  if (!pending.length && !applied.length) return "";
  const pendingHtml = pending.map((entry) => `<div class="subagent-steering-chip is-pending">
    <span class="subagent-steering-chip-text">${escapeHtml(entry.instruction)}</span>
    <span class="subagent-steering-chip-meta">
      ${entry.has_context ? '<span class="badge neutral">+Context</span>' : ""}
      <span class="badge warn">${entry.mode === "interrupt_now" ? "打断生效中" : "排队中 · 下一轮生效"}</span>
    </span>
  </div>`).join("");
  const appliedHtml = applied.slice(-3).map((entry) => `<div class="subagent-steering-chip is-applied">
    <span class="subagent-steering-chip-text">${escapeHtml(entry.instruction)}</span>
    <span class="subagent-steering-chip-meta">
      ${entry.has_context ? '<span class="badge neutral">+Context</span>' : ""}
      <span class="badge success">已生效</span>
    </span>
  </div>`).join("");
  return `<div class="subagent-steering-history" data-agent-steering-history>${pendingHtml}${appliedHtml}</div>`;
}

export function renderDrawerSteeringPanel(item, detail, draft = {}, {
  escapeHtml = defaultEscapeHtml,
  busy = false,
  error = "",
  notice = "",
} = {}) {
  if (!item || !item.dag_id || !item.task_id) return "";
  const steering = item.steering || null;
  const steerable = isSteerableDelegation(item, detail);
  const historyHtml = renderSteeringHistoryChips(steering, { escapeHtml });

  if (!steerable) {
    if (steering?.blocked_reason === "pending_gate") {
      return `<div class="subagent-steering-panel" data-subagent-steering-state="blocked">
        <div class="subagent-steering-header"><strong>中途引导（Steering）</strong><span class="badge warn">等待 Gate</span></div>
        <p class="subagent-steering-blocked-note">请先处理该节点的待确认 Gate，再发送中途引导指令。</p>
        ${historyHtml}
      </div>`;
    }
    if (!historyHtml) return "";
    return `<div class="subagent-steering-panel" data-subagent-steering-state="terminal">
      <div class="subagent-steering-header"><strong>历史引导记录</strong><small>已完成节点不再修改</small></div>
      ${historyHtml}
    </div>`;
  }

  const canInterrupt = canInterruptDelegation(item);
  const canPause = canPauseDelegation(item);
  const canResume = Boolean(steering?.can_resume || ["blocked", "failed"].includes(String(item.status || "").toLowerCase()));
  const instruction = typeof draft.instruction === "string" ? draft.instruction : "";
  const focusOverride = typeof draft.focusOverride === "string" ? draft.focusOverride : "";
  const notesText = typeof draft.notesText === "string" ? draft.notesText : "";
  const urlsText = typeof draft.urlsText === "string" ? draft.urlsText : "";
  const workspacePathsText = typeof draft.workspacePathsText === "string" ? draft.workspacePathsText : "";
  const contextOpen = Boolean(draft.contextOpen || focusOverride || notesText || urlsText || workspacePathsText);
  const sendLabel = canResume ? "带引导恢复执行" : "发送引导（下一轮生效）";
  const dagId = escapeHtml(item.dag_id);
  const taskId = escapeHtml(item.task_id);

  return `<div class="subagent-steering-panel" data-subagent-steering-state="active" data-dag-id="${dagId}" data-task-id="${taskId}">
    <div class="subagent-steering-header">
      <div><strong>中途引导（Steering）</strong> <small>保留已收集证据与模型/权限边界</small></div>
      <span class="badge ${statusDotTone(item.status)}">${escapeHtml(statusShortLabel(item.status))}</span>
    </div>
    <div data-agent-steering-status-host>${historyHtml}</div>
    ${error ? `<div class="subagent-steering-feedback is-error" role="alert">${escapeHtml(error)}</div>` : ""}
    ${notice ? `<div class="subagent-steering-feedback is-ok" role="status">${escapeHtml(notice)}</div>` : ""}
    <textarea
      class="subagent-steering-textarea"
      rows="2"
      data-subagent-steer-field="instruction"
      data-task-id="${taskId}"
      placeholder="输入方向调整或补充要求（例如：聚焦 2024 年官方统计公报，补充年龄分段对比）..."
      ${busy ? "disabled" : ""}
    >${escapeHtml(instruction)}</textarea>
    <details class="subagent-steering-context" ${contextOpen ? "open" : ""}>
      <summary>补充 Context（可选：方向重点 / 参考材料 / URL / 工作区文件）</summary>
      <div class="subagent-steering-context-fields">
        <label>
          <span>聚焦方向（可选）</span>
          <input class="subagent-steering-input" type="text" data-subagent-steer-field="focusOverride" data-task-id="${taskId}" value="${escapeHtml(focusOverride)}" placeholder="例如：优先核实常住人口与 60 岁以上占比" ${busy ? "disabled" : ""} />
        </label>
        <label>
          <span>补充背景资料 / 数据片段（每行一条）</span>
          <textarea class="subagent-steering-textarea" rows="2" data-subagent-steer-field="notesText" data-task-id="${taskId}" placeholder="粘贴要注入给该子 Agent 的参考事实、口径说明或约束..." ${busy ? "disabled" : ""}>${escapeHtml(notesText)}</textarea>
        </label>
        <label>
          <span>指定参考链接 URL（每行一个，仅 http/https）</span>
          <textarea class="subagent-steering-textarea" rows="2" data-subagent-steer-field="urlsText" data-task-id="${taskId}" placeholder="https://..." ${busy ? "disabled" : ""}>${escapeHtml(urlsText)}</textarea>
        </label>
        <label>
          <span>指定工作区文件路径（逗号或换行分隔）</span>
          <input class="subagent-steering-input" type="text" data-subagent-steer-field="workspacePathsText" data-task-id="${taskId}" value="${escapeHtml(workspacePathsText)}" placeholder="例如：docs/notes.md, data/stats.csv" ${busy ? "disabled" : ""} />
        </label>
      </div>
    </details>
    <div class="subagent-steering-actions">
      <div class="subagent-steering-actions-group">
        <button class="primary" type="button" data-action="submit-subagent-steer" data-dag-id="${dagId}" data-task-id="${taskId}" data-mode="next_round" ${busy ? "disabled" : ""}>${escapeHtml(busy ? "发送中..." : sendLabel)}</button>
        ${canInterrupt ? `<button class="secondary" type="button" data-action="submit-subagent-steer" data-dag-id="${dagId}" data-task-id="${taskId}" data-mode="interrupt_now" title="立即中止当前轮次并带着新引导在同一对话中继续" ${busy ? "disabled" : ""}>立即打断并重引导</button>` : ""}
      </div>
      <div class="subagent-steering-actions-group">
        ${canPause ? `<button class="secondary danger-action" type="button" data-action="interrupt-subagent-task" data-dag-id="${dagId}" data-task-id="${taskId}" data-mode="pause" title="仅暂停这个子 Agent，不影响其他并行节点" ${busy ? "disabled" : ""}>暂停此子 Agent</button>` : ""}
      </div>
    </div>
  </div>`;
}

export function renderMainComposerSteeringBar(detail, steeringState = {}, {
  escapeHtml = defaultEscapeHtml,
  busy = false,
} = {}) {
  const candidates = unfinishedSteerableDelegations(detail);
  if (!candidates.length) return "";
  const selectedTaskId = steeringState.targetTaskId || "";
  const activeTarget = selectedTaskId
    ? candidates.find((item) => item.task_id === selectedTaskId) || null
    : null;
  const mode = activeTarget && steeringState.mode === "interrupt_now" && canInterruptDelegation(activeTarget)
    ? "interrupt_now"
    : "next_round";
  const canInterrupt = Boolean(activeTarget && canInterruptDelegation(activeTarget));
  const contextOpen = Boolean(steeringState.contextOpen);
  const focusOverride = typeof steeringState.focusOverride === "string" ? steeringState.focusOverride : "";
  const notesText = typeof steeringState.notesText === "string" ? steeringState.notesText : "";
  const urlsText = typeof steeringState.urlsText === "string" ? steeringState.urlsText : "";

  return `<div class="main-subagent-steering-bar ${activeTarget ? "is-targeting-subagent" : ""}" data-main-subagent-steering-bar>
    <div class="main-subagent-steering-targets" role="group" aria-label="Steering target">
      <span class="main-subagent-steering-label">发送目标</span>
      <button type="button" class="main-subagent-target-pill ${!activeTarget ? "is-active" : ""}" data-action="select-main-steering-target" data-task-id="" data-dag-id="">
        <span>主 Agent</span>
      </button>
      ${candidates.map((item) => {
        const isActive = activeTarget?.task_id === item.task_id;
        const pendingCount = Number(item.steering?.pending_count || 0);
        return `<button type="button" class="main-subagent-target-pill ${isActive ? "is-active" : ""}" data-action="select-main-steering-target" data-dag-id="${escapeHtml(item.dag_id)}" data-task-id="${escapeHtml(item.task_id)}" title="${escapeHtml(`${item.node_name} (${statusShortLabel(item.status)})`)}">
          <span class="status-dot ${statusDotTone(item.status)}" aria-hidden="true"></span>
          <span>${escapeHtml(item.node_name || item.agent_name || "Sub Agent")}</span>
          <small>${escapeHtml(statusShortLabel(item.status))}</small>
          ${pendingCount > 0 ? `<span class="main-subagent-target-count" title="待生效引导数">${escapeHtml(String(pendingCount))}</span>` : ""}
        </button>`;
      }).join("")}
    </div>
    ${activeTarget ? `<div class="main-subagent-steering-controls">
      <div class="main-subagent-mode-group">
        <span>生效方式：</span>
        <button type="button" class="main-subagent-mode-btn ${mode === "next_round" ? "is-active" : ""}" data-action="set-main-steering-mode" data-mode="next_round" ${busy ? "disabled" : ""}>下一轮生效</button>
        ${canInterrupt ? `<button type="button" class="main-subagent-mode-btn is-interrupt ${mode === "interrupt_now" ? "is-active" : ""}" data-action="set-main-steering-mode" data-mode="interrupt_now" ${busy ? "disabled" : ""}>立即打断并重引导</button>` : ""}
        <button type="button" class="main-subagent-mode-btn ${contextOpen ? "is-active" : ""}" data-action="toggle-main-steering-context" ${busy ? "disabled" : ""}>${contextOpen ? "收起补充 Context" : "+ 补充 Context"}</button>
      </div>
      <div class="main-subagent-mode-group">
        ${canPauseDelegation(activeTarget) ? `<button type="button" class="main-subagent-mode-btn" data-action="interrupt-subagent-task" data-dag-id="${escapeHtml(activeTarget.dag_id)}" data-task-id="${escapeHtml(activeTarget.task_id)}" data-mode="pause" ${busy ? "disabled" : ""}>暂停该节点</button>` : ""}
        <button type="button" class="main-subagent-mode-btn" data-action="select-main-steering-target" data-task-id="" data-dag-id="">返回主 Agent</button>
      </div>
    </div>
    ${contextOpen ? `<div class="subagent-steering-context-fields">
      <label>
        <span>聚焦方向（可选）</span>
        <input class="subagent-steering-input" type="text" data-main-steer-field="focusOverride" value="${escapeHtml(focusOverride)}" placeholder="调整该子 Agent 当前研究/处理重点..." ${busy ? "disabled" : ""} />
      </label>
      <label>
        <span>补充 Context 资料（每行一条；主输入框里的 @文件 也会一并注入）</span>
        <textarea class="subagent-steering-textarea" rows="2" data-main-steer-field="notesText" placeholder="粘贴补充数据、口径或背景约束..." ${busy ? "disabled" : ""}>${escapeHtml(notesText)}</textarea>
      </label>
      <label>
        <span>优先参考 URL（每行一个，仅 http/https）</span>
        <input class="subagent-steering-input" type="text" data-main-steer-field="urlsText" value="${escapeHtml(urlsText)}" placeholder="https://..." ${busy ? "disabled" : ""} />
      </label>
    </div>` : ""}` : ""}
  </div>`;
}
