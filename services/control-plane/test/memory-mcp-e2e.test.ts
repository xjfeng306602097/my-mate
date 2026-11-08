import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { memoryMcpConnection } from "../src/memory-mcp-config.js";
import type { MemoryRecord } from "../src/types.js";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { createMemoryMcpServer } from "../src/memory-mcp-server.js";
import { createMemory } from "../src/memory-store.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";
import { resetTestRoot, startTestServer } from "./helpers.js";

test("standard MCP stdio → authenticated Gateway → canonical Memory → UI REST", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost(); host.resetForTests(); getCapabilityRegistry().clear(); host.discover();
  const secret = randomUUID(), token = randomUUID(), readerToken = randomUUID();
  const control = await startTestServer({ security: { internalAuthSecret: secret, allowDevelopmentIdentity: false } });
  // Dynamic URL keeps the Gateway project outside the Control Plane tsc root.
  const gatewayModule = await import(new URL("../../api-gateway/src/app.ts", import.meta.url).href);
  const gateway = gatewayModule.createApp({ controlPlaneBaseUrl: control.baseUrl, internalAuthSecret: secret, apiKey: "", allowDevelopmentIdentity: false,
    identities: [
      { token, principal: { principal_id: "mcp-owner", display_name: "Owner", principal_type: "user" }, memberships: [{ workspace_id: "default", workspace_name: "Default", role: "owner" }] },
      { token: readerToken, principal: { principal_id: "mcp-reader", display_name: "Reader", principal_type: "user" }, memberships: [{ workspace_id: "default", workspace_name: "Default", role: "viewer" }] },
    ] });
  const listener = await new Promise<HttpServer>(resolve => { const server = gateway.listen(0, "127.0.0.1", () => resolve(server)); });
  const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "x-my-mate-workspace-id": "default" };
  const client = new Client({ name: "memory-e2e", version: "1" });
  let transport: StdioClientTransport | undefined;
  try {
    const discovery = await fetch(`${base}/api/memory-tools`, { headers });
    assert.equal(discovery.status, 200);
    const config = (await discovery.json() as { connection: ReturnType<typeof memoryMcpConnection> }).connection.mcpServers["my-mate-memory"];
    assert.equal(config.env.MY_MATE_MEMORY_TOKEN, "<YOUR_GATEWAY_IDENTITY_TOKEN>");
    transport = new StdioClientTransport({ command: config.command, args: config.args,
      env: { ...config.env, MY_MATE_MEMORY_API_URL: base, MY_MATE_MEMORY_TOKEN: token }, stderr: "pipe" });
    let stderr = ""; transport.stderr?.on("data", chunk => { stderr += String(chunk); });
    await client.connect(transport);
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 8);
    assert.ok(tools.tools.find(tool => tool.name === "memory_update"));
    async function call(name: string, args: Record<string, unknown>) {
      const result = await client.callTool({ name, arguments: { ...args, ...(["memory_get", "memory_search"].includes(name) ? {} : { idempotency_key: randomUUID() }) } });
      assert.ok(Array.isArray(result.content));
      const block = result.content[0];
      assert.equal(block.type, "text");
      const payload = JSON.parse(block.text) as { memory: MemoryRecord; count: number; outcome: string; plan_token: string };
      assert.equal(result.isError, false, JSON.stringify(payload));
      return payload;
    }
    const stored = await call("memory_remember", { content: "I prefer TypeScript memory integration examples.", scope_kind: "user" });
    const id = stored.memory.memory_id;
    const updated = await call("memory_update", { memory_id: id, expected_version: 1, content: "I prefer concise TypeScript memory integration examples." });
    assert.equal(updated.memory.version, 2);
    const visible = await (await fetch(`${base}/api/memories/${id}`, { headers })).json() as MemoryRecord;
    assert.equal(visible.content, updated.memory.content); assert.equal(visible.version, 2);
    assert.equal((await call("memory_search", { query: "TypeScript memory integration" })).count, 1);
    await call("memory_forget", { memory_id: id, expected_version: 2 });
    assert.equal((await call("memory_search", { query: "TypeScript memory integration" })).count, 0);
    assert.equal((await call("memory_search", { query: "TypeScript memory integration", status: "deleted" })).count, 1);
    await call("memory_restore", { memory_id: id, expected_version: 3 });
    const plan = await call("memory_cleanup", { mode: "duplicates" });
    assert.equal(plan.outcome, "preview");
    const cleaned = await call("memory_cleanup", { mode: "duplicates", apply: true, plan_token: plan.plan_token });
    assert.equal(cleaned.count, 0);
    assert.equal((await fetch(`${base}/api/memory-tools`, { headers: { ...headers, authorization: "Bearer invalid-test-identity" } })).status, 401);
    assert.equal((await fetch(`${base}/api/memory-tools`, { headers: { ...headers, "x-my-mate-workspace-id": "foreign" } })).status, 403);
    const viewerHeaders = { ...headers, authorization: `Bearer ${readerToken}` };
    const denied = await fetch(`${base}/api/memory-tools/memory_forget`, { method: "POST", headers: viewerHeaders, body: JSON.stringify({ memory_id: id, idempotency_key: randomUUID() }) });
    assert.equal(denied.status, 403);
    const privateRead = await fetch(`${base}/api/memory-tools/memory_get`, { method: "POST", headers: viewerHeaders, body: JSON.stringify({ memory_id: id }) });
    assert.equal(privateRead.status, 404);
    assert.doesNotMatch(stderr, new RegExp(token));
    console.log("Memory E2E: 8 MCP tools, edit/forget/restore, cleanup preview/apply, shared UI records, auth/Workspace/privacy verified.");
  } finally {
    await client.close(); await transport?.close();
    await new Promise<void>(resolve => { listener.close(() => resolve()); listener.closeAllConnections?.(); });
    await control.close(); host.resetForTests(); getCapabilityRegistry().clear();
  }
});

test("MCP rejects URLs that could expose credentials and fails closed without a token", () => {
  for (const apiUrl of ["http://example.com", "https://user:pass@example.com", "https://example.com/?token=hidden", "https://example.com/path"]) {
    assert.throws(() => createMemoryMcpServer({ apiUrl, token: "test", workspace: "default" }), /origin/i);
  }
  assert.throws(() => createMemoryMcpServer({ apiUrl: "http://127.0.0.1:4030", token: "", workspace: "default" }), /required/i);
  assert.throws(() => createMemoryMcpServer({ apiUrl: "https://example.com", token: "", workspace: "default", localDevelopment: true }), /loopback/i);
});

test("the default local Desktop MCP template can read old personal captures without a separate token", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost(); host.resetForTests(); getCapabilityRegistry().clear(); host.discover();
  const memory = runWithSystemWorkspaceContext("default", () => createMemory({ content: "User prefers Chinese technical explanations.", kind: "preference",
    scope_kind: "user", scope_id: "studio-orchestrator", sensitivity: "private" }));
  const server = await startTestServer();
  const client = new Client({ name: "local-memory-e2e", version: "1" });
  let transport: StdioClientTransport | undefined;
  try {
    const discovery = await (await fetch(`${server.baseUrl}/api/memory-tools`)).json() as { connection: ReturnType<typeof memoryMcpConnection> };
    const config = discovery.connection.mcpServers["my-mate-memory"];
    assert.equal(config.env.MY_MATE_MEMORY_LOCAL_DEVELOPMENT, "1");
    assert.equal(config.env.MY_MATE_MEMORY_TOKEN, "");
    transport = new StdioClientTransport({ command: config.command, args: config.args, env: { ...config.env, MY_MATE_MEMORY_API_URL: server.baseUrl }, stderr: "pipe" });
    await client.connect(transport);
    const result = await client.callTool({ name: "memory_search", arguments: { query: "Chinese technical" } });
    assert.equal(result.isError, false); assert.ok(Array.isArray(result.content));
    const payload = JSON.parse(result.content[0].text) as { count: number; memories: MemoryRecord[] };
    assert.equal(payload.count, 1); assert.equal(payload.memories[0]?.memory_id, memory.memory_id);
  } finally { await client.close(); await transport?.close(); await server.close(); host.resetForTests(); getCapabilityRegistry().clear(); }
});
