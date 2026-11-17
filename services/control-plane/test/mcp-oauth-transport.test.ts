import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpOAuthProvider, mcpTransportAuthProvider } from "../src/mcp-oauth.js";
import { removeMcpServerSecrets } from "../src/mcp-secret-store.js";
import { resetTestRoot } from "./helpers.js";

process.env.MY_MATE_MCP_SECRET_KEY ||= "k".repeat(40);

test("Streamable HTTP transport refreshes on 401 and stops sending tokens after revoke", async () => {
  resetTestRoot();
  const authHeaders: Array<string | undefined> = [];
  let refreshes = 0;
  const server = http.createServer((req, res) => {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = new URL(req.url || "/", origin);
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const json = (o: unknown, s = 200) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return json({}, 404);
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"] });
      }
      if (url.pathname === "/token") {
        const form = new URLSearchParams(raw);
        if (form.get("grant_type") !== "refresh_token" || form.get("refresh_token") !== "r1") return json({ error: "invalid_grant" }, 400);
        refreshes += 1;
        return json({ access_token: "fresh", token_type: "Bearer", expires_in: 3600 });
      }
      if (url.pathname !== "/mcp") return json({}, 404);
      authHeaders.push(req.headers.authorization);
      if (req.headers.authorization !== "Bearer fresh") { res.writeHead(401, { "www-authenticate": 'Bearer error="invalid_token"' }); return res.end(); }
      if (req.method !== "POST") { res.writeHead(405); return res.end(); }
      const message = JSON.parse(raw) as { id?: number; method: string };
      if (message.id === undefined) { res.writeHead(202); return res.end(); }
      const result = message.method === "initialize"
        ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "oauth-mock", version: "1.0.0" } }
        : { content: [{ type: "text", text: "pong" }] };
      return json({ jsonrpc: "2.0", id: message.id, result });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const plainFetch = ((i: string | URL, n?: RequestInit) => fetch(i, n)) as never;
  try {
    const seed = new McpOAuthProvider("default", "oa-t", "http://127.0.0.1:9/cb");
    seed.saveClientInformation({ client_id: "cid", redirect_uris: [] } as never);
    seed.saveTokens({ access_token: "expired", token_type: "Bearer", refresh_token: "r1" });

    const client = new Client({ name: "t", version: "1" }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(base), { authProvider: mcpTransportAuthProvider("default", "oa-t"), fetch: plainFetch }));
    const result = await client.callTool({ name: "ping", arguments: {} });
    assert.equal((result.content as Array<{ text: string }>)[0]!.text, "pong");
    assert.equal(refreshes, 1);
    assert.ok(authHeaders.includes("Bearer expired"), "first attempt used the stale token");
    assert.equal(authHeaders.at(-1), "Bearer fresh");
    assert.equal(seed.tokens()?.refresh_token, "r1", "refresh token retained");
    await client.close();

    // Revoked connector: no provider is built, so no Authorization header is sent.
    removeMcpServerSecrets("oa-t.oauth", "default");
    assert.equal(mcpTransportAuthProvider("default", "oa-t"), undefined);
    authHeaders.length = 0;
    const anon = new Client({ name: "t", version: "1" }, { capabilities: {} });
    await assert.rejects(anon.connect(new StreamableHTTPClientTransport(new URL(base), { authProvider: mcpTransportAuthProvider("default", "oa-t"), fetch: plainFetch })));
    assert.ok(authHeaders.length > 0 && authHeaders.every((h) => h === undefined));
  } finally { await new Promise((r) => server.close(r)); }
});
