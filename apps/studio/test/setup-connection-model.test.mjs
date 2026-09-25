import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  canTestProviderConnection,
  providerConnectionSetupState,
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

test("does not keep a preferred connection whose credential is explicitly unavailable", () => {
  assert.equal(
    selectSetupConnection([
      { connection_id: "preferred-missing", status: "active", credential_configured: false, verification: { status: "verified" } },
      { connection_id: "usable", status: "active", credential_configured: true, verification: { status: "verified" } },
    ], "preferred-missing")?.connection_id,
    "usable",
  );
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

test("distinguishes a verified disabled connection from an unverified active connection", () => {
  const state = providerConnectionSetupState([
    { connection_id: "verified-disabled", status: "disabled", credential_configured: true, verification: { status: "verified" } },
    { connection_id: "active-unverified", status: "active", credential_configured: true, verification: { status: "failed" } },
  ]);
  assert.deepEqual(state.verifiedConnections, []);
  assert.equal(state.disabledVerifiedConnections[0].connection_id, "verified-disabled");
});

test("Provider Connection editor exposes the native OpenAI Responses protocol", async () => {
  const source = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
  const protocols = source.slice(
    source.indexOf("const PROVIDER_PROTOCOLS ="),
    source.indexOf("const PROVIDER_PRESETS ="),
  );
  assert.match(protocols, /"openai-responses": "OpenAI Responses"/u);
});

test("Settings exposes an explicit action for a verified but disabled connection", async () => {
  const source = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
  const settingsStart = source.indexOf("function renderProductSettingsPanel()");
  const settings = source.slice(settingsStart, source.indexOf("\nfunction ", settingsStart + 1));
  assert.match(settings, /Verified, but disabled/u);
  assert.match(settings, /Connection test passed, but this Provider is disabled for task execution\./u);
  assert.match(settings, /data-action="enable-provider-connection"/u);
  assert.doesNotMatch(settings, /disabledVerifiedConnection[^\n]*Set up model/u);
});

test("Settings uses a loading state before registry-backed model status is known", async () => {
  const source = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
  const settingsStart = source.indexOf("function renderProductSettingsPanel()");
  const settings = source.slice(settingsStart, source.indexOf("\nfunction ", settingsStart + 1));
  assert.match(source, /registryLoading: true/u);
  assert.match(source, /state\.registryLoading = true/u);
  assert.match(settings, /state\.registryLoading/u);
  assert.match(settings, /Loading model settings/u);
  assert.match(settings, /settings-home-loading/u);
});

test("conversation model targets exclude verified connections without a usable credential", async () => {
  const source = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
  const start = source.indexOf("function getConversationTargets()");
  const end = source.indexOf("\nfunction getSelectedConversationTarget", start);
  assert.match(source.slice(start, end), /credential_configured === true/u);
});

test("Setup does not reuse a saved verification after the draft is edited", async () => {
  const source = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
  const start = source.indexOf("function renderStudioSetupModal()");
  const end = source.indexOf("\nfunction ", start + 1);
  assert.match(source.slice(start, end), /state\.setup\.editorTouched \? null : connection\?\.verification/u);
});
