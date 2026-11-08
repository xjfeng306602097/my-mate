import assert from "node:assert/strict";
import test from "node:test";

import { indexAppFunctions, readAppSource } from "./helpers/app-render-harness.mjs";

const source = readAppSource();
const functions = indexAppFunctions(source);

function functionSource(name) {
  const entry = functions.get(name);
  assert.ok(entry, `Missing app.js function ${name}`);
  return entry.source;
}

test("Studio resolves MissionSpec from the canonical mission projection first", () => {
  const spec = functionSource("getWorkspaceMissionSpec");
  const projection = functionSource("getMissionProjection");
  const inventory = functionSource("getMissionInventoryLabels");
  const taskInventory = functionSource("getTaskInventoryLabels");

  assert.match(projection, /return readMissionProjection\(value\)/u);
  assert.match(spec, /return readMissionSpec\(detail\)/u);
  assert.match(inventory, /const spec = readMissionSpec\(mission\)/u);
  assert.match(inventory, /const view = readMissionView\(mission\)/u);
  assert.match(taskInventory, /const view = readMissionView\(mission\)/u);
  // Task status words come from the shared vocabulary (docs/146 U-01), not
  // from a per-surface Mission label.
  assert.match(taskInventory, /userTaskStatus\(taskUserStatusCache\.keyFor\(mission/u);
  assert.doesNotMatch(taskInventory, /projection\?\.view/u);
});

test("Task model controls distinguish registry loading from missing setup", () => {
  const workbench = functionSource("renderOrchestratorWorkbench");
  const conversation = functionSource("renderTaskConversationRail");

  assert.match(workbench, /const modelLoading = state\.registryLoading/u);
  assert.match(workbench, /Loading model connections/u);
  assert.match(conversation, /const modelLoading = state\.registryLoading/u);
  assert.match(conversation, /Loading models\.\.\./u);
});

test("Workspace snapshots retain a canonical Mission projection for stream updates", () => {
  const snapshot = functionSource("applyWorkspaceSnapshot");
  const signature = functionSource("getWorkspaceRenderSignature");

  assert.match(snapshot, /const missionProjection = readMissionProjection\(snapshot\)/u);
  assert.match(snapshot, /mission_projection:\s*\n\s*missionProjection/u);
  assert.match(signature, /const missionProjection = readMissionProjection\(detail\)/u);
  assert.match(snapshot, /workspace_sandbox_files:\s*\n\s*snapshot\.workspace_sandbox_files === undefined && preserveSessionState/u);
  assert.match(snapshot, /state\.workspaceDetail\?\.workspace_sandbox_files \|\| \[\]/u);
  assert.match(signature, /workspace_sandbox_files: detail\.workspace_sandbox_files \|\| \[\]/u);
});

test("Studio app delegates legacy Mission reads to the projection model", () => {
  const source = readAppSource();
  assert.doesNotMatch(source, /detail\?\.mission_spec(?:\.|\?)/u);
  assert.doesNotMatch(source, /detail\?\.mission_view(?:\.|\?)/u);
  assert.doesNotMatch(source, /mission\?\.mission_spec(?:\.|\?)/u);
  assert.doesNotMatch(source, /mission\?\.mission_view(?:\.|\?)/u);
  assert.match(source, /missionSpecContractOf as readMissionSpecContract/u);
  assert.match(source, /missionSnapshotOf as readMissionSnapshot/u);
});
