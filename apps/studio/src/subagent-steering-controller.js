import {
  buildSteeringContextPayload,
  canInterruptDelegation,
  interruptSubagentTask,
  steerSubagentTask,
  unfinishedSteerableDelegations,
} from "./subagent-steering-client.js";

function emptyDrawerDraft() {
  return {
    instruction: "",
    focusOverride: "",
    notesText: "",
    urlsText: "",
    workspacePathsText: "",
    contextOpen: false,
  };
}

function emptyMainState() {
  return {
    targetDagId: "",
    targetTaskId: "",
    mode: "next_round",
    contextOpen: false,
    focusOverride: "",
    notesText: "",
    urlsText: "",
  };
}

export function createSubagentSteeringController({
  request,
  getState,
  getWorkspaceDetail,
  refreshWorkspace,
  render,
  renderTaskWorkspaceSurface,
  isActionLoading,
  setActionLoading,
  workspaceMentionFiles,
  clearWorkspaceMentions,
  saveTaskComposerContinuity,
  documentRef = typeof document !== "undefined" ? document : null,
}) {
  const drawerDrafts = new Map();
  const drawerFeedback = new Map();
  let mainState = emptyMainState();

  function getDrawerDraft(taskId) {
    if (!taskId) return emptyDrawerDraft();
    if (!drawerDrafts.has(taskId)) drawerDrafts.set(taskId, emptyDrawerDraft());
    return drawerDrafts.get(taskId);
  }

  function getDrawerFeedback(taskId) {
    return drawerFeedback.get(taskId) || { error: "", notice: "" };
  }

  function getMainState() {
    return mainState;
  }

  function resetForTaskSwitch() {
    mainState = emptyMainState();
    drawerFeedback.clear();
  }

  function activeMainTarget(detail = getWorkspaceDetail()) {
    if (!mainState.targetTaskId) return null;
    const candidates = unfinishedSteerableDelegations(detail);
    const match = candidates.find((item) => item.task_id === mainState.targetTaskId) || null;
    if (!match) {
      mainState.targetDagId = "";
      mainState.targetTaskId = "";
      mainState.mode = "next_round";
    }
    return match;
  }

  function captureInput(target) {
    if (!target) return false;
    const drawerField = target.dataset?.subagentSteerField;
    if (drawerField && target.dataset?.taskId) {
      const draft = getDrawerDraft(target.dataset.taskId);
      draft[drawerField] = String(target.value ?? "");
      if (drawerField !== "instruction" && draft[drawerField].trim()) {
        draft.contextOpen = true;
      }
      drawerFeedback.delete(target.dataset.taskId);
      return true;
    }
    const mainField = target.dataset?.mainSteerField;
    if (mainField && Object.prototype.hasOwnProperty.call(mainState, mainField)) {
      mainState[mainField] = String(target.value ?? "");
      return true;
    }
    return false;
  }

  function selectMainTarget({ dagId = "", taskId = "", focusComposer = false } = {}) {
    const detail = getWorkspaceDetail();
    const candidates = unfinishedSteerableDelegations(detail);
    const match = taskId ? candidates.find((item) => item.task_id === taskId) || null : null;
    mainState.targetDagId = match ? (dagId || match.dag_id) : "";
    mainState.targetTaskId = match ? match.task_id : "";
    if (!match || !canInterruptDelegation(match)) {
      mainState.mode = "next_round";
    }
    renderTaskWorkspaceSurface();
    if (focusComposer && documentRef) {
      const input = documentRef.querySelector('textarea[data-field="planner.intent"]');
      input?.focus?.();
      input?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    }
  }

  function setMainMode(mode) {
    const target = activeMainTarget();
    mainState.mode = mode === "interrupt_now" && target && canInterruptDelegation(target)
      ? "interrupt_now"
      : "next_round";
    renderTaskWorkspaceSurface();
  }

  function toggleMainContext() {
    mainState.contextOpen = !mainState.contextOpen;
    renderTaskWorkspaceSurface();
  }

  async function submitFromDrawer({ dagId, taskId, mode = "next_round" }) {
    if (!dagId || !taskId) return;
    if (isActionLoading("subagent-steer", taskId)) return;
    const draft = getDrawerDraft(taskId);
    const instruction = String(draft.instruction || "").trim();
    if (!instruction) {
      drawerFeedback.set(taskId, { error: "请先输入引导指令内容。", notice: "" });
      render();
      return;
    }
    setActionLoading("subagent-steer", taskId, true);
    drawerFeedback.delete(taskId);
    render();
    try {
      const context = buildSteeringContextPayload({
        focusOverride: draft.focusOverride,
        notesText: draft.notesText,
        urlsText: draft.urlsText,
        workspacePaths: draft.workspacePathsText,
      });
      const result = await steerSubagentTask({
        request,
        dagId,
        taskId,
        instruction,
        mode,
        context,
      });
      drawerDrafts.set(taskId, emptyDrawerDraft());
      drawerFeedback.set(taskId, {
        error: "",
        notice: result?.interrupted
          ? "已立即打断当前轮次，并携带新引导继续执行。"
          : mode === "interrupt_now"
            ? "引导已提交，将立即生效。"
            : "引导已入队，将在该子 Agent 下一轮生效。",
      });
      await refreshWorkspace();
    } catch (error) {
      drawerFeedback.set(taskId, {
        error: error?.message || "发送中途引导失败。",
        notice: "",
      });
    } finally {
      setActionLoading("subagent-steer", taskId, false);
      render();
    }
  }

  async function submitFromMainComposer(content) {
    const state = getState();
    const detail = getWorkspaceDetail();
    const target = activeMainTarget(detail);
    if (!target) return false;
    if (isActionLoading("subagent-steer", target.task_id)) return true;
    const trimmed = String(content || "").trim();
    if (!trimmed) {
      state.planner.error = "请先输入要发送给该子 Agent 的引导内容。";
      renderTaskWorkspaceSurface();
      return true;
    }
    const mode = mainState.mode === "interrupt_now" && canInterruptDelegation(target)
      ? "interrupt_now"
      : "next_round";
    setActionLoading("subagent-steer", target.task_id, true);
    state.planner.error = null;
    renderTaskWorkspaceSurface();
    try {
      const mentionPaths = typeof workspaceMentionFiles === "function" ? workspaceMentionFiles() : [];
      const context = buildSteeringContextPayload({
        focusOverride: mainState.focusOverride,
        notesText: mainState.notesText,
        urlsText: mainState.urlsText,
        workspacePaths: mentionPaths,
      });
      const result = await steerSubagentTask({
        request,
        dagId: target.dag_id,
        taskId: target.task_id,
        instruction: trimmed,
        mode,
        context,
      });
      state.planner.intent = "";
      state.planner.error = null;
      mainState.focusOverride = "";
      mainState.notesText = "";
      mainState.urlsText = "";
      mainState.contextOpen = false;
      clearWorkspaceMentions?.();
      saveTaskComposerContinuity?.();
      state.notice = result?.interrupted
        ? `已打断「${target.node_name}」当前轮次并注入新引导，正在同一对话中续跑。`
        : `已向「${target.node_name}」发送中途引导，将在下一轮生效。`;
      await refreshWorkspace();
    } catch (error) {
      state.planner.error = error?.message || "发送中途引导失败。";
    } finally {
      setActionLoading("subagent-steer", target.task_id, false);
      renderTaskWorkspaceSurface();
    }
    return true;
  }

  async function interruptTask({ dagId, taskId, mode = "pause" }) {
    if (!dagId || !taskId) return;
    const actionKey = `subagent-interrupt:${taskId}`;
    if (isActionLoading("subagent-interrupt", taskId)) return;
    const state = getState();
    setActionLoading("subagent-interrupt", taskId, true);
    drawerFeedback.delete(taskId);
    render();
    try {
      await interruptSubagentTask({
        request,
        dagId,
        taskId,
        mode,
        reason: mode === "cancel" ? "Cancelled by user from Studio." : "Paused by user for steering.",
      });
      const okMsg = mode === "cancel"
        ? "已取消该子 Agent，不影响其他并行节点。"
        : "已暂停该子 Agent，你可以补充引导后点击恢复执行。";
      drawerFeedback.set(taskId, { error: "", notice: okMsg });
      state.notice = okMsg;
      await refreshWorkspace();
    } catch (error) {
      const errMsg = error?.message || `操作失败（${actionKey}）。`;
      drawerFeedback.set(taskId, { error: errMsg, notice: "" });
      state.planner.error = errMsg;
    } finally {
      setActionLoading("subagent-interrupt", taskId, false);
      render();
    }
  }

  function handleClickAction(action, button) {
    if (action === "submit-subagent-steer") {
      void submitFromDrawer({
        dagId: button.dataset.dagId || "",
        taskId: button.dataset.taskId || "",
        mode: button.dataset.mode || "next_round",
      });
      return true;
    }
    if (action === "interrupt-subagent-task") {
      void interruptTask({
        dagId: button.dataset.dagId || "",
        taskId: button.dataset.taskId || "",
        mode: button.dataset.mode || "pause",
      });
      return true;
    }
    if (action === "select-main-steering-target") {
      selectMainTarget({
        dagId: button.dataset.dagId || "",
        taskId: button.dataset.taskId || "",
        focusComposer: button.dataset.focusComposer === "true",
      });
      return true;
    }
    if (action === "set-main-steering-mode") {
      setMainMode(button.dataset.mode || "next_round");
      return true;
    }
    if (action === "toggle-main-steering-context") {
      toggleMainContext();
      return true;
    }
    return false;
  }

  return {
    getDrawerDraft,
    getDrawerFeedback,
    getMainState,
    resetForTaskSwitch,
    activeMainTarget,
    captureInput,
    selectMainTarget,
    setMainMode,
    toggleMainContext,
    submitFromDrawer,
    submitFromMainComposer,
    interruptTask,
    handleClickAction,
  };
}
