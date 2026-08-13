import test from "node:test";
import assert from "node:assert/strict";

import { readAppSource } from "./helpers/app-render-harness.mjs";

const source = readAppSource();

test("notification Task links use the canonical Session navigation path", () => {
  const handler = source.match(
    /if \(action === "open-notification-task"\) \{([\s\S]*?)\n  \}/u,
  )?.[1] || "";

  assert.match(handler, /openSessionFromCommand\("orchestrator", sessionId\)/u);
  assert.doesNotMatch(handler, /switchDesktopNav/u);
  assert.doesNotMatch(handler, /loadSessionWorkspace/u);
});
