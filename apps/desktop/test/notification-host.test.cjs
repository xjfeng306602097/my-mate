const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { DesktopNotificationHost, notificationNavigationTarget, loadWorkspaceNotifications } = require("../src/notification-host.cjs");

test("notification polling uses every authorized workspace and retains its navigation scope", async () => {
  const scopes = [];
  const response = await loadWorkspaceNotifications(async (pathname, options) => {
    if (pathname === "/api/auth/me") return { available_workspaces: [{ workspace_id: "team-a" }, { workspace_id: "team-b" }] };
    const workspace = options.headers["x-my-mate-workspace-id"];
    scopes.push(workspace);
    return { items: [{ notification_id: "shared-id", workspace_id: workspace, kind: "task_completed", session_id: `${workspace}-session` }] };
  });
  assert.deepEqual(scopes, ["team-a", "team-b"]);
  assert.deepEqual(response.items.map(item => notificationNavigationTarget(item).workspace_id), ["team-a", "team-b"]);
  const clicked = [];
  class NotificationStub {
    on(_name, callback) { this.click = callback; }
    show() { this.click(); }
  }
  const host = new DesktopNotificationHost({ Notification: NotificationStub, request: async () => response, onClick: item => clicked.push(item.workspace_id) });
  await host.poll(); await host.poll();
  assert.deepEqual(clicked, ["team-a", "team-b"], "IDs are deduplicated within their Workspace");
});

test("desktop notification host shows unread schedule notifications once and routes clicks", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-notifications-"));
  const shown = [];
  const clicks = [];
  class NotificationStub {
    static isSupported() { return true; }
    constructor(options) { this.options = options; this.listeners = {}; }
    on(name, callback) { this.listeners[name] = callback; }
    show() { shown.push(this.options); this.listeners.click?.(); }
  }
  const item = {
    notification_id: "notification-schedule-1",
    title: "Daily review completed",
    body: "The scheduled task completed.",
    severity: "success",
    session_id: "session-1",
  };
  const statePath = path.join(root, "seen.json");
  const host = new DesktopNotificationHost({
    Notification: NotificationStub,
    statePath,
    request: async () => ({ items: [item] }),
    onClick: (notification, target) => clicks.push({ sessionId: notification.session_id, target }),
  });
  assert.deepEqual(await host.poll(), [item.notification_id]);
  assert.deepEqual(await host.poll(), []);
  assert.equal(shown.length, 1);
  assert.deepEqual(clicks, [{
    sessionId: "session-1",
    target: { nav: "inbox", session_id: "session-1", resource_type: null, resource_id: null },
  }]);

  const restored = new DesktopNotificationHost({
    Notification: NotificationStub,
    statePath,
    request: async () => ({ items: [item] }),
  });
  await restored.restore();
  assert.deepEqual(await restored.poll(), []);
  fs.rmSync(root, { recursive: true, force: true });
});

test("notification click targets route completed Tasks, pending decisions, and schedules to actionable surfaces", () => {
  assert.deepEqual(notificationNavigationTarget({
    kind: "task_completed",
    session_id: "session-complete",
    resource_type: "session",
    resource_id: "session-complete",
  }), {
    nav: "orchestrator",
    session_id: "session-complete",
    resource_type: "session",
    resource_id: "session-complete",
  });
  assert.deepEqual(notificationNavigationTarget({
    kind: "workspace_authorization_required",
    session_id: "session-gated",
    resource_type: "agent_dag_gate",
    resource_id: "gate-1",
  }), {
    nav: "inbox",
    session_id: "session-gated",
    resource_type: "agent_dag_gate",
    resource_id: "gate-1",
  });
  assert.deepEqual(notificationNavigationTarget({
    kind: "schedule_failed",
    schedule_id: "schedule-1",
    resource_type: "schedule",
    resource_id: "schedule-1",
  }), {
    nav: "scheduled",
    session_id: null,
    resource_type: "schedule",
    resource_id: "schedule-1",
  });
});

test("first Desktop launch suppresses historical Task completions but still shows unresolved Gates", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-notification-baseline-"));
  const statePath = path.join(root, "seen.json");
  const shown = [];
  class NotificationStub {
    static isSupported() { return true; }
    constructor(options) { this.options = options; }
    on() {}
    show() { shown.push(this.options.title); }
  }
  const items = [
    {
      notification_id: "notification:task-completed:historical",
      kind: "task_completed",
      title: "Old Task completed",
      body: "This completion predates the Desktop notification baseline.",
      severity: "success",
      session_id: "historical",
      resource_type: "session",
      resource_id: "historical",
      created_at: "2026-08-01T00:00:00.000Z",
    },
    {
      notification_id: "notification:agent-dag-gate:pending",
      kind: "human_gate_required",
      title: "Decision required",
      body: "Approve the pending release.",
      severity: "warning",
      session_id: "active-task",
      resource_type: "agent_dag_gate",
      resource_id: "pending",
      created_at: "2026-08-01T00:00:00.000Z",
    },
  ];
  const host = new DesktopNotificationHost({
    Notification: NotificationStub,
    statePath,
    now: () => "2026-08-05T00:00:00.000Z",
    request: async () => ({ items }),
  });
  assert.deepEqual(await host.poll(), ["notification:agent-dag-gate:pending"]);
  assert.deepEqual(shown, ["Decision required"]);
  const persisted = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(persisted.initialized_at, "2026-08-05T00:00:00.000Z");
  assert.deepEqual(new Set(persisted.seen), new Set(items.map((item) => item.notification_id)));

  const restored = new DesktopNotificationHost({
    Notification: NotificationStub,
    statePath,
    now: () => "2026-08-06T00:00:00.000Z",
    request: async () => ({ items }),
  });
  await restored.restore();
  assert.deepEqual(await restored.poll(), []);
  fs.rmSync(root, { recursive: true, force: true });
});
