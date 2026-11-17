import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { mouseClick, typeInto } from "../scripts/desktop-conversation-resilience-e2e.mjs";
import { assertDesktopLaunchRecord, resolveDesktopE2eEndpoints } from "../scripts/desktop-e2e-endpoints.mjs";

test("Desktop E2E endpoints require one local consecutive port contract", () => {
  assert.deepEqual(resolveDesktopE2eEndpoints({ MY_MATE_DESKTOP_PORT_BASE: "17000" }), {
    controlPlanePort: 17000,
    gatewayPort: 17001,
    studioPort: 17002,
    controlPlaneBase: "http://127.0.0.1:17000",
    gatewayBase: "http://127.0.0.1:17001",
    studioBase: "http://127.0.0.1:17002",
  });
  assert.throws(
    () => resolveDesktopE2eEndpoints({ MY_MATE_DESKTOP_PORT_BASE: "17000", MY_MATE_DESKTOP_URL: "http://127.0.0.1:6374" }),
    /MY_MATE_DESKTOP_URL must equal http:\/\/127\.0\.0\.1:17002/u,
  );
  assert.throws(
    () => resolveDesktopE2eEndpoints({ MY_MATE_DESKTOP_E2E_GATEWAY_URL: "https://provider.example" }),
    /MY_MATE_DESKTOP_E2E_GATEWAY_URL must equal/u,
  );
});

test("Desktop E2E rejects stale launch metadata before HTTP/CDP connection", () => {
  assert.deepEqual(
    assertDesktopLaunchRecord(
      { port_base: 19882, cdp_port: 19885 },
      { MY_MATE_DESKTOP_PORT_BASE: "19882", MY_MATE_DESKTOP_CDP_PORT: "19885" },
    ),
    { portBase: 19882, cdpPort: 19885 },
  );
  assert.throws(
    () => assertDesktopLaunchRecord(
      { port_base: 19872, cdp_port: 19875 },
      { MY_MATE_DESKTOP_PORT_BASE: "19882", MY_MATE_DESKTOP_CDP_PORT: "19885" },
    ),
    /do not match the Electron entry environment/u,
  );
});

test("Desktop E2E driver validates an explicit launch record before connecting", async () => {
  const source = await readFile(new URL("../scripts/desktop-conversation-resilience-e2e.mjs", import.meta.url), "utf8");
  assert.match(source, /MY_MATE_DESKTOP_LAUNCH_RECORD/u);
  assert.match(source, /assertDesktopLaunchRecord\(launchRecord, process\.env\)/u);
});

test("an unacknowledged renderer click never submits a second mutation", async () => {
  const commands = [];
  const client = {
    async send(method, params = {}) {
      commands.push({ method, params });
      if (method === "Runtime.evaluate") {
        return { result: { value: { x: 120, y: 80, visible: true, text: "Send" } } };
      }
      if (method === "Input.dispatchMouseEvent" && params.type !== "mouseMoved") {
        // The renderer delivered the input but its acknowledgement was lost.
        throw new Error("CDP acknowledgement timed out");
      }
      return {};
    },
  };
  await mouseClick(client, "[data-action=send]");
  assert.equal(commands[0].method, "Page.bringToFront", "focus/layout must settle before measuring the target");
  assert.deepEqual(commands.filter((command) => command.method === "Input.dispatchMouseEvent").map((command) => command.params.type), ["mouseMoved", "mousePressed", "mouseReleased"]);
  assert.equal(commands.filter((command) => command.method === "Runtime.evaluate").length, 1, "no second DOM click after unknown delivery");
  assert.ok(commands.every((command) => !command.params.expression?.includes(".click()")));
});

test("resilience fixture establishes the FK workspace before Provider creation", async () => {
  const source = await readFile(new URL("../scripts/desktop-conversation-resilience-e2e.mjs", import.meta.url), "utf8");
  assert.match(source, /async function ensureAcceptanceWorkspace\(\)/u);
  assert.match(source, /await ensureAcceptanceWorkspace\(\);[\s\S]*?await createVerifiedConnection/u);
  assert.match(source, /method: "POST"[\s\S]*?\/api\/workspaces/u);
});

test("text entry uses Chromium input after focus confirmation without synthetic DOM events", async () => {
  const commands = [];
  const client = {
    async send(method, params = {}) {
      commands.push({ method, params });
      if (method === "Runtime.evaluate") return { result: { value: params.expression.includes("const candidates") ? { x: 10, y: 10, visible: true } : true } };
      return {};
    },
  };
  await typeInto(client, "textarea", "A recovery task");
  assert.deepEqual(commands.filter((item) => item.method === "Input.insertText").map((item) => item.params.text), ["A recovery task"]);
  assert.ok(commands.every((item) => !/dispatchEvent|\.value\s*=(?!=)|\.click\(/u.test(item.params.expression || "")));
  const focus = commands.findIndex((item) => item.params.expression?.includes("document.activeElement"));
  assert.ok(focus < commands.findIndex((item) => item.method === "Input.insertText"));
});

test("terminal evidence waits for the settled project, model, and completed Task surface", async () => {
  const source = await readFile(new URL("../scripts/desktop-conversation-resilience-e2e.mjs", import.meta.url), "utf8");
  assert.match(source, /--existing-session/u);
  assert.match(source, /async function waitForSettledTerminalSurface/u);
  assert.match(source, /workspace-tree-project\.unassigned/u);
  assert.match(source, /task-chat-model-picker summary strong/u);
  assert.match(source, /task-title-status\.is-running/u);
  assert.match(source, /interrupt-conversation/u);
  assert.match(source, /name: "settled_terminal_ui"/u);
});
