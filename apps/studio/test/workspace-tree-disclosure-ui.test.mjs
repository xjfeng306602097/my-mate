import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const appSource = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
const styleSource = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

test("Workspace folders have an accessible, persistent disclosure control", () => {
  assert.match(appSource, /function savedWorkspaceProjectGroups/u);
  assert.match(appSource, /STUDIO_WORKSPACE_TREE_STORAGE/u);
  assert.match(appSource, /data-action="toggle-workspace-project-group"/u);
  assert.match(appSource, /function workspaceProjectGroupExpanded/u);
  assert.match(appSource, /String\(query\)\.trim\(\)\) return true/u);
  assert.match(appSource, /toggleWorkspaceProjectGroup\(button\.dataset\.projectId/u);
  assert.match(styleSource, /\.workspace-project-toggle/u);
  assert.match(styleSource, /\.workspace-project-toggle\[aria-expanded="true"\]/u);
});
