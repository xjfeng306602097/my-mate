import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  AGENT_DESKTOP_COMMANDS,
  AgentDesktopBridge,
  AgentDesktopError,
  HEADED_REQUIRED_COMMANDS,
  findAgentDesktopBinary,
  isValidAgentDesktopRef,
  type AgentDesktopExecOptions,
  type AgentDesktopExecResult,
} from "../src/computer-use-agent-desktop.js";

interface RecordedExecCall {
  binary: string;
  argv: string[];
  options: AgentDesktopExecOptions;
}

function createFakeExec(
  response: AgentDesktopExecResult | ((call: RecordedExecCall) => AgentDesktopExecResult) = {
    stdout: JSON.stringify({ ok: true, items: [] }),
    stderr: "",
    exitCode: 0,
  },
) {
  const calls: RecordedExecCall[] = [];
  const execImpl = async (
    binary: string,
    argv: string[],
    options: AgentDesktopExecOptions,
  ): Promise<AgentDesktopExecResult> => {
    const call: RecordedExecCall = { binary, argv, options };
    calls.push(call);
    return typeof response === "function" ? response(call) : response;
  };
  return { calls, execImpl };
}

test("AGENT_DESKTOP_COMMANDS and HEADED_REQUIRED_COMMANDS expose expected allowlists", () => {
  for (const cmd of [
    "snapshot",
    "status",
    "permissions",
    "list-apps",
    "list-windows",
    "screenshot",
    "wait",
    "skills",
    "click",
    "set-value",
    "toggle",
    "select",
    "clear",
    "scroll",
    "type",
    "press",
    "right-click",
    "double-click",
    "drag",
    "focus-window",
    "launch-app",
    "session",
    "trace",
    "batch",
  ] as const) {
    assert.equal(AGENT_DESKTOP_COMMANDS.has(cmd), true);
  }
  assert.deepEqual(
    [...HEADED_REQUIRED_COMMANDS].sort(),
    ["double-click", "drag", "focus-window", "right-click", "type"],
  );
});

test("isValidAgentDesktopRef accepts scoped refs and rejects bare or traversal refs", () => {
  assert.equal(isValidAgentDesktopRef("@s8f3k2p9:e1"), true);
  assert.equal(isValidAgentDesktopRef("@snap_01-AB:e42"), true);
  assert.equal(isValidAgentDesktopRef("@abcd:e0"), true);
  assert.equal(isValidAgentDesktopRef(`@${"a".repeat(32)}:e999`), true);

  // Reject bare refs, short/long scopes, path traversal, shell injection, whitespace
  assert.equal(isValidAgentDesktopRef("@e1"), false);
  assert.equal(isValidAgentDesktopRef("@abc:e1"), false);
  assert.equal(isValidAgentDesktopRef(`@${"a".repeat(33)}:e1`), false);
  assert.equal(isValidAgentDesktopRef("@../escape:e1"), false);
  assert.equal(isValidAgentDesktopRef("@s8f3/k2p9:e1"), false);
  assert.equal(isValidAgentDesktopRef("@s8f3k2p9:e1;rm"), false);
  assert.equal(isValidAgentDesktopRef("@s8f3k2p9:e"), false);
  assert.equal(isValidAgentDesktopRef("s8f3k2p9:e1"), false);
  assert.equal(isValidAgentDesktopRef(" @s8f3k2p9:e1"), false);
  assert.equal(isValidAgentDesktopRef("@s8f3k2p9:e1\n"), false);
  assert.equal(isValidAgentDesktopRef(""), false);
});

test("findAgentDesktopBinary searches override, bundled, standard dirs, and PATH across platforms", () => {
  const overridePath = "/custom/override/agent-desktop";
  assert.equal(
    findAgentDesktopBinary({
      platform: "linux",
      env: { MY_MATE_AGENT_DESKTOP_BIN: overridePath, PATH: "/usr/bin" },
      existsCheck: (candidate) => candidate === overridePath,
    }),
    overridePath,
  );

  assert.equal(
    findAgentDesktopBinary({
      platform: "darwin",
      env: { HOME: "/Users/demo", PATH: "/usr/bin" },
      extraDirs: ["/Applications/MyMate.app/Contents/Resources/bin"],
      existsCheck: (candidate) => candidate === "/Applications/MyMate.app/Contents/Resources/bin/agent-desktop",
    }),
    "/Applications/MyMate.app/Contents/Resources/bin/agent-desktop",
  );

  assert.equal(
    findAgentDesktopBinary({
      platform: "darwin",
      env: { HOME: "/Users/demo", PATH: "/usr/bin" },
      existsCheck: (candidate) => candidate === "/opt/homebrew/bin/agent-desktop",
    }),
    "/opt/homebrew/bin/agent-desktop",
  );

  assert.equal(
    findAgentDesktopBinary({
      platform: "linux",
      env: { HOME: "/home/demo", PATH: "/usr/bin" },
      existsCheck: (candidate) => candidate === "/home/demo/.local/bin/agent-desktop",
    }),
    "/home/demo/.local/bin/agent-desktop",
  );

  assert.equal(
    findAgentDesktopBinary({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local", PATH: "C:\\Windows\\System32" },
      existsCheck: (candidate) =>
        candidate === "C:\\Users\\demo\\AppData\\Local\\Programs\\agent-desktop\\agent-desktop.exe",
    }),
    "C:\\Users\\demo\\AppData\\Local\\Programs\\agent-desktop\\agent-desktop.exe",
  );

  assert.equal(
    findAgentDesktopBinary({
      platform: "win32",
      env: { Path: "C:\\Windows\\System32;C:\\Tools\\bin" },
      existsCheck: (candidate) => candidate === "C:\\Tools\\bin\\agent-desktop.exe",
    }),
    "C:\\Tools\\bin\\agent-desktop.exe",
  );

  assert.equal(
    findAgentDesktopBinary({
      platform: "linux",
      env: { HOME: "/home/demo", PATH: "/usr/bin" },
      existsCheck: () => false,
    }),
    null,
  );
});

test("probeReadiness reports requires_python: false and distinguishes missing vs ready binary", () => {
  const missingBridge = new AgentDesktopBridge({
    platform: "linux",
    findBinaryImpl: () => null,
  });
  const missingStatus = missingBridge.probeReadiness();
  assert.equal(missingStatus.ready, false);
  assert.equal(missingStatus.engine, "agent-desktop");
  assert.equal(missingStatus.platform, "linux");
  assert.equal(missingStatus.binary_path, null);
  assert.equal(missingStatus.requires_python, false);
  assert.equal(missingStatus.global_consent, false);
  assert.equal(missingStatus.active_lock_session_id, null);
  assert.match(missingStatus.detail, /not found/iu);

  const readyBridge = new AgentDesktopBridge({
    platform: "win32",
    findBinaryImpl: () => "C:\\Program Files\\agent-desktop\\agent-desktop.exe",
  });
  const readyBeforeConsent = readyBridge.probeReadiness();
  assert.equal(readyBeforeConsent.ready, true);
  assert.equal(readyBeforeConsent.requires_python, false);
  assert.equal(readyBeforeConsent.binary_path, "C:\\Program Files\\agent-desktop\\agent-desktop.exe");
  assert.equal(readyBeforeConsent.global_consent, false);

  readyBridge.setGlobalConsent(true);
  readyBridge.acquireLock("conv-101");
  const readyLocked = readyBridge.probeReadiness();
  assert.equal(readyLocked.ready, true);
  assert.equal(readyLocked.global_consent, true);
  assert.equal(readyLocked.active_lock_session_id, "conv-101");
  assert.match(readyLocked.detail, /conv-101/u);
});

test("dispatch fails closed without global consent and never spawns binary", async () => {
  const { calls, execImpl } = createFakeExec();
  const bridge = new AgentDesktopBridge({
    findBinaryImpl: () => "/usr/local/bin/agent-desktop",
    execImpl,
  });

  await assert.rejects(
    () => bridge.dispatch({ sessionId: "sess-1", command: "snapshot" }),
    (error: unknown) => error instanceof AgentDesktopError && error.code === "computer_use_consent_required",
  );
  assert.equal(calls.length, 0);

  bridge.setGlobalConsent(true);
  const res = await bridge.dispatch({ sessionId: "sess-1", command: "snapshot" });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);

  bridge.setGlobalConsent(false);
  await assert.rejects(
    () => bridge.dispatch({ sessionId: "sess-1", command: "snapshot" }),
    (error: unknown) => error instanceof AgentDesktopError && error.code === "computer_use_consent_required",
  );
  assert.equal(calls.length, 1);
});

test("dispatch enforces exclusive single-session lock until first session releases", async () => {
  const { calls, execImpl } = createFakeExec();
  const bridge = new AgentDesktopBridge({
    initialGlobalConsent: true,
    findBinaryImpl: () => "/usr/local/bin/agent-desktop",
    execImpl,
  });

  await bridge.dispatch({ sessionId: "session-alpha", command: "snapshot" });
  assert.equal(bridge.getActiveLockSessionId(), "session-alpha");

  // Second session is blocked while session-alpha holds desktop control
  await assert.rejects(
    () => bridge.dispatch({ sessionId: "session-beta", command: "snapshot" }),
    (error: unknown) => error instanceof AgentDesktopError && error.code === "computer_use_locked_by_other_session",
  );
  assert.equal(calls.length, 1);

  // Another session cannot release session-alpha's lock
  assert.equal(bridge.releaseLock("session-beta"), false);
  assert.equal(bridge.getActiveLockSessionId(), "session-alpha");

  // Releasing by owner allows session-beta to take control
  assert.equal(bridge.releaseLock("session-alpha"), true);
  assert.equal(bridge.getActiveLockSessionId(), null);

  const betaResult = await bridge.dispatch({ sessionId: "session-beta", command: "status" });
  assert.equal(betaResult.ok, true);
  assert.equal(betaResult.session_id, "session-beta");
  assert.equal(bridge.getActiveLockSessionId(), "session-beta");
  assert.equal(calls.length, 2);
});

test("dispatch enforces headed: true for physical input while allowing headless semantic actions", async () => {
  const { calls, execImpl } = createFakeExec();
  const bridge = new AgentDesktopBridge({
    initialGlobalConsent: true,
    findBinaryImpl: () => "/usr/local/bin/agent-desktop",
    execImpl,
  });

  // Headless semantic commands succeed by default
  const snap = await bridge.dispatch({ sessionId: "sess-1", command: "snapshot" });
  assert.equal(snap.ok, true);
  assert.equal(snap.headed, false);

  const click = await bridge.dispatch({
    sessionId: "sess-1",
    command: "click",
    args: ["@s8f3k2p9:e1"],
  });
  assert.equal(click.ok, true);
  assert.equal(click.headed, false);

  // Physical foreground commands require explicit headed: true
  for (const headedCmd of ["type", "focus-window", "right-click", "double-click", "drag"] as const) {
    await assert.rejects(
      () => bridge.dispatch({ sessionId: "sess-1", command: headedCmd, args: [] }),
      (error: unknown) => error instanceof AgentDesktopError && error.code === "computer_use_headed_required",
    );
  }
  assert.equal(calls.length, 2);

  // Succeeds once headed: true is explicitly supplied
  const typed = await bridge.dispatch({
    sessionId: "sess-1",
    command: "type",
    args: ["hello world"],
    headed: true,
  });
  assert.equal(typed.ok, true);
  assert.equal(typed.headed, true);
  assert.equal(calls.length, 3);
});

test("dispatch rejects unknown commands, bare refs, host flag injection, and batch session mutations", async () => {
  const { calls, execImpl } = createFakeExec();
  const bridge = new AgentDesktopBridge({
    initialGlobalConsent: true,
    findBinaryImpl: () => "/usr/local/bin/agent-desktop",
    execImpl,
  });

  // Unknown command & shell metacharacters
  for (const badCmd of ["bash", "snapshot; rm -rf /", "click && whoami", "eval"]) {
    await assert.rejects(
      () => bridge.dispatch({ sessionId: "sess-1", command: badCmd }),
      (error: unknown) => error instanceof AgentDesktopError && error.code === "computer_use_invalid_command",
    );
  }

  // Bare ref rejected on semantic ref commands and --ref
  await assert.rejects(
    () => bridge.dispatch({ sessionId: "sess-1", command: "click", args: ["@e1"] }),
    (error: unknown) => error instanceof AgentDesktopError && error.code === "computer_use_invalid_ref",
  );
  await assert.rejects(
    () => bridge.dispatch({ sessionId: "sess-1", command: "snapshot", args: ["--ref", "@../bad:e1"] }),
    (error: unknown) => error instanceof AgentDesktopError && error.code === "computer_use_invalid_ref",
  );

  // Host-managed flag injection rejected
  for (const badArgs of [
    ["--session", "hijacked"],
    ["--session=hijacked"],
    ["--agent-id", "other-agent"],
    ["--agent-id=other-agent"],
    ["--home", "/tmp/evil"],
    ["--home=/tmp/evil"],
    ["--agent-desktop-home=/tmp/evil"],
  ]) {
    await assert.rejects(
      () => bridge.dispatch({ sessionId: "sess-1", command: "snapshot", args: badArgs }),
      (error: unknown) => error instanceof AgentDesktopError && error.code === "computer_use_invalid_args",
    );
  }

  // Batch session lifecycle mutations rejected across JSON and positional forms
  for (const badBatchArgs of [
    [JSON.stringify([{ command: "snapshot" }, { command: "session", args: ["destroy"] }])],
    [JSON.stringify({ steps: [{ op: "session", args: ["new"] }] })],
    [`--commands=${JSON.stringify([{ command: "session", args: ["close"] }])}`],
    ["session", "close"],
    ["--file", "/tmp/uninspected-batch.json"],
  ]) {
    await assert.rejects(
      () => bridge.dispatch({ sessionId: "sess-1", command: "batch", args: badBatchArgs }),
      (error: unknown) => error instanceof AgentDesktopError && error.code === "computer_use_invalid_batch",
    );
  }

  // Batch containing headed-only step without headed: true is rejected
  await assert.rejects(
    () =>
      bridge.dispatch({
        sessionId: "sess-1",
        command: "batch",
        args: [JSON.stringify([{ command: "type", args: ["hi"] }])],
      }),
    (error: unknown) => error instanceof AgentDesktopError && error.code === "computer_use_headed_required",
  );

  // Batch containing host flag override inside step args is rejected
  await assert.rejects(
    () =>
      bridge.dispatch({
        sessionId: "sess-1",
        command: "batch",
        args: [JSON.stringify([{ command: "click", args: ["--session", "other", "@s8f3k2p9:e1"] }])],
      }),
    (error: unknown) => error instanceof AgentDesktopError && error.code === "computer_use_invalid_args",
  );

  assert.equal(calls.length, 0);

  // Valid headless batch succeeds
  const batchPayload = JSON.stringify([
    { command: "snapshot" },
    { command: "click", args: ["@s8f3k2p9:e1"] },
  ]);
  const okBatch = await bridge.dispatch({
    sessionId: "sess-1",
    command: "batch",
    args: [batchPayload],
  });
  assert.equal(okBatch.ok, true);
  assert.equal(calls.length, 1);
});

test("dispatch passes exact host-controlled argv, isolated AGENT_DESKTOP_HOME, and parses structured output", async () => {
  const { calls, execImpl } = createFakeExec({
    stdout: JSON.stringify({ ok: true, clicked: "@s8f3k2p9:e7", warnings: ["element scrolled into view"] }),
    stderr: "uia cache warmed\n",
    exitCode: 0,
  });

  const dataDir = path.resolve("tmp-test-data-dir");
  const expectedHome = path.resolve(dataDir, "computer-use", "agent-desktop-home");
  const bridge = new AgentDesktopBridge({
    dataDir,
    defaultAgentId: "agent-alpha",
    initialGlobalConsent: true,
    env: {
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/home/user",
      AGENT_DESKTOP_HOME: "/should/be/overridden",
      OPENAI_API_KEY: "sk-must-not-leak",
      MY_MATE_INTERNAL_AUTH_SECRET: "secret-must-not-leak",
    },
    findBinaryImpl: () => "/usr/local/bin/agent-desktop",
    execImpl,
  });

  const result = await bridge.dispatch({
    sessionId: "conv-42",
    agentId: "worker-7",
    command: "click",
    args: ["@s8f3k2p9:e7", "--timeout", "5000"],
    timeoutMs: 12_000,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].binary, "/usr/local/bin/agent-desktop");
  assert.deepEqual(calls[0].argv, [
    "--session",
    "conv-42",
    "--agent-id",
    "worker-7",
    "click",
    "@s8f3k2p9:e7",
    "--timeout",
    "5000",
  ]);
  assert.equal(calls[0].options.timeoutMs, 12_000);
  assert.equal(calls[0].options.env.AGENT_DESKTOP_HOME, expectedHome);
  assert.equal(calls[0].options.env.PATH, "/usr/local/bin:/usr/bin");
  assert.equal("OPENAI_API_KEY" in calls[0].options.env, false);
  assert.equal("MY_MATE_INTERNAL_AUTH_SECRET" in calls[0].options.env, false);

  assert.equal(result.ok, true);
  assert.equal(result.command, "click");
  assert.equal(result.headed, false);
  assert.equal(result.session_id, "conv-42");
  assert.deepEqual(result.data, {
    ok: true,
    clicked: "@s8f3k2p9:e7",
    warnings: ["element scrolled into view"],
  });
  assert.equal(result.raw_stdout.includes("@s8f3k2p9:e7"), true);
  assert.deepEqual(result.warnings, ["uia cache warmed", "element scrolled into view"]);
});
