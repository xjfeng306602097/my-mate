import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  canTestProviderConnection,
  hasVerifiedProviderModel,
  providerModelVerification,
  verifiedConversationTargets,
  providerConnectionSetupState,
  selectSetupConnection,
  setNativeWebSearchMetadata,
  nativeWebSearchEditorPatch, nativeWebSearchSettingsError, renderNativeWebSearchSetting,
} from "../src/setup-connection-model.js";

const connections = [
  { connection_id: "disabled", status: "disabled", verification: { status: "verified" } },
  { connection_id: "active-failed", status: "active", verification: { status: "failed" } },
  { connection_id: "active-verified", status: "active", verification: { status: "verified" } },
];

test("native search setting preserves connection metadata and rejects unsupported protocols", () => {
  const metadata = { provider_tuning: "keep", native_web_search: false };
  assert.deepEqual(setNativeWebSearchMetadata(metadata, true, "openai-responses"), { provider_tuning: "keep", native_web_search: true });
  assert.equal(metadata.native_web_search, false);
  assert.throws(() => setNativeWebSearchMetadata(metadata, true, "openai-compatible"), /Responses/u);
  assert.equal(setNativeWebSearchMetadata(metadata, false, "openai-compatible").native_web_search, false);
  const patch = nativeWebSearchEditorPatch({ metadataText: JSON.stringify(metadata), protocol: "openai-responses" }, true);
  assert.deepEqual(JSON.parse(patch.metadataText), { provider_tuning: "keep", native_web_search: true });
  assert.match(nativeWebSearchSettingsError({ native_web_search: "true" }, "openai-responses"), /enabled or disabled/u);
});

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

test("connection verification covers declared models unless a model-specific result overrides it", () => {
  const connection = {
    models: ["deepseek-pro", "deepseek-flash"],
    verification: { status: "verified", model: null },
    model_verifications: [{ status: "failed", model: "deepseek-flash" }],
  };
  assert.equal(providerModelVerification(connection, "deepseek-pro")?.status, "verified");
  assert.equal(providerModelVerification(connection, "deepseek-flash")?.status, "failed");
  assert.equal(hasVerifiedProviderModel(connection), true);
});

test("Provider Connection editor exposes the native OpenAI Responses protocol", async () => {
  const source = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
  const protocols = source.slice(
    source.indexOf("const PROVIDER_PROTOCOLS ="),
    source.indexOf("const PROVIDER_PRESETS ="),
  );
  assert.match(protocols, /"openai-responses": "OpenAI Responses"/u);
});

test("DeepSeek official endpoints explain and reject unavailable native search even with Responses", () => {
  const editor = { protocol: "openai-responses", baseUrl: "https://api.deepseek.com/v1", metadataText: "{}" };
  assert.match(renderNativeWebSearchSetting(editor), /disabled/u);
  assert.match(renderNativeWebSearchSetting(editor), /does not support native web search, including Responses/u);
  assert.throws(() => nativeWebSearchEditorPatch(editor, true), /DeepSeek's official API/u);
  assert.match(nativeWebSearchSettingsError({ native_web_search: true }, editor.protocol, editor.baseUrl), /DeepSeek's official API/u);
  const stale = { ...editor, metadataText: '{"native_web_search":true}' };
  assert.doesNotMatch(renderNativeWebSearchSetting(stale).split("</label>")[0], /disabled/u);
  assert.equal(JSON.parse(nativeWebSearchEditorPatch(stale, false).metadataText).native_web_search, false);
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

test("conversation model targets exclude verified connections without a usable credential", () => {
  const connection = { connection_id: "provider", models: ["verified", "untested"], status: "active", verification: { status: "verified", model: "verified" } };
  assert.deepEqual(verifiedConversationTargets([connection, { ...connection, credential_configured: false }]), []);
  assert.deepEqual(verifiedConversationTargets([{ ...connection, credential_configured: true }]).map((target) => target.model), ["verified"]);
});

test("Setup does not reuse a saved verification after the draft is edited", async () => {
  const source = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
  const start = source.indexOf("function renderStudioSetupModal()");
  const end = source.indexOf("\nfunction ", start + 1);
  assert.match(source.slice(start, end), /state\.setup\.editorTouched \? null : connection\?\.verification/u);
});
