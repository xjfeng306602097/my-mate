import { publicBrowserRuntimeState, BROWSER_PREVIEW_STALE_TIMEOUT_MS } from "./browser-preview-store.js";
import { getActiveSessionWorkspaceBinding } from "./workspace-binding-store.js";

const runtimes = new Map<string, { runtimeId: string; updatedAt: number; sessions: Record<string, unknown>[] }>();

export function updateBrowserRuntimeState(instanceId: string, runtimeId: string, sessions: unknown, now = Date.now()): void {
  if (!Array.isArray(sessions)) return;
  const owned = sessions.slice(0, 200).filter((item): item is Record<string, unknown> => {
    if (!item || typeof item !== "object" || typeof item.owner_task_id !== "string") return false;
    const binding = getActiveSessionWorkspaceBinding(item.owner_task_id);
    return binding?.desktop_instance_id === instanceId;
  }).map(item => ({
    browser_session_id: String(item.browser_session_id || "").slice(0, 160),
    owner_task_id: item.owner_task_id, mode: item.mode, shared_surface: item.shared_surface === true,
    mounted: item.mounted === true, page_status: item.status, ...publicBrowserRuntimeState(item),
  }));
  runtimes.set(instanceId, { runtimeId, updatedAt: now, sessions: owned });
}

export function browserRuntimeContext(taskId: string, now = Date.now()) {
  const binding = getActiveSessionWorkspaceBinding(taskId);
  if (!binding) return { available: false, reason: "workspace_binding_inactive", owner_task_id: taskId, sessions: [] };
  const runtime = runtimes.get(binding.desktop_instance_id);
  if (!runtime) return { available: false, reason: "desktop_browser_not_reported", owner_task_id: taskId, sessions: [] };
  if (now - runtime.updatedAt > BROWSER_PREVIEW_STALE_TIMEOUT_MS) return { available: false, reason: "desktop_heartbeat_timeout", owner_task_id: taskId, sessions: [] };
  return { available: true, reason: null, owner_task_id: taskId, desktop_runtime_id: runtime.runtimeId, updated_at: new Date(runtime.updatedAt).toISOString(), sessions: runtime.sessions.filter(item => item.owner_task_id === taskId) };
}
