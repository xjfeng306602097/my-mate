import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { completeMcpOAuth, hasMcpOAuthTokens, McpOAuthProvider, revokeMcpOAuth, setMcpOAuthFetchForTests, startMcpOAuth } from "../src/mcp-oauth.js";
import { getMcpServerSecrets } from "../src/mcp-secret-store.js";
import { resetTestRoot } from "./helpers.js";

process.env.MY_MATE_MCP_SECRET_KEY ||= "k".repeat(40);

function mockAuthServer() {
  const seen = { challenge: "", registered: 0, revoked: [] as string[], codes: new Set<string>(), refreshes: 0 };
  const server = http.createServer((req, res) => {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = new URL(req.url || "/", origin);
    let body = "";
    req.on("data", (c) => body += c);
    req.on("end", () => {
      const json = (obj: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return json({}, 404);
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`, revocation_endpoint: `${origin}/revoke`,
          response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], grant_types_supported: ["authorization_code", "refresh_token"] });
      }
      if (url.pathname === "/register") { seen.registered += 1; return json({ client_id: "cid", redirect_uris: [] }, 201); }
      if (url.pathname === "/token") {
        const form = new URLSearchParams(body);
        if (form.get("grant_type") === "refresh_token") { seen.refreshes += 1; return json({ access_token: "access-2", token_type: "Bearer", refresh_token: "refresh-1" }); }
        const verifier = form.get("code_verifier") || "";
        const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
        if (!seen.codes.has(form.get("code") || "") || challenge !== seen.challenge) return json({ error: "invalid_grant" }, 400);
        return json({ access_token: "access-1", token_type: "Bearer", refresh_token: "refresh-1", expires_in: 3600 });
      }
      if (url.pathname === "/revoke") { seen.revoked.push(new URLSearchParams(body).get("token_type_hint") || ""); return json({}); }
      return json({}, 404);
    });
  });
  return { server, seen };
}

test("MCP OAuth: PKCE code flow, single-use state, refresh, revoke, no secret leakage", async () => {
  resetTestRoot();
  const { server, seen } = mockAuthServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  setMcpOAuthFetchForTests((input, init) => fetch(input, init));
  const logs: string[] = [];
  const orig = console.log; console.log = (...a) => { logs.push(a.join(" ")); };
  try {
    const started = await startMcpOAuth({ workspaceId: "default", serverId: "oa", serverUrl: `${origin}/mcp`, redirectUrl: "http://127.0.0.1:9/mcp/oauth/callback" });
    assert.equal(started.status, "authorization_required");
    if (started.status !== "authorization_required") return;
    const authUrl = new URL(started.authorization_url);
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authUrl.searchParams.get("state"), started.state);
    seen.challenge = authUrl.searchParams.get("code_challenge")!;
    seen.codes.add("good-code");
    await assert.rejects(completeMcpOAuth({ state: "bogus", code: "good-code" }), /state/);
    await completeMcpOAuth({ state: started.state, code: "good-code" });
    assert.equal(hasMcpOAuthTokens("default", "oa"), true);
    await assert.rejects(completeMcpOAuth({ state: started.state, code: "good-code" }), /already used|unknown/);
    // A 401 makes the transport call auth(): the stored refresh token is exchanged without user interaction.
    const refresher = new McpOAuthProvider("default", "oa", "http://127.0.0.1:9/x");
    assert.equal(await auth(refresher, { serverUrl: `${origin}/mcp`, fetchFn: ((i: string | URL, n?: RequestInit) => fetch(i, n)) as never }), "AUTHORIZED");
    assert.equal(seen.refreshes, 1);
    assert.equal(refresher.tokens()?.access_token, "access-2");
    // Refresh keeps the stored refresh token.
    const provider = new McpOAuthProvider("default", "oa", "http://127.0.0.1:9/x");
    provider.saveTokens({ access_token: "access-2", token_type: "Bearer" });
    assert.equal(provider.tokens()?.refresh_token, "refresh-1");
    // Tokens are encrypted at rest under a separate store id, never under the server's own secrets.
    assert.deepEqual(getMcpServerSecrets("oa", "default"), {});
    const revoked = await revokeMcpOAuth({ workspaceId: "default", serverId: "oa", serverUrl: `${origin}/mcp` });
    assert.equal(revoked.revoked_remote, true);
    assert.deepEqual(seen.revoked.sort(), ["access_token", "refresh_token"]);
    assert.equal(hasMcpOAuthTokens("default", "oa"), false);
    assert.ok(!logs.join("\n").includes("access-1"));
  } finally { console.log = orig; setMcpOAuthFetchForTests(null); await new Promise((r) => server.close(r)); }
});

test("MCP OAuth state expires after ten minutes", async () => {
  resetTestRoot();
  const { server } = mockAuthServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  setMcpOAuthFetchForTests((input, init) => fetch(input, init));
  const realNow = Date.now;
  try {
    const started = await startMcpOAuth({ workspaceId: "default", serverId: "oa2", serverUrl: `${origin}/mcp`, redirectUrl: "http://127.0.0.1:9/cb" });
    assert.equal(started.status, "authorization_required");
    if (started.status !== "authorization_required") return;
    Date.now = () => realNow() + 11 * 60_000;
    await assert.rejects(completeMcpOAuth({ state: started.state, code: "x" }), /expired|unknown/);
  } finally { Date.now = realNow; setMcpOAuthFetchForTests(null); await new Promise((r) => server.close(r)); }
});
