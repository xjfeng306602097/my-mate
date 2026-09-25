import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { indexAppFunctions, readAppSource } from "./helpers/app-render-harness.mjs";

const functions = indexAppFunctions(readAppSource());
const names = ["activeStudioModal", "captureTaskWorkflowInspectionFocus", "restoreTaskWorkflowInspectionFocus", "keepFocusInsideStudioModal"];

function harness() {
  let drawer;
  let topModal;
  const document = {
    activeElement: null,
    querySelector: () => drawer,
    querySelectorAll: () => topModal === drawer ? [drawer] : [drawer, topModal],
  };
  const api = vm.runInNewContext(`${names.map((name) => functions.get(name).source).join("\n")}\n({${names.join(",")}})`, { document });
  function replaceDrawer() {
    const controls = [
      { action: "close-task-workflow-detail" },
      { action: "open-agent-delegation-conversation", nodeId: "work", dagId: "child" },
      { action: "close-task-workflow-detail" },
    ].map((dataset) => ({ dataset, getClientRects: () => [{}], focus() { document.activeElement = this; } }));
    drawer = { dataset: { dagId: "root" }, contains: (item) => controls.includes(item), querySelectorAll: () => controls, querySelector: () => controls[0] };
    topModal = drawer;
    return controls;
  }
  return { api, document, replaceDrawer, overlay: () => { topModal = {}; } };
}

test("workflow keyboard position survives loading and a full DOM replacement", () => {
  const h = harness();
  const original = h.replaceDrawer();
  original[1].focus();
  const focus = h.api.captureTaskWorkflowInspectionFocus();
  const replacement = h.replaceDrawer();
  h.document.activeElement = null;
  h.api.restoreTaskWorkflowInspectionFocus(focus);
  assert.equal(h.document.activeElement, replacement[1]);
  assert.notEqual(h.document.activeElement, original[1]);
  const selected = h.document.activeElement;
  h.overlay();
  h.api.restoreTaskWorkflowInspectionFocus(focus);
  assert.equal(h.document.activeElement, selected, "workflow refresh must not steal focus from an Agent overlay");
});

test("Tab recovers focus from outside the drawer and wraps in both directions", () => {
  const h = harness();
  const controls = h.replaceDrawer();
  let prevented = 0;
  const tab = { key: "Tab", shiftKey: false, preventDefault: () => prevented++ };
  h.api.keepFocusInsideStudioModal(tab);
  assert.equal(h.document.activeElement, controls[0]);
  h.api.keepFocusInsideStudioModal({ ...tab, shiftKey: true });
  assert.equal(h.document.activeElement, controls[2]);
  h.api.keepFocusInsideStudioModal(tab);
  assert.equal(h.document.activeElement, controls[0]);
  assert.equal(prevented, 3);
});
