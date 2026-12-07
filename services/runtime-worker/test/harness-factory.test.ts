import assert from "node:assert/strict";
import test from "node:test";
import {
  getHarnessCapabilities,
  getMissingWorkerCapabilities,
  getSupportedHarnesses,
  getWorkerCapabilities,
} from "../src/harness/factory.js";

function envWithoutProviderCredentials(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    "ANTHROPIC_API_KEY",
    "GLM_API_KEY",
    "ZAI_API_KEY",
    "ZHIPU_API_KEY",
    "MY_MATE_GLM_ANTHROPIC_BASE_URL",
    "MY_MATE_GLM_COMMAND",
    "MY_MATE_CLAUDE_SDK_COMMAND",
    "MY_MATE_KIMI_COMMAND",
  ]) delete env[key];
  return env;
}

test("GLM is not advertised until both credentials and Anthropic base URL are configured", () => {
  const missing = envWithoutProviderCredentials();
  assert.equal(getSupportedHarnesses(missing).includes("glm"), false);

  const withCredentialOnly = { ...missing, GLM_API_KEY: "fixture-key" };
  assert.equal(getSupportedHarnesses(withCredentialOnly).includes("glm"), false);

  const configured = {
    ...withCredentialOnly,
    MY_MATE_GLM_ANTHROPIC_BASE_URL: "https://glm.example.test/anthropic",
  };
  assert.equal(getSupportedHarnesses(configured).includes("glm"), true);
});

test("harness capability projection only exposes runtimes that pass the same probe", () => {
  const supported = getSupportedHarnesses();
  const capabilities = getHarnessCapabilities();
  assert.deepEqual(Object.keys(capabilities).sort(), [...supported].sort());
  assert.deepEqual(capabilities.local, {
    controls: ["resume", "cancel"],
    native_human_gate: true,
    tool_budget_admission: "pre_tool",
  });
  for (const runtime of supported.filter((item) => item !== "local")) {
    assert.deepEqual(capabilities[runtime]?.controls, ["cancel"]);
    assert.equal(capabilities[runtime]?.native_human_gate, false);
    if (runtime !== "claude-sdk" && runtime !== "glm") {
      assert.equal(capabilities[runtime]?.tool_budget_admission, "unsupported");
    }
  }
});

test("worker capabilities do not flatten harness-scoped controls", () => {
  const env = {
    ...envWithoutProviderCredentials(),
    MY_MATE_WORKER_CAPABILITIES: "browser control.resume control.pause human-gate.native",
  };
  assert.deepEqual(getWorkerCapabilities(env), [
    "workspace",
    "artifacts",
    "handoff",
    "evidence",
    "control.cancel",
    "conversation.tools",
    "browser",
  ]);
  assert.deepEqual(getMissingWorkerCapabilities([], "local", env), []);
  assert.deepEqual(getMissingWorkerCapabilities(["control.resume", "human-gate.native"], "local", env), []);
  assert.deepEqual(getMissingWorkerCapabilities(["control.resume", "human-gate.native"], "codex", env), [
    "control.resume",
    "human-gate.native",
  ]);
  assert.deepEqual(getMissingWorkerCapabilities(["browser"], "local", env), []);
});

test("command-mode Claude and GLM advertise no bounded tool admission", () => {
  const env = {
    ...envWithoutProviderCredentials(),
    ANTHROPIC_API_KEY: "fixture-claude-key",
    GLM_API_KEY: "fixture-glm-key",
    MY_MATE_GLM_ANTHROPIC_BASE_URL: "https://glm.example.test/anthropic",
    MY_MATE_CLAUDE_HARNESS: "command",
    MY_MATE_GLM_HARNESS: "command",
  };
  const capabilities = getHarnessCapabilities(env);
  assert.equal(capabilities["claude-sdk"]?.tool_budget_admission, "unsupported");
  assert.equal(capabilities.glm?.tool_budget_admission, "unsupported");
});

test("custom CLI and first-party policy configurations do not advertise bounded tool admission", () => {
  const env = {
    ...envWithoutProviderCredentials(),
    ANTHROPIC_API_KEY: "fixture-claude-key",
    ANTHROPIC_BASE_URL: "https://api.anthropic.com/",
    GLM_API_KEY: "fixture-glm-key",
    MY_MATE_GLM_ANTHROPIC_BASE_URL: "https://glm.example.test/anthropic",
    MY_MATE_CLAUDE_HARNESS: "agent-sdk",
    MY_MATE_GLM_HARNESS: "agent-sdk",
    MY_MATE_CLAUDE_CODE_EXECUTABLE: "",
  };
  assert.equal(getHarnessCapabilities(env)["claude-sdk"]?.tool_budget_admission, "unsupported");
  const customExecutable = { ...env, ANTHROPIC_BASE_URL: "https://fixture.invalid", MY_MATE_CLAUDE_CODE_EXECUTABLE: "C:/configured/claude.exe" };
  const capabilities = getHarnessCapabilities(customExecutable);
  assert.equal(capabilities["claude-sdk"]?.tool_budget_admission, "unsupported");
  assert.equal(capabilities.glm?.tool_budget_admission, "unsupported");
});
