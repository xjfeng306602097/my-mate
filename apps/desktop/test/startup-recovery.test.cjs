const assert = require("node:assert/strict");
const test = require("node:test");
const { startupFailurePresentation, showStartupRecovery } = require("../src/startup-recovery.cjs");

test("startup failures explain the blocked upgrade without exposing a stack by default", () => {
  const error = new Error("RELATIONAL_STARTUP_GATE_BLOCKED at private/runtime/path");
  const presentation = startupFailurePresentation(error);
  assert.match(presentation.message, /data upgrade/u);
  assert.doesNotMatch(JSON.stringify(presentation), /private\/runtime\/path|RELATIONAL_STARTUP_GATE_BLOCKED/u);
  assert.equal(presentation.buttons[presentation.cancelId], "Quit");
});

test("opening logs and inspecting technical details preserve the retry action", async () => {
  const error = new Error("A local service failed");
  const choices = [1, 2, 0, 0];
  const dialogs = [];
  let openedLogs = 0;
  const result = await showStartupRecovery({
    error,
    showMessageBox: async (options) => { dialogs.push(options); return { response: choices.shift() }; },
    openLogs: async () => { openedLogs += 1; return ""; },
  });
  assert.equal(openedLogs, 1);
  assert.equal(result, "retry");
  assert.equal(dialogs[2].title, "Startup technical details");
  assert.equal(dialogs[2].detail, error.stack);
  assert.deepEqual(dialogs[3].buttons, startupFailurePresentation(error).buttons);
});

test("a failed log opener is reported and cancellation quits without retrying", async () => {
  const choices = [1, 0, 3];
  const dialogs = [];
  assert.equal(await showStartupRecovery({
    error: new Error("failed"),
    showMessageBox: async (options) => { dialogs.push(options); return { response: choices.shift() }; },
    openLogs: async () => "Folder unavailable",
  }), "quit");
  assert.equal(dialogs[1].detail, "Folder unavailable");
});
