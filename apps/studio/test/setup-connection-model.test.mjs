import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  canTestProviderConnection,
  selectSetupConnection,
} from "../src/setup-connection-model.js";

const connections = [
  { connection_id: "disabled", status: "disabled", verification: { status: "verified" } },
  { connection_id: "active-failed", status: "active", verification: { status: "failed" } },
  { connection_id: "active-verified", status: "active", verification: { status: "verified" } },
];

test("prefers the explicitly selected active connection", () => {
  assert.equal(selectSetupConnection(connections, "active-failed")?.connection_id, "active-failed");
});

test("falls back to a verified active connection", () => {
  assert.equal(selectSetupConnection(connections)?.connection_id, "active-verified");
});

test("never loads a disabled connection into Setup", () => {
  assert.equal(selectSetupConnection(connections, "disabled")?.connection_id, "active-verified");
  assert.equal(selectSetupConnection([{ connection_id: "disabled", status: "disabled" }]), null);
});

test("allows a saved disabled connection to be tested without enabling it for runtime use", () => {
  const disabledEditor = {
    mode: "edit",
    status: "disabled",
    credentialConfigured: true,
  };
  assert.equal(canTestProviderConnection(disabledEditor), true);
  assert.equal(canTestProviderConnection({ ...disabledEditor, mode: "new" }), false);
  assert.equal(canTestProviderConnection({ ...disabledEditor, credentialConfigured: false }), false);
  assert.equal(canTestProviderConnection(disabledEditor, { testing: true }), false);
  assert.equal(canTestProviderConnection(disabledEditor, { saving: true }), false);
});

test("Provider Connection editor exposes the native OpenAI Responses protocol", async () => {
  const source = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
  const protocols = source.slice(
    source.indexOf("const PROVIDER_PROTOCOLS ="),
    source.indexOf("const PROVIDER_PRESETS ="),
  );
  assert.match(protocols, /"openai-responses": "OpenAI Responses"/u);
});
