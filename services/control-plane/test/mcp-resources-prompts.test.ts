import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { getCapabilityRegistry } from "../src/capability-registry.js";
import { McpHost } from "../src/mcp-host.js";
import { upsertMcpServer } from "../src/mcp-server-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

const rp = path.resolve("test/fixtures/mcp-rp-server.mjs");
const echo = path.resolve("test/fixtures/mcp-echo-server.mjs");
const ids = (prefix: string) => getCapabilityRegistry().listCapabilities().map((c) => c.capability_id).filter((id) => id.startsWith(prefix));

async function call(id: string, args: Record<string, unknown>, sessionId: string) {
  const session = getSession(sessionId)!;
  return await getCapabilityRegistry().executeTool({ toolName: id, session, arguments: args }) as Record<string, any>;
}

test("MCP resources and prompts are gated by server capabilities and bounded", async () => {
  resetTestRoot();
  const host = new McpHost();
  const session = createSession({ title: "rp", created_by: "test" });
  upsertMcpServer("default", { server_id: "t.rp", name: "RP", transport: "stdio", command: process.execPath, args: [rp], enabled: true });
  upsertMcpServer("default", { server_id: "t.plain", name: "Plain", transport: "stdio", command: process.execPath, args: [echo], enabled: true });
  try {
    await host.connect("t.rp", "default");
    await host.connect("t.plain", "default");
    host.grantCurrentToolScopes("t.rp", "default", "test");
    assert.equal(ids("mcp_resource_list_").length, 1);
    assert.equal(ids("mcp_prompt_get_").length, 1);
    assert.ok(!ids("mcp_resource_read_").some((id) => id.includes("t_plain")), "no resource tools without capability");
    const list = await call(ids("mcp_resource_list_")[0]!, {}, session.session_id);
    assert.ok(list.resources.some((r: { uri: string }) => r.uri === "mem://big"));
    assert.ok(list.resource_templates.some((t: { uri_template: string }) => t.uri_template === "mem://item/{id}"));
    const small = await call(ids("mcp_resource_read_")[0]!, { uri: "mem://small" }, session.session_id);
    assert.equal(small.contents[0].text, "hello resource");
    const big = await call(ids("mcp_resource_read_")[0]!, { uri: "mem://big" }, session.session_id);
    assert.equal(big.contents[0].spilled, true);
    assert.equal(big.contents[0].blob_base64, undefined);
    assert.ok(JSON.stringify(big).length < 8 * 1024);
    const prompts = await call(ids("mcp_prompt_list_")[0]!, {}, session.session_id);
    assert.equal(prompts.prompts[0].name, "greet");
    const got = await call(ids("mcp_prompt_get_")[0]!, { name: "greet", arguments: { who: "Ann" } }, session.session_id);
    assert.equal(got.messages[0].text, "Say hi to Ann");
  } finally { await host.shutdown(); }
});

const paged = path.resolve("test/fixtures/mcp-paged-server.mjs");

test("MCP resources-only server: cursor pagination, templates once, text spill with preview, no tools or prompts", async () => {
  resetTestRoot();
  const host = new McpHost();
  const session = createSession({ title: "paged", created_by: "test" });
  upsertMcpServer("default", { server_id: "t.paged", name: "Paged", transport: "stdio", command: process.execPath, args: [paged], enabled: true });
  try {
    const record = await host.connect("t.paged", "default");
    host.grantCurrentToolScopes("t.paged", "default", "test");
    assert.equal(record.status, "ready");
    assert.equal(record.discovered_tools.length, 0);
    assert.equal(ids("mcp_prompt_").length, 0);
    const listId = ids("mcp_resource_list_")[0]!;
    const first = await call(listId, {}, session.session_id);
    assert.equal(first.resources.length, 1);
    assert.equal(first.next_cursor, "1");
    assert.equal(first.resource_templates.length, 1);
    const second = await call(listId, { cursor: "1" }, session.session_id);
    assert.equal(second.resources[0].uri, "mem://b");
    assert.equal(second.resource_templates.length, 0, "templates are only listed on the first page");
    const last = await call(listId, { cursor: "2" }, session.session_id);
    assert.equal(last.next_cursor, null);
    const read = await call(ids("mcp_resource_read_")[0]!, { uri: "mem://a" }, session.session_id);
    const item = read.contents[0];
    assert.equal(item.spilled, true);
    assert.equal(item.text, undefined);
    assert.equal(item.preview.length, 1000);
    assert.ok(item.stdout_ref, "full content is referenced");
    assert.ok(JSON.stringify(read).length < 8 * 1024);
  } finally { await host.shutdown(); }
});
