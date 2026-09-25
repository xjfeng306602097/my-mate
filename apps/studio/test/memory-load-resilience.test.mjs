import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const source = fs.readFileSync(new URL("../src/app.js", import.meta.url), "utf8");

test("a Memory funnel fetch failure does not discard the rest of the Memory load", () => {
  const loadMemoryStatus = source.match(/async function loadMemoryStatus\(shouldRender = true\) \{[\s\S]*?\n\}/u)?.[0] || "";
  assert.match(
    loadMemoryStatus,
    /request\(`\/api\/sessions\/\$\{encodeURIComponent\(recommendationSessionId\)\}\/memory-reviews`\)\.catch\(\(\) => null\)/u,
  );
  assert.match(loadMemoryStatus, /state\.memory\.funnel = funnel;/u);
});

test("a gateway route 404 is not treated as a Control Plane outage", () => {
  const requestFunction = source.match(/async function request\(path, options = \{\}\) \{[\s\S]*?\n\}/u)?.[0] || "";
  assert.match(requestFunction, /const gatewayUnavailable = \/control plane is unavailable\/i/u);
  assert.doesNotMatch(requestFunction, /gateway route is not exposed/u);
});
