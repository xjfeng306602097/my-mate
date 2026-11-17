const fs = require("node:fs");
const path = require("node:path");

async function loadWorkspaceNotifications(request) {
  const identity = await request("/api/auth/me");
  const workspaceIds = [...new Set((identity.available_workspaces || []).map(item => item.workspace_id).filter(Boolean))];
  const pages = await Promise.allSettled(workspaceIds.map(async workspaceId => {
    const page = await request("/api/notifications?status=unread", { headers: { "x-my-mate-workspace-id": workspaceId } });
    return (page.items || []).map(item => ({ ...item, workspace_id: workspaceId }));
  }));
  return { items: pages.flatMap(page => page.status === "fulfilled" ? page.value : []) };
}

function notificationNavigationTarget(item) {
  const sessionId = typeof item?.session_id === "string" && item.session_id ? item.session_id : null;
  const resourceType = typeof item?.resource_type === "string" && item.resource_type ? item.resource_type : null;
  const resourceId = typeof item?.resource_id === "string" && item.resource_id ? item.resource_id : null;
  const scope = typeof item?.workspace_id === "string" && item.workspace_id ? { workspace_id: item.workspace_id } : {};
  if (item?.kind === "task_completed" || resourceType === "session") {
    return { ...scope, nav: "orchestrator", session_id: sessionId || resourceId, resource_type: resourceType, resource_id: resourceId };
  }
  if (item?.kind === "schedule_completed" || item?.kind === "schedule_failed" || resourceType === "schedule") {
    return { ...scope, nav: "scheduled", session_id: sessionId, resource_type: resourceType, resource_id: resourceId };
  }
  return { ...scope, nav: "inbox", session_id: sessionId, resource_type: resourceType, resource_id: resourceId };
}

class DesktopNotificationHost {
  constructor(options = {}) {
    this.Notification = options.Notification;
    this.request = options.request;
    this.statePath = options.statePath || "";
    this.onClick = options.onClick || (() => {});
    this.intervalMs = options.intervalMs || 15_000;
    this.now = options.now || (() => new Date().toISOString());
    this.seen = new Set();
    this.initializedAt = this.now();
    this.timer = null;
    this.polling = false;
  }

  async restore() {
    if (!this.statePath) return;
    try {
      const parsed = JSON.parse(await fs.promises.readFile(this.statePath, "utf8"));
      if (typeof parsed?.initialized_at === "string" && parsed.initialized_at) {
        this.initializedAt = parsed.initialized_at;
      }
      for (const id of Array.isArray(parsed?.seen) ? parsed.seen.slice(-500) : []) {
        if (typeof id === "string" && id) this.seen.add(id);
      }
    } catch {}
  }

  async persist() {
    if (!this.statePath) return;
    await fs.promises.mkdir(path.dirname(this.statePath), { recursive: true });
    await fs.promises.writeFile(
      this.statePath,
      JSON.stringify({ initialized_at: this.initializedAt, seen: [...this.seen].slice(-500) }, null, 2),
      { encoding: "utf8", mode: 0o600 },
    );
  }

  async poll() {
    if (this.polling || !this.Notification || typeof this.request !== "function") return [];
    if (typeof this.Notification.isSupported === "function" && !this.Notification.isSupported()) return [];
    this.polling = true;
    const shown = [];
    let stateChanged = false;
    try {
      const response = await this.request();
      for (const item of Array.isArray(response?.items) ? response.items : []) {
        const id = typeof item?.notification_id === "string" ? item.notification_id : "";
        const seenKey = item.workspace_id && item.workspace_id !== "default" ? JSON.stringify([item.workspace_id, id]) : id;
        if (!id || this.seen.has(seenKey) || item.read_at || item.dismissed_at) continue;
        const createdAt = typeof item.created_at === "string" ? item.created_at : "";
        if (item.kind === "task_completed" && createdAt && createdAt < this.initializedAt) {
          this.seen.add(seenKey);
          stateChanged = true;
          continue;
        }
        const notification = new this.Notification({
          title: String(item.title || "My Mate").slice(0, 160),
          body: String(item.body || "A scheduled task has an update.").slice(0, 1_000),
          silent: item.severity === "success",
        });
        const navigationTarget = notificationNavigationTarget(item);
        notification.on?.("click", () => this.onClick({ ...item, navigation_target: navigationTarget }, navigationTarget));
        notification.show();
        this.seen.add(seenKey);
        stateChanged = true;
        shown.push(id);
      }
      if (stateChanged) await this.persist();
      return shown;
    } finally {
      this.polling = false;
    }
  }

  async start() {
    await this.restore();
    await this.persist();
    await this.poll().catch(() => []);
    this.timer = setInterval(() => void this.poll().catch(() => []), this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

module.exports = { DesktopNotificationHost, notificationNavigationTarget, loadWorkspaceNotifications };
