import test from "node:test";
import assert from "node:assert/strict";

import { readAppSource, createAppRenderHarness, createStudioState } from "./helpers/app-render-harness.mjs";

const source = readAppSource();

test("notification deep links select their Workspace before loading their task", () => {
  const state = createStudioState({ security: { workspaceId: "old" } });
  const harness = createAppRenderHarness({
    functions: ["hydrateStudioLocationState"], state,
    globals: { window: { location: { search: "?nav=orchestrator&workspace=team-b&session=task-b" } }, URLSearchParams, DESKTOP_NAV_ITEMS: new Set(["orchestrator"]) },
  });
  harness.fns.hydrateStudioLocationState();
  assert.equal(state.security.workspaceId, "team-b");
  assert.equal(state.selectedSessionId, "task-b");
});

test("notification Task links use the canonical Session navigation path", () => {
  const handler = source.match(
    /if \(action === "open-notification-task"\) \{([\s\S]*?)\n  \}/u,
  )?.[1] || "";

  assert.match(handler, /openSessionFromCommand\("orchestrator", sessionId\)/u);
  assert.doesNotMatch(handler, /switchDesktopNav/u);
  assert.doesNotMatch(handler, /loadSessionWorkspace/u);
});
