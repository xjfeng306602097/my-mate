import { randomBytes } from "node:crypto";
import {
  auth,
  discoverOAuthServerInfo,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { getMcpServerSecrets, removeMcpServerSecrets, setMcpServerSecrets } from "./mcp-secret-store.js";
import { createPinnedPublicFetch } from "./web-network.js";

const FLOW_TTL_MS = 10 * 60_000;
const OAUTH_SUFFIX = ".oauth";

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;
let fetchOverride: FetchLike | null = null;
/** Test seam: lets a loopback mock authorization server be reached. */
export function setMcpOAuthFetchForTests(fetchFn: FetchLike | null): void { fetchOverride = fetchFn; }

/** SSRF-safe fetch: every request resolves and pins its own public origin. */
const publicFetch: FetchLike = async (input, init) => {
  if (fetchOverride) return await fetchOverride(input, init);
  const pinned = await createPinnedPublicFetch(String(input));
  try {
    const response = await pinned.fetch(String(input), init);
    // Buffer the body before the pinned agent is closed.
    return new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers });
  } finally { await pinned.close().catch(() => undefined); }
};

interface PendingFlow {
  workspaceId: string;
  serverId: string;
  serverUrl: string;
  redirectUrl: string;
  verifier: string;
  expiresAt: number;
}
const flows = new Map<string, PendingFlow>();

function pruneFlows(now = Date.now()): void {
  for (const [state, flow] of flows) if (flow.expiresAt <= now) flows.delete(state);
}

const storeId = (serverId: string) => `${serverId}${OAUTH_SUFFIX}`;
function readSecret(workspaceId: string, serverId: string, name: string): unknown {
  const raw = getMcpServerSecrets(storeId(serverId), workspaceId)[name];
  if (!raw) return undefined;
  try { return JSON.parse(raw); } catch { return undefined; }
}
function writeSecret(workspaceId: string, serverId: string, name: string, value: unknown): void {
  const current = getMcpServerSecrets(storeId(serverId), workspaceId);
  setMcpServerSecrets({ serverId: storeId(serverId), workspaceId, secrets: { ...current, [name]: JSON.stringify(value) } });
}

export function hasMcpOAuthTokens(workspaceId: string, serverId: string): boolean {
  return Boolean((readSecret(workspaceId, serverId, "TOKENS") as OAuthTokens | undefined)?.access_token);
}

/** Provider used both for interactive authorization and for transport token refresh. */
export class McpOAuthProvider implements OAuthClientProvider {
  authorizationUrl: URL | null = null;
  state_: string | null = null;
  constructor(
    private readonly workspaceId: string,
    private readonly serverId: string,
    private readonly redirect: string,
    private readonly verifierRef: { value: string } = { value: "" },
  ) {}
  get redirectUrl(): string { return this.redirect; }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "My Mate",
      redirect_uris: [this.redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  state(): string { this.state_ = randomBytes(24).toString("base64url"); return this.state_; }
  clientInformation(): OAuthClientInformationMixed | undefined {
    return readSecret(this.workspaceId, this.serverId, "CLIENT_INFO") as OAuthClientInformationMixed | undefined;
  }
  saveClientInformation(info: OAuthClientInformationMixed): void { writeSecret(this.workspaceId, this.serverId, "CLIENT_INFO", info); }
  tokens(): OAuthTokens | undefined { return readSecret(this.workspaceId, this.serverId, "TOKENS") as OAuthTokens | undefined; }
  saveTokens(tokens: OAuthTokens): void {
    // Servers may omit refresh_token on refresh; keep the previous one.
    const previous = this.tokens();
    writeSecret(this.workspaceId, this.serverId, "TOKENS", { ...tokens, refresh_token: tokens.refresh_token ?? previous?.refresh_token });
  }
  redirectToAuthorization(url: URL): void { this.authorizationUrl = url; }
  saveCodeVerifier(verifier: string): void { this.verifierRef.value = verifier; }
  codeVerifier(): string { return this.verifierRef.value; }
}

/** Non-interactive provider for transports: refreshes silently, never opens a browser. */
export function mcpTransportAuthProvider(workspaceId: string, serverId: string): OAuthClientProvider | undefined {
  return hasMcpOAuthTokens(workspaceId, serverId)
    ? new McpOAuthProvider(workspaceId, serverId, "http://127.0.0.1/mcp/oauth/callback") : undefined;
}

export async function startMcpOAuth(input: {
  workspaceId: string; serverId: string; serverUrl: string; redirectUrl: string;
}): Promise<{ status: "authorized" } | { status: "authorization_required"; authorization_url: string; state: string; expires_in: number }> {
  pruneFlows();
  const verifierRef = { value: "" };
  const provider = new McpOAuthProvider(input.workspaceId, input.serverId, input.redirectUrl, verifierRef);
  const result = await auth(provider, { serverUrl: input.serverUrl, fetchFn: publicFetch as never });
  if (result === "AUTHORIZED") return { status: "authorized" };
  if (!provider.authorizationUrl || !provider.state_) throw new Error("Authorization server did not provide an authorization URL.");
  flows.set(provider.state_, { workspaceId: input.workspaceId, serverId: input.serverId, serverUrl: input.serverUrl,
    redirectUrl: input.redirectUrl, verifier: verifierRef.value, expiresAt: Date.now() + FLOW_TTL_MS });
  return { status: "authorization_required", authorization_url: provider.authorizationUrl.toString(), state: provider.state_, expires_in: FLOW_TTL_MS / 1000 };
}

/** Single-use: the state is consumed whether or not the exchange succeeds. */
export async function completeMcpOAuth(input: { state: string; code: string }): Promise<{ workspaceId: string; serverId: string }> {
  pruneFlows();
  const flow = flows.get(input.state);
  flows.delete(input.state);
  if (!flow) throw Object.assign(new Error("Authorization state is unknown, expired, or already used."), { code: "mcp_oauth_state_invalid" });
  const provider = new McpOAuthProvider(flow.workspaceId, flow.serverId, flow.redirectUrl, { value: flow.verifier });
  const result = await auth(provider, { serverUrl: flow.serverUrl, authorizationCode: input.code, fetchFn: publicFetch as never });
  if (result !== "AUTHORIZED") throw Object.assign(new Error("Authorization was not completed."), { code: "mcp_oauth_failed" });
  return { workspaceId: flow.workspaceId, serverId: flow.serverId };
}

/** Best-effort RFC 7009 revocation, then local credential removal. */
export async function revokeMcpOAuth(input: { workspaceId: string; serverId: string; serverUrl: string }): Promise<{ revoked_remote: boolean }> {
  const provider = new McpOAuthProvider(input.workspaceId, input.serverId, "http://127.0.0.1/mcp/oauth/callback");
  const tokens = provider.tokens();
  const client = provider.clientInformation();
  let remote = false;
  try {
    const info = await discoverOAuthServerInfo(input.serverUrl, { fetchFn: publicFetch as never });
    const metadata = info.authorizationServerMetadata as { revocation_endpoint?: string } | undefined;
    if (metadata?.revocation_endpoint && tokens && client) {
      for (const [token, hint] of [[tokens.refresh_token, "refresh_token"], [tokens.access_token, "access_token"]] as const) {
        if (!token) continue;
        const body = new URLSearchParams({ token, token_type_hint: hint, client_id: client.client_id });
        const response = await publicFetch(metadata.revocation_endpoint, { method: "POST", body,
          headers: { "content-type": "application/x-www-form-urlencoded" } });
        remote = remote || response.ok;
      }
    }
  } catch { /* local removal below is authoritative */ }
  removeMcpServerSecrets(storeId(input.serverId), input.workspaceId);
  return { revoked_remote: remote };
}
