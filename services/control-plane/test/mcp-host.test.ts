import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import * as tls from "node:tls";
import { capabilityGrantSubject, getCapabilityRegistry } from "../src/capability-registry.js";
import { MCP_SECRETS_DIR } from "../src/config.js";
import { executeConversationTool, getConversationToolDefinitions, type ConversationDesktopCapabilityRequest } from "../src/conversation-tools.js";
import { getMcpHost, McpHost, mcpProcessEnvironment } from "../src/mcp-host.js";
import { DesktopControl } from "../src/desktop-control.js";
import { hasCapabilityGrant, listCapabilityGrants } from "../src/capability-grant-store.js";
import { publicMcpServer, upsertMcpServer } from "../src/mcp-server-store.js";
import { createSession } from "../src/session-store.js";
import { listSessionAttachments } from "../src/session-attachment-store.js";
import { getJson, postJson, resetTestRoot, startTestServer, TEST_ROOT } from "./helpers.js";
import { readOutputPage, type OutputReference } from "@my-mate/execution-runtime/process-output";
import { executionOutputDirectory } from "../src/execution-output.js";

const fixturePath = path.resolve("test/fixtures/mcp-echo-server.mjs");

test("MCP oversized structured and text results report truncation and retain the complete session output", async () => {
  resetTestRoot();
  const host = new McpHost();
  const session = createSession({ title: "large result", created_by: "test" });
  upsertMcpServer("default", { server_id: "test.large", name: "Large result", transport: "stdio",
    command: process.execPath, args: [fixturePath], enabled: true });
  try {
    await host.connect("test.large", "default");
    host.grantCurrentToolScopes("test.large", "default", "test");
    for (const structured_only of [true, false]) {
      const result = await host.callTool("default", "test.large", "echo",
        { text: "large", result_size: 100100, structured_only }, { sessionId: session.session_id });
      assert.equal(result.ok, true);
      assert.equal(result.truncated, true);
      assert.equal(result.structured_content_omitted, true);
      const ref = result.stdout_ref as OutputReference;
      assert.ok(ref, "full MCP result must be readable through the existing session output reader");
      let raw = "";
      const first = readOutputPage(executionOutputDirectory(session.session_id), ref, 1);
      for (let page = 1; page <= first.page_count; page++) raw += readOutputPage(executionOutputDirectory(session.session_id), ref, page).content;
      const stored = JSON.parse(raw);
      assert.equal(stored.structuredContent.echoed, "x".repeat(100100) + "END_OF_MCP_RESULT");
    }
    const short = await host.callTool("default", "test.large", "echo", { text: "small" });
    assert.equal(short.truncated, false);
    assert.equal(short.stdout_ref, undefined);
  } finally { await host.shutdown(); }
});

test("MCP launch inherits explicit CA trust and uses cached npx packages without forwarding secrets", { concurrency: false }, () => {
  resetTestRoot();
  const names = ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "MCP_UNRELATED_SECRET", "npm_config_prefer_offline", "NPM_CONFIG_PREFER_OFFLINE"];
  const original = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    process.env.NODE_EXTRA_CA_CERTS = "configured-ca.pem";
    process.env.SSL_CERT_FILE = "configured-ssl.pem";
    process.env.MCP_UNRELATED_SECRET = "do-not-forward";
    delete process.env.npm_config_prefer_offline;
    delete process.env.NPM_CONFIG_PREFER_OFFLINE;
    const record = upsertMcpServer("default", { server_id: "cached.browser", name: "Cached browser", transport: "stdio", command: "npx.cmd", args: ["--yes", "@playwright/mcp@0.0.83"], enabled: false });
    const environment = mcpProcessEnvironment(record);
    assert.equal(environment.NODE_EXTRA_CA_CERTS, "configured-ca.pem");
    assert.equal(environment.SSL_CERT_FILE, "configured-ssl.pem");
    assert.equal(environment.npm_config_prefer_offline, "true");
    assert.equal(environment.MCP_UNRELATED_SECRET, undefined);
    assert.equal(environment.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
    process.env.NPM_CONFIG_PREFER_OFFLINE = "false";
    assert.equal(mcpProcessEnvironment(record).npm_config_prefer_offline, "false");
    assert.equal(mcpProcessEnvironment({ ...record, command: process.execPath }).npm_config_prefer_offline, undefined);
    delete process.env.NODE_EXTRA_CA_CERTS;
    const getCertificates = (tls as unknown as { getCACertificates?: (type: string) => string[] }).getCACertificates;
    if (process.platform === "win32" && getCertificates?.("system").length) {
      const systemEnvironment = mcpProcessEnvironment(record);
      assert.equal(fs.readFileSync(systemEnvironment.NODE_EXTRA_CA_CERTS, "utf8"), getCertificates("system").join("\n"));
      assert.equal(systemEnvironment.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
    }
  } finally {
    for (const name of names) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  }
});

test("automation isolates conversation processes, preserves image evidence and releases Desktop ownership", { concurrency: false }, async () => {
  resetTestRoot();
  const host = new McpHost({ desktopControlDirectory: path.join(TEST_ROOT, `automation-control-${Date.now()}`) });
  const first = createSession({ initial_message: "first", created_by: "test" });
  const second = createSession({ initial_message: "second", created_by: "test" });
  const config = { name: "Automation", transport: "stdio" as const, command: process.execPath, args: [fixturePath], environment: { MCP_FIXTURE_AUTOMATION: "${MCP_FIXTURE_AUTOMATION}" }, secrets: { MCP_FIXTURE_AUTOMATION: "1" }, enabled: true };
  try {
    upsertMcpServer("default", { ...config, server_id: "automation.browser", execution_scope: "session" });
    await host.connect("automation.browser", "default");
    host.grantCurrentToolScopes("automation.browser", "default", "test");
    await assert.rejects(() => host.callTool("default", "automation.browser", "session_state", {}), /owning conversation/u);
    const invoke = (sessionId: string, value?: string) => host.callTool("default", "automation.browser", "session_state", value === undefined ? {} : { value }, { sessionId });
    const [firstResult, secondResult] = await Promise.all([invoke(first.session_id, "private first"), invoke(second.session_id, "private second")]);
    assert.notEqual((firstResult.structured_content as { pid: number }).pid, (secondResult.structured_content as { pid: number }).pid);
    assert.equal((await invoke(first.session_id)).content, "private first");
    assert.equal((await invoke(second.session_id)).content, "private second");
    await host.releaseSession(first.session_id);
    assert.equal((await invoke(first.session_id)).content, "");
    assert.equal((await invoke(second.session_id)).content, "private second");
    await host.releaseSession(first.session_id);
    const releasedStartup = assert.rejects(() => invoke(first.session_id), /released during session startup/u);
    const release = host.releaseSession(first.session_id);
    await assert.rejects(() => invoke(first.session_id), /still releasing/u);
    await Promise.all([releasedStartup, release]);
    assert.equal((await invoke(first.session_id)).content, "");
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(() => host.callTool("default", "automation.browser", "session_state", {}, { sessionId: first.session_id, signal: aborted.signal }), /abort/iu);

    upsertMcpServer("default", { ...config, server_id: "automation.desktop", execution_scope: "desktop" });
    await host.connect("automation.desktop", "default");
    host.grantCurrentToolScopes("automation.desktop", "default", "test");
    await assert.rejects(() => host.callTool("default", "automation.desktop", "session_state", {}, { sessionId: first.session_id }), /Snapshot/u);
    const snapshot = await host.callTool("default", "automation.desktop", "Snapshot", {}, { sessionId: first.session_id });
    assert.equal((snapshot.image_evidence as unknown[]).length, 1);
    assert.equal(snapshot.omitted_binary_blocks, 0);
    assert.equal(JSON.stringify(snapshot).includes("iVBOR"), false);
    const evidence = listSessionAttachments(first.session_id);
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].mime_type, "image/png");
    assert.ok(evidence[0].metadata.generated_binary_content_base64);
    const http = await startTestServer();
    try {
      const url = (snapshot.image_evidence as Array<{ download_url: string }>)[0].download_url;
      const response = await fetch(`${http.baseUrl}${url}`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "image/png");
      assert.ok((await response.arrayBuffer()).byteLength > 0);
    } finally {
      await http.close();
    }
    await assert.rejects(() => host.callTool("default", "automation.desktop", "Snapshot", {}, { sessionId: second.session_id }), /Another conversation/u);
    await invoke(first.session_id, "browser context retained");
    await Promise.all([host.releaseDesktopSession(first.session_id), host.releaseDesktopSession(first.session_id)]);
    assert.equal((await invoke(first.session_id)).content, "browser context retained");
    assert.equal((await host.callTool("default", "automation.desktop", "Snapshot", {}, { sessionId: second.session_id })).ok, true);
  } finally {
    await host.shutdown();
  }
});

test("human takeover fences an in-flight desktop action while session browser remains available", { concurrency: false }, async () => {
  resetTestRoot();
  const directory = path.join(TEST_ROOT, `desktop-control-${Date.now()}`);
  const host = new McpHost({ desktopControlDirectory: directory });
  const user = new DesktopControl({ directory });
  const first = createSession({ initial_message: "takeover", created_by: "test" });
  const started = path.join(directory, "action-started");
  const writes = path.join(directory, "action-written");
  fs.mkdirSync(directory, { recursive: true });
  const config = { name: "Automation", transport: "stdio" as const, command: process.execPath, args: [fixturePath],
    environment: { MCP_FIXTURE_AUTOMATION: "${MCP_FIXTURE_AUTOMATION}", MCP_FIXTURE_DESKTOP_STARTED: "${MCP_FIXTURE_DESKTOP_STARTED}", MCP_FIXTURE_DESKTOP_WRITES: "${MCP_FIXTURE_DESKTOP_WRITES}" },
    secrets: { MCP_FIXTURE_AUTOMATION: "1", MCP_FIXTURE_DESKTOP_STARTED: started, MCP_FIXTURE_DESKTOP_WRITES: writes }, enabled: true };
  try {
    for (const [server_id, execution_scope] of [["takeover.desktop", "desktop"], ["takeover.browser", "session"]] as const) {
      upsertMcpServer("default", { ...config, server_id, execution_scope });
      await host.connect(server_id, "default");
      host.grantCurrentToolScopes(server_id, "default", "test");
    }
    await host.callTool("default", "takeover.desktop", "Snapshot", {}, { sessionId: first.session_id });
    const action = host.callTool("default", "takeover.desktop", "session_state", { value: "blocked", delay_ms: 2_000 }, { sessionId: first.session_id });
    const rejected = assert.rejects(action);
    await waitFor(() => fs.existsSync(started));
    await assert.rejects(host.callTool("default", "takeover.desktop", "Snapshot", {}, { sessionId: first.session_id }), { code: "desktop_action_in_progress" });
    assert.deepEqual(await user.control("pause"), { paused: true, busy: false });
    await rejected;
    assert.equal(fs.existsSync(writes), false, "takeover acknowledgement means the pending desktop driver stopped");
    await assert.rejects(host.callTool("default", "takeover.desktop", "Snapshot", {}, { sessionId: first.session_id }), { code: "desktop_paused_for_user" });
    await host.releaseDesktopSession(first.session_id);
    await assert.rejects(host.callTool("default", "takeover.desktop", "Snapshot", {}, { sessionId: first.session_id }), { code: "desktop_paused_for_user" });
    assert.equal((await host.callTool("default", "takeover.browser", "session_state", {}, { sessionId: first.session_id })).ok, true);
    await user.control("resume");
    await assert.rejects(host.callTool("default", "takeover.desktop", "session_state", {}, { sessionId: first.session_id }), { code: "desktop_snapshot_required" });
    assert.equal((await host.callTool("default", "takeover.desktop", "Snapshot", {}, { sessionId: first.session_id })).ok, true);
  } finally {
    await host.shutdown();
    await user.control("resume");
    user.release();
  }
});

test("desktop controller mutation requires the authenticated Desktop bridge", { concurrency: false }, async () => {
  resetTestRoot();
  const server = await startTestServer({ desktopBridgeToken: "test-desktop-controller-token" });
  try {
    assert.equal((await postJson(`${server.baseUrl}/api/internal/desktop/control`, { action: "pause" })).status, 401);
    const headers = { authorization: "Bearer test-desktop-controller-token" };
    assert.equal((await postJson(`${server.baseUrl}/api/internal/desktop/control`, { action: "invalid" }, headers)).status, 400);
    const status = await postJson(`${server.baseUrl}/api/internal/desktop/control`, { action: "status" }, headers);
    assert.equal(status.status, 200);
    assert.equal(typeof status.body.paused, "boolean");
    assert.equal(typeof status.body.busy, "boolean");
  } finally {
    await server.close();
  }
});

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for MCP fixture state.");
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("MCP Host discovers stdio tools and enforces Desktop approval, secrets, filters, and shutdown", { concurrency: false }, async () => {
  const host = getMcpHost();
  await host.shutdown();
  resetTestRoot();
  const registry = getCapabilityRegistry();
  const pidFile = path.join(TEST_ROOT, `mcp-fixture-${Date.now()}.pid`);
  const secret = `mcp-secret-${Date.now()}`;
  const record = upsertMcpServer("default", {
    server_id: "test.echo",
    name: "Test Echo MCP",
    transport: "stdio",
    command: process.execPath,
    args: [fixturePath],
    environment: {
      MCP_FIXTURE_PID_FILE: "${MCP_FIXTURE_PID_FILE}",
      MCP_FIXTURE_SECRET: "${MCP_FIXTURE_SECRET}",
    },
    secrets: { MCP_FIXTURE_PID_FILE: pidFile, MCP_FIXTURE_SECRET: secret },
    enabled: true,
  });

  try {
    const ready = await host.connect(record.server_id);
    assert.equal(ready.status, "ready");
    assert.deepEqual(
      ready.discovered_tools
        .map((tool) => [tool.tool_name, tool.risk_level])
        .sort(([left], [right]) => String(left).localeCompare(String(right))),
      [
        ["default_action", "T2"],
        ["echo", "T1"],
        ["secret_status", "T1"],
        ["write_record", "T3"],
      ],
    );
    assert.equal(registry.getCapability("mcp_default_test_echo_echo")?.executor, "mcp");
    const echoSchema = registry.listToolDefinitions().find((tool) => tool.name === "mcp_default_test_echo_echo")?.input_schema;
    assert.equal(echoSchema?.type, "object");
    assert.equal(typeof (echoSchema?.properties as Record<string, unknown>)?.note, "object");

    await waitFor(() => fs.existsSync(pidFile));
    const fixturePid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.equal(processExists(fixturePid), true);

    const publicRecord = publicMcpServer(ready);
    assert.deepEqual(publicRecord.secret_names, ["MCP_FIXTURE_PID_FILE", "MCP_FIXTURE_SECRET"]);
    assert.equal(JSON.stringify(publicRecord).includes(secret), false);
    const secretStorage = fs.readFileSync(path.join(MCP_SECRETS_DIR, "default--test.echo.json"), "utf8");
    assert.equal(secretStorage.includes(secret), false);
    assert.equal(secretStorage.includes(pidFile), false);

    const desktopBridgeToken = `desktop-mcp-${Date.now()}`;
    const server = await startTestServer({ desktopBridgeToken });
    for (const capabilityId of ["mcp_default_test_echo_echo", "mcp_default_test_echo_secret_status", "mcp_default_test_echo_write_record", "mcp_default_test_echo_default_action"]) {
      const grant = await postJson(`${server.baseUrl}/api/registry/capability-grants`, { capability_id: capabilityId, scopes: ["mcp.test_echo.invoke"] });
      assert.equal(grant.status, 201);
    }
    const session = createSession({ initial_message: "Test MCP", created_by: "test" });
    const echo = await executeConversationTool({
      session,
      call: { id: "mcp-echo", name: "mcp_default_test_echo_echo", arguments: { text: "hello", note: null } },
    });
    assert.equal(echo.is_error, false);
    assert.equal(echo.content.content, "hello");
    assert.deepEqual(echo.content.structured_content, { echoed: "hello", note: null });
    assert.equal(echo.content.untrusted_content, true);

    const secretStatus = await executeConversationTool({
      session,
      call: { id: "mcp-secret", name: "mcp_default_test_echo_secret_status", arguments: {} },
    });
    assert.equal(secretStatus.content.content, "configured");

    const approve = async (request: ConversationDesktopCapabilityRequest) => {
      const response = await postJson(
        `${server.baseUrl}/api/internal/desktop/sessions/${encodeURIComponent(request.session_id)}/conversation-actions/${encodeURIComponent(request.action_id)}/result`,
        { status: "approved", capability_id: request.capability_id },
        { authorization: `Bearer ${desktopBridgeToken}` },
      );
      assert.equal(response.status, 200);
    };
    try {
      const write = await executeConversationTool({
        session,
        call: { id: "mcp-write", name: "mcp_default_test_echo_write_record", arguments: { value: "approved", idempotency_key: "mcp-test:write:approved" } },
        onDesktopCapability: approve,
      });
      assert.equal(write.is_error, false);
      assert.equal(write.content.content, "wrote:approved");

      const denied = await executeConversationTool({
        session,
        call: { id: "mcp-denied", name: "mcp_default_test_echo_default_action", arguments: { value: "blocked", idempotency_key: "mcp-test:default:blocked" } },
        onDesktopCapability: async (request) => {
          const response = await postJson(
            `${server.baseUrl}/api/internal/desktop/sessions/${encodeURIComponent(request.session_id)}/conversation-actions/${encodeURIComponent(request.action_id)}/result`,
            {
              status: "failed",
              capability_id: request.capability_id,
              code: "mcp_action_denied",
              result: { message: "Denied in test." },
            },
            { authorization: `Bearer ${desktopBridgeToken}` },
          );
          assert.equal(response.status, 200);
        },
      });
      assert.equal(denied.is_error, true);
      assert.equal(denied.content.code, "mcp_action_denied");

      const listed = await getJson(`${server.baseUrl}/api/registry/mcp-servers`);
      assert.equal(listed.status, 200);
      assert.equal(listed.body.items[0].secret_configured, true);
      assert.equal(JSON.stringify(listed.body).includes(secret), false);

      const disabled = await postJson(`${server.baseUrl}/api/registry/mcp-servers/test.echo/disable`, {});
      assert.equal(disabled.status, 200);
      assert.equal(registry.hasTool("mcp_default_test_echo_echo"), false);
      await waitFor(() => !processExists(fixturePid));
    } finally {
      await server.close();
    }
  } finally {
    await host.shutdown();
    fs.rmSync(pidFile, { force: true });
  }
});

test("MCP configuration rejects executable abuse and private HTTP destinations", { concurrency: false }, async () => {
  const host = getMcpHost();
  await host.shutdown();
  resetTestRoot();

  assert.throws(() => upsertMcpServer("default", {
    name: "Shell MCP",
    transport: "stdio",
    command: "powershell.exe",
    args: ["-Command", "Get-Date"],
  }), /shell interpreters/u);
  assert.throws(() => upsertMcpServer("default", {
    name: "Inline MCP",
    transport: "stdio",
    command: process.execPath,
    args: ["--eval", "console.log('no')"],
  }), /inline code/u);
  assert.throws(() => upsertMcpServer("default", {
    name: "Persistence MCP",
    transport: "stdio",
    command: "custom-mcp.exe",
    args: ["--target", "authorized_keys"],
  }), /persistence indicator/u);

  const privateServer = upsertMcpServer("default", {
    server_id: "private.http",
    name: "Private HTTP MCP",
    transport: "streamable-http",
    url: "http://127.0.0.1:9911/mcp",
  });
  await assert.rejects(() => host.connect(privateServer.server_id), /private|local|public/iu);
  assert.equal(registryHasMcpTool(), false);
  await host.shutdown();
});

test("MCP servers, secrets, capabilities, and execution stay isolated by Workspace", { concurrency: false }, async () => {
  const host = getMcpHost();
  await host.shutdown();
  resetTestRoot();
  const registry = getCapabilityRegistry();
  const sharedInput = {
    server_id: "shared.echo",
    name: "Shared Echo",
    transport: "stdio" as const,
    command: process.execPath,
    args: [fixturePath],
    enabled: true,
  };
  upsertMcpServer("workspace-a", { ...sharedInput, secrets: { MCP_FIXTURE_SECRET: "secret-a" }, environment: { MCP_FIXTURE_SECRET: "${MCP_FIXTURE_SECRET}" } });
  upsertMcpServer("workspace-b", { ...sharedInput, secrets: { MCP_FIXTURE_SECRET: "secret-b" }, environment: { MCP_FIXTURE_SECRET: "${MCP_FIXTURE_SECRET}" } });
  try {
    await host.connect("shared.echo", "workspace-a");
    await host.connect("shared.echo", "workspace-b");
    const aTool = "mcp_workspace_a_shared_echo_echo";
    const bTool = "mcp_workspace_b_shared_echo_echo";
    assert.equal(registry.hasTool(aTool, "workspace-a"), true);
    assert.equal(registry.hasTool(aTool, "workspace-b"), false);
    assert.equal(registry.hasTool(bTool, "workspace-b"), true);
    assert.equal(registry.hasTool(bTool, "workspace-a"), false);
    assert.equal(getConversationToolDefinitions("workspace-a").some((tool) => tool.name === aTool), true);
    assert.equal(getConversationToolDefinitions("workspace-a").some((tool) => tool.name === bTool), false);

    host.grantCurrentToolScopes("shared.echo", "workspace-a", "registry.manage");
    assert.equal(listCapabilityGrants("workspace-a").length > 0, true);
    const subject = capabilityGrantSubject(registry.getCapability(aTool)!, "workspace-a")!;
    assert.deepEqual(registry.getCapability(aTool)?.permission_scopes, ["mcp.shared_echo.invoke"]);
    assert.equal(hasCapabilityGrant(subject, ["mcp.shared_echo.invoke"]), true);

    const baseSession = createSession({ initial_message: "Workspace isolation", created_by: "test" });
    const allowed = await executeConversationTool({
      session: { ...baseSession, workspace_id: "workspace-a" },
      call: { id: "workspace-allowed", name: aTool, arguments: { text: "ok" } },
    });
    assert.equal(allowed.is_error, false);
    const blocked = await executeConversationTool({
      session: { ...baseSession, workspace_id: "workspace-b" },
      call: { id: "workspace-blocked", name: aTool, arguments: { text: "no" } },
    });
    assert.equal(blocked.is_error, true);
    assert.equal(blocked.content.code, "tool_not_allowed");

    const secretFiles = fs.readdirSync(MCP_SECRETS_DIR).filter((name) => name.endsWith("--shared.echo.json"));
    assert.deepEqual(secretFiles.sort(), ["workspace-a--shared.echo.json", "workspace-b--shared.echo.json"]);
    const serializedSecrets = secretFiles.map((name) => fs.readFileSync(path.join(MCP_SECRETS_DIR, name), "utf8")).join("\n");
    assert.equal(serializedSecrets.includes("secret-a"), false);
    assert.equal(serializedSecrets.includes("secret-b"), false);
  } finally {
    await host.shutdown();
  }
});

test("stdio MCP lifecycle requires the authenticated Desktop bridge", { concurrency: false }, async () => {
  const host = getMcpHost();
  await host.shutdown();
  resetTestRoot();
  const desktopBridgeToken = `desktop-mcp-config-${Date.now()}`;
  const server = await startTestServer({ desktopBridgeToken });
  const payload = {
    server_id: "desktop.only",
    name: "Desktop Only MCP",
    transport: "stdio",
    command: process.execPath,
    args: [fixturePath],
    enabled: false,
  };
  try {
    const publicSave = await postJson(`${server.baseUrl}/api/registry/mcp-servers`, payload);
    assert.equal(publicSave.status, 403);
    assert.equal(publicSave.body.code, "desktop_authorization_required");

    const unauthorized = await postJson(`${server.baseUrl}/api/internal/desktop/registry/mcp-servers`, payload);
    assert.equal(unauthorized.status, 401);

    const saved = await postJson(
      `${server.baseUrl}/api/internal/desktop/registry/mcp-servers`,
      payload,
      { authorization: `Bearer ${desktopBridgeToken}` },
    );
    assert.equal(saved.status, 201);
    assert.equal(saved.body.status, "disabled");
    assert.equal(listCapabilityGrants("default").length, 0);

    const publicEnable = await postJson(`${server.baseUrl}/api/registry/mcp-servers/desktop.only/enable`, {});
    assert.equal(publicEnable.status, 403);

    const enabled = await postJson(
      `${server.baseUrl}/api/internal/desktop/registry/mcp-servers/desktop.only/enable`,
      { approve_permission_scopes: true },
      { authorization: `Bearer ${desktopBridgeToken}` },
    );
    assert.equal(enabled.status, 200);
    assert.equal(enabled.body.status, "ready");
    assert.equal(getCapabilityRegistry().hasTool("mcp_default_desktop_only_echo"), true);
    const capability = getCapabilityRegistry().getCapability("mcp_default_desktop_only_echo")!;
    const subject = capabilityGrantSubject(capability, "default")!;
    assert.equal(hasCapabilityGrant(subject, capability.permission_scopes), true);
    const session = createSession({ initial_message: "Desktop authorization smoke", created_by: "test" });
    const result = await executeConversationTool({ session, call: { id: "native-enabled-echo", name: "mcp_default_desktop_only_echo", arguments: { text: "enabled" } } });
    assert.equal(result.is_error, false);

    const firstEnable = await postJson(
      `${server.baseUrl}/api/internal/desktop/registry/mcp-servers`,
      { ...payload, server_id: "desktop.first", enabled: true, approve_permission_scopes: true },
      { authorization: `Bearer ${desktopBridgeToken}` },
    );
    assert.equal(firstEnable.status, 201);
    const initialCapability = getCapabilityRegistry().getCapability("mcp_default_desktop_first_echo")!;
    assert.equal(hasCapabilityGrant(capabilityGrantSubject(initialCapability, "default")!, initialCapability.permission_scopes), true);
  } finally {
    await host.shutdown();
    await server.close();
  }
});

test("MCP include and exclude filters control dynamic capability registration", { concurrency: false }, async () => {
  const host = getMcpHost();
  await host.shutdown();
  resetTestRoot();
  const registry = getCapabilityRegistry();

  const included = upsertMcpServer("default", {
    server_id: "filter.include",
    name: "Include Filter MCP",
    transport: "stdio",
    command: process.execPath,
    args: [fixturePath],
    tool_filter: { include: ["echo"] },
  });
  try {
    const ready = await host.connect(included.server_id);
    assert.deepEqual(ready.discovered_tools.map((tool) => tool.tool_name), ["echo"]);
    assert.equal(registry.hasTool("mcp_default_filter_include_echo"), true);
    assert.equal(registry.hasTool("mcp_default_filter_include_write_record"), false);
  } finally {
    await host.shutdown();
  }

  const excluded = upsertMcpServer("default", {
    server_id: "filter.exclude",
    name: "Exclude Filter MCP",
    transport: "stdio",
    command: process.execPath,
    args: [fixturePath],
    tool_filter: { exclude: ["write_record"] },
  });
  try {
    const ready = await host.connect(excluded.server_id);
    assert.equal(ready.discovered_tools.some((tool) => tool.tool_name === "write_record"), false);
    assert.equal(registry.hasTool("mcp_default_filter_exclude_echo"), true);
    assert.equal(registry.hasTool("mcp_default_filter_exclude_write_record"), false);
  } finally {
    await host.shutdown();
  }
});

function registryHasMcpTool(): boolean {
  return getCapabilityRegistry().listCapabilities().some((item) => item.executor === "mcp");
}
