import assert from "node:assert/strict";
import test from "node:test";
import {
  DESKTOP_CLAUDE_CONNECTION_ID,
  DESKTOP_CODEX_CONNECTION_ID,
  desktopPlatformLabel,
  getDesktopCodexConnection,
  getDesktopLocalAgentCapabilities,
  runDesktopClaudeRound,
  runDesktopCodexRound,
} from "../src/desktop-codex-conversation.js";
import { resolveTrustedRequestContext, runWithRequestContext } from "../src/request-security.js";
import { getProviderConnection, listProviderConnections, upsertProviderConnection } from "../src/provider-connection-store.js";
import { validateConversationSelection } from "../src/app-helpers/conversation-helpers.js";
import { resetTestRoot } from "./helpers.js";

test("local Codex is an explicit Desktop connection with no registry or remote fallback", async () => {
  resetTestRoot();
  const auth = resolveTrustedRequestContext({ header: () => undefined }, { allowDevelopmentIdentity: true });
  assert.ok(auth.ok);
  const env = {
    MY_MATE_DESKTOP_RUNTIME: "1", MY_MATE_DESKTOP_CODEX_BINARY: process.execPath,
    MY_MATE_AGENT_DAG_EXECUTION_BOUNDARY: "control-plane-in-process", MY_MATE_EXECUTION_PROFILE: "trusted-local", NODE_ENV: "test",
  };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    assert.equal(getDesktopCodexConnection(), null);
    assert.equal(runWithRequestContext({ ...auth.context, auth_method: "bearer" }, getDesktopCodexConnection), null);
    await runWithRequestContext(auth.context, async () => {
      assert.equal(listProviderConnections().some(item => item.connection_id === DESKTOP_CODEX_CONNECTION_ID), false);
      assert.throws(() => upsertProviderConnection({ connection_id: DESKTOP_CODEX_CONNECTION_ID, name: "reserved", agent_runtime: "codex" }), /managed by My Mate Desktop/u);
      const desktop = getProviderConnection(DESKTOP_CODEX_CONNECTION_ID);
      if (!["win32", "darwin", "linux"].includes(process.platform)) {
        assert.equal(desktop, null);
        return;
      }
      assert.equal(desktop?.base_url, null);
      assert.equal(desktop?.verification?.capabilities.tool_continuation, false);
      assert.equal(validateConversationSelection({ provider_connection_id: DESKTOP_CODEX_CONNECTION_ID }).ok, true);
      await assert.rejects(runDesktopCodexRound({ system: "", history: [], toolsEnabled: true, firstResponseTimeoutMs: 500 }), { code: "desktop_codex_tools_unavailable" });
      await assert.rejects(runDesktopCodexRound({ system: "", history: [], toolsEnabled: false, firstResponseTimeoutMs: 500,
        signal: AbortSignal.abort(new Error("cancelled before spawn")) }), /cancelled before spawn/u);
      process.env.MY_MATE_EXECUTION_PROFILE = "restricted";
      assert.equal(getDesktopCodexConnection(), null);
    });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("desktopPlatformLabel formats Windows, macOS, Linux, and fallback labels", () => {
  assert.equal(desktopPlatformLabel("win32"), "Windows Desktop");
  assert.equal(desktopPlatformLabel("darwin"), "macOS Desktop");
  assert.equal(desktopPlatformLabel("linux"), "Linux Desktop");
  assert.equal(desktopPlatformLabel("freebsd"), "Desktop");
});

test("getDesktopLocalAgentCapabilities supports Windows, macOS, and Linux trusted-local runtimes", () => {
  resetTestRoot();
  const auth = resolveTrustedRequestContext({ header: () => undefined }, { allowDevelopmentIdentity: true });
  assert.ok(auth.ok);

  const baseEnv: NodeJS.ProcessEnv = {
    MY_MATE_DESKTOP_RUNTIME: "1",
    MY_MATE_AGENT_DAG_EXECUTION_BOUNDARY: "control-plane-in-process",
    MY_MATE_EXECUTION_PROFILE: "trusted-local",
    NODE_ENV: "test",
  };

  const winCodex = getDesktopLocalAgentCapabilities("codex", {
    platform: "win32",
    env: { ...baseEnv, MY_MATE_DESKTOP_CODEX_BINARY: "C:\\Program Files\\Codex\\codex.exe" },
    authContext: auth.context,
  });
  assert.equal(winCodex.available, true);
  assert.equal(winCodex.platform_supported, true);
  assert.equal(winCodex.platform_label, "Windows Desktop");
  assert.equal(winCodex.isolation_mode, "job_object");
  assert.equal(winCodex.connection_id, DESKTOP_CODEX_CONNECTION_ID);
  assert.equal(winCodex.read_only, true);
  assert.equal(winCodex.tool_capable, false);
  assert.deepEqual(winCodex.capabilities, { generation: true, tool_definitions: false, tool_continuation: false });
  assert.equal(winCodex.recommended_preset_id, "openai");
  assert.match(winCodex.recommended_setup_path, /Windows Desktop/u);

  const winShim = getDesktopLocalAgentCapabilities("codex", {
    platform: "win32",
    env: { ...baseEnv, MY_MATE_DESKTOP_CODEX_BINARY: "C:\\Tools\\codex.cmd" },
    authContext: auth.context,
  });
  assert.equal(winShim.available, false);
  assert.equal(winShim.unavailable_reason, "binary_path_invalid");

  const macCodex = getDesktopLocalAgentCapabilities("codex", {
    platform: "darwin",
    env: { ...baseEnv, MY_MATE_DESKTOP_CODEX_BINARY: "/opt/homebrew/bin/codex" },
    authContext: auth.context,
  });
  assert.equal(macCodex.available, true);
  assert.equal(macCodex.platform_supported, true);
  assert.equal(macCodex.platform_label, "macOS Desktop");
  assert.equal(macCodex.isolation_mode, "native");
  assert.equal(macCodex.read_only, true);
  assert.equal(macCodex.tool_capable, false);
  assert.match(macCodex.recommended_setup_path, /macOS Desktop/u);

  const linuxClaude = getDesktopLocalAgentCapabilities("claude", {
    platform: "linux",
    env: { ...baseEnv, MY_MATE_DESKTOP_CLAUDE_BINARY: "/usr/local/bin/claude" },
    authContext: auth.context,
  });
  assert.equal(linuxClaude.available, true);
  assert.equal(linuxClaude.platform_supported, true);
  assert.equal(linuxClaude.platform_label, "Linux Desktop");
  assert.equal(linuxClaude.isolation_mode, "native");
  assert.equal(linuxClaude.connection_id, DESKTOP_CLAUDE_CONNECTION_ID);
  assert.equal(linuxClaude.recommended_preset_id, "anthropic");
  assert.equal(linuxClaude.read_only, true);
  assert.equal(linuxClaude.tool_capable, false);
  assert.match(linuxClaude.recommended_setup_path, /Linux Desktop/u);
});

test("getDesktopLocalAgentCapabilities fails closed across platforms for production, disabled isolation, or untrusted callers", () => {
  resetTestRoot();
  const auth = resolveTrustedRequestContext({ header: () => undefined }, { allowDevelopmentIdentity: true });
  assert.ok(auth.ok);

  const baseEnv: NodeJS.ProcessEnv = {
    MY_MATE_DESKTOP_RUNTIME: "1",
    MY_MATE_DESKTOP_CODEX_BINARY: "/usr/local/bin/codex",
    MY_MATE_DESKTOP_CLAUDE_BINARY: "/usr/local/bin/claude",
    MY_MATE_AGENT_DAG_EXECUTION_BOUNDARY: "control-plane-in-process",
    MY_MATE_EXECUTION_PROFILE: "trusted-local",
    NODE_ENV: "test",
  };

  for (const platform of ["darwin", "linux"] as const) {
    const prod = getDesktopLocalAgentCapabilities("codex", {
      platform,
      env: { ...baseEnv, NODE_ENV: "production" },
      authContext: auth.context,
    });
    assert.equal(prod.available, false);
    assert.equal(prod.unavailable_reason, "production_mode_blocked");

    const restricted = getDesktopLocalAgentCapabilities("codex", {
      platform,
      env: { ...baseEnv, MY_MATE_EXECUTION_PROFILE: "restricted" },
      authContext: auth.context,
    });
    assert.equal(restricted.available, false);
    assert.equal(restricted.unavailable_reason, "untrusted_execution_profile");

    const disabledIsolation = getDesktopLocalAgentCapabilities("claude", {
      platform,
      env: { ...baseEnv, MY_MATE_ISOLATION_MODE: "disabled" },
      authContext: auth.context,
    });
    assert.equal(disabledIsolation.available, false);
    assert.equal(disabledIsolation.unavailable_reason, "isolation_mode_blocked");

    const disabledProfile = getDesktopLocalAgentCapabilities("claude", {
      platform,
      env: { ...baseEnv, MY_MATE_EXECUTION_PROFILE: "disabled" },
      authContext: auth.context,
    });
    assert.equal(disabledProfile.available, false);
    assert.equal(disabledProfile.unavailable_reason, "isolation_mode_blocked");

    const relativeBinary = getDesktopLocalAgentCapabilities("codex", {
      platform,
      env: { ...baseEnv, MY_MATE_DESKTOP_CODEX_BINARY: "codex" },
      authContext: auth.context,
    });
    assert.equal(relativeBinary.available, false);
    assert.equal(relativeBinary.unavailable_reason, "binary_path_invalid");

    const missingBinary = getDesktopLocalAgentCapabilities("claude", {
      platform,
      env: { ...baseEnv, MY_MATE_DESKTOP_CLAUDE_BINARY: "" },
      authContext: auth.context,
    });
    assert.equal(missingBinary.available, false);
    assert.equal(missingBinary.unavailable_reason, "binary_not_configured");
    assert.match(missingBinary.recommended_setup_path, /claude auth login/u);

    const bearerCaller = getDesktopLocalAgentCapabilities("codex", {
      platform,
      env: baseEnv,
      authContext: { ...auth.context, auth_method: "bearer" },
    });
    assert.equal(bearerCaller.available, false);
    assert.equal(bearerCaller.unavailable_reason, "unauthorized_request_context");

    const noDesktop = getDesktopLocalAgentCapabilities("codex", {
      platform,
      env: { ...baseEnv, MY_MATE_DESKTOP_RUNTIME: "0" },
      authContext: auth.context,
    });
    assert.equal(noDesktop.available, false);
    assert.equal(noDesktop.unavailable_reason, "desktop_runtime_disabled");
  }

  const unsupported = getDesktopLocalAgentCapabilities("codex", {
    platform: "freebsd",
    env: baseEnv,
    authContext: auth.context,
  });
  assert.equal(unsupported.available, false);
  assert.equal(unsupported.platform_supported, false);
  assert.equal(unsupported.unavailable_reason, "unsupported_platform");
});

test("unavailable Desktop rounds report platform-aware error messages", async () => {
  await assert.rejects(
    runDesktopCodexRound({ system: "", history: [], toolsEnabled: false, firstResponseTimeoutMs: 500 }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code?: string }).code, "desktop_codex_unavailable");
      assert.ok(error.message.includes(desktopPlatformLabel()));
      return true;
    },
  );
  await assert.rejects(
    runDesktopClaudeRound({ system: "", history: [], toolsEnabled: false, firstResponseTimeoutMs: 500 }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code?: string }).code, "desktop_claude_unavailable");
      assert.ok(error.message.includes(desktopPlatformLabel()));
      return true;
    },
  );
});
