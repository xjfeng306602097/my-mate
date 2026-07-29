import assert from "node:assert/strict";
import test from "node:test";

import { assertDesktopRuntimeConfiguration } from "../src/desktop-runtime-guard.js";

test("Desktop Control Plane rejects the legacy Run creation fixture", () => {
  assert.throws(
    () => assertDesktopRuntimeConfiguration({ MY_MATE_DESKTOP_RUNTIME: "1", MY_MATE_ENABLE_LEGACY_RUN_CREATION: "1" }),
    /test-only/,
  );
  assert.doesNotThrow(() => assertDesktopRuntimeConfiguration({ MY_MATE_ENABLE_LEGACY_RUN_CREATION: "1" }));
  assert.doesNotThrow(() => assertDesktopRuntimeConfiguration({ MY_MATE_DESKTOP_RUNTIME: "1" }));
});
