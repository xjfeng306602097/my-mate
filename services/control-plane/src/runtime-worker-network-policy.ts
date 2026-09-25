export interface RuntimeWorkerNetworkPolicy {
  network: string;
  /**
   * `allowlist` is retained only as a development compatibility mode. It is
   * an application fetch guard, not a network boundary. Production admission
   * must use `firewall_allowlist`, `proxy_allowlist`, or audited unrestricted egress.
   */
  mode: "none" | "unrestricted" | "allowlist" | "firewall_allowlist" | "proxy_allowlist";
  enforcement: "network_none" | "application_guard_only" | "network_namespace_firewall" | "authenticated_proxy" | "operator_acknowledged";
  /** Exact host or host:port entries enforced by a firewall/proxy, or guarded by the worker in compatibility mode. */
  egressAllowlist: string[];
  proxyUrl: string | null;
  proxyPolicyId: string | null;
  proxyAuthSecretRef: string | null;
  unrestrictedReason: string | null;
  managerHost: string | null;
  managerPort: number | null;
}

/**
 * Docker cannot enforce a destination allowlist from a proxy URL alone:
 * arbitrary child processes can bypass HTTP environment variables. Until a
 * deployment supplies an audited proxy/CNI route, refuse to launch rather
 * than presenting metadata as a security boundary.
 */
export function assertRuntimeWorkerNetworkPolicyLaunchable(policy: RuntimeWorkerNetworkPolicy): void {
  if (policy.mode === "proxy_allowlist") {
    throw Object.assign(
      new Error("Runtime Worker proxy_allowlist requires an externally enforced proxy network; this provisioner cannot claim that boundary."),
      { code: "runtime_worker_proxy_boundary_unavailable" },
    );
  }
  if (policy.mode === "firewall_allowlist" && (!policy.managerHost || !policy.managerPort || !policy.egressAllowlist.length)) {
    throw new Error("firewall_allowlist requires a Manager endpoint and a non-empty destination allowlist.");
  }
}

const NETWORK_NAME = /^(?:none|bridge|[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62})$/u;
const HOST_NAME = /^(?:\[[0-9a-f:]+\]|[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,253}[a-zA-Z0-9])?)$/u;

function normalizeHost(host: string): string {
  const value = host.trim().toLowerCase();
  if (!HOST_NAME.test(value)) throw new Error(`Invalid runtime worker egress host: ${host}`);
  return value;
}

function normalizeAllowlistEntry(entry: string): string {
  const value = entry.trim();
  if (!value) throw new Error("Runtime worker egress allowlist entries cannot be empty.");
  const url = value.includes("://") ? new URL(value) : new URL(`http://${value}`);
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error(`Runtime worker egress allowlist entry must use HTTP(S): ${entry}`);
  }
  const host = normalizeHost(url.hostname);
  const authority = value.includes("://") ? value.slice(value.indexOf("://") + 3).split(/[/?#]/u)[0] : value.split(/[/?#]/u)[0];
  const explicitPort = authority.startsWith("[")
    ? authority.match(/^\[[0-9a-f:]+\]:(\d+)$/iu)?.[1] || ""
    : authority.match(/^[^:@]+:(\d+)$/u)?.[1] || "";
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error(`Runtime worker egress allowlist entry must contain only a host and optional port: ${entry}`);
  }
  return explicitPort ? `${host}:${Number(explicitPort)}` : host;
}

export function parseRuntimeWorkerEgressAllowlist(value: string | string[] | null | undefined): string[] {
  const entries = Array.isArray(value) ? value : String(value || "").split(",");
  return [...new Set(entries.map((entry) => entry.trim()).filter(Boolean).map(normalizeAllowlistEntry))].sort();
}

export function managerEndpointFromUrl(managerUrl: string | null | undefined): {
  host: string;
  port: number;
  endpoint: string;
} | null {
  if (!managerUrl) return null;
  const url = new URL(managerUrl);
  const host = normalizeHost(url.hostname === "localhost" || url.hostname === "127.0.0.1" ? "host.docker.internal" : url.hostname).replace(/^\[|\]$/gu, "");
  const port = Number(url.port || (url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Runtime worker manager URL must use a valid TCP port.");
  return { host, port, endpoint: host.includes(":") ? `[${host}]:${port}` : `${host}:${port}` };
}

export function buildRuntimeWorkerNetworkPolicy(input: {
  network: string;
  managerUrl?: string | null;
  production?: boolean;
  allowUnrestrictedEgress?: boolean;
  egressAllowlist?: string | string[] | null;
  egressMode?: string | null;
  egressProxyUrl?: string | null;
  egressProxyPolicyId?: string | null;
  egressProxyAuthSecretRef?: string | null;
  unrestrictedReason?: string | null;
}): RuntimeWorkerNetworkPolicy {
  const network = input.network.trim() || "bridge";
  if (!NETWORK_NAME.test(network)) {
    throw new Error("Runtime worker network must be none, bridge, or a Docker network name.");
  }
  const manager = managerEndpointFromUrl(input.managerUrl);
  if (network === "none" && manager) {
    throw new Error("Runtime worker network=none cannot reach the Manager WebSocket.");
  }
  const egressAllowlist = parseRuntimeWorkerEgressAllowlist(input.egressAllowlist);
  const requestedMode = String(input.egressMode || "").trim().toLowerCase();
  const mode = requestedMode || (network === "none" ? "none" : egressAllowlist.length ? "allowlist" : "unrestricted");
  if (!["none", "allowlist", "firewall_allowlist", "proxy_allowlist", "unrestricted"].includes(mode)) {
    throw new Error(`Invalid runtime worker egress mode: ${mode || "(empty)"}.`);
  }
  if (mode === "none" && network !== "none") {
    throw new Error("Runtime Worker egress mode=none requires Docker network=none.");
  }
  if (mode === "firewall_allowlist" && (!manager || !egressAllowlist.length)) {
    throw new Error("firewall_allowlist requires a Manager endpoint and a non-empty destination allowlist.");
  }
  const proxyUrl = String(input.egressProxyUrl || "").trim();
  const proxyPolicyId = String(input.egressProxyPolicyId || "").trim();
  const proxyAuthSecretRef = String(input.egressProxyAuthSecretRef || "").trim();
  if (mode === "proxy_allowlist") {
    if (!proxyUrl || !proxyPolicyId || !proxyAuthSecretRef) {
      throw new Error("proxy_allowlist requires proxy URL, policy ID, and auth secret reference.");
    }
    const parsedProxy = new URL(proxyUrl);
    if (!(parsedProxy.protocol === "http:" || parsedProxy.protocol === "https:")) {
      throw new Error("Runtime Worker egress proxy URL must use HTTP(S).");
    }
    if (!egressAllowlist.length) {
      throw new Error("proxy_allowlist requires a non-empty destination allowlist.");
    }
  }
  const unrestrictedReason = String(input.unrestrictedReason || "").trim();
  if (mode === "unrestricted" && input.production === true && (!input.allowUnrestrictedEgress || !unrestrictedReason)) {
    throw new Error("Production Runtime Worker unrestricted egress requires explicit acknowledgement and a non-empty audit reason.");
  }
  if (input.production === true && mode === "allowlist") {
    throw new Error("Production Runtime Worker fetch allowlist is application-scoped only; configure firewall_allowlist or explicitly acknowledge unrestricted egress with an audit reason.");
  }
  if (input.production === true && mode !== "none" && mode !== "firewall_allowlist" && mode !== "proxy_allowlist" && mode !== "unrestricted") {
    throw new Error("Unsupported production Runtime Worker egress mode.");
  }
  return {
    network,
    mode: mode as RuntimeWorkerNetworkPolicy["mode"],
    enforcement:
      mode === "none" ? "network_none" :
        mode === "proxy_allowlist" ? "authenticated_proxy" :
          mode === "allowlist" ? "application_guard_only" :
            mode === "firewall_allowlist" ? "network_namespace_firewall" : "operator_acknowledged",
    egressAllowlist,
    proxyUrl: mode === "proxy_allowlist" ? proxyUrl : null,
    proxyPolicyId: mode === "proxy_allowlist" ? proxyPolicyId : null,
    proxyAuthSecretRef: mode === "proxy_allowlist" ? proxyAuthSecretRef : null,
    unrestrictedReason: mode === "unrestricted" ? unrestrictedReason || null : null,
    managerHost: manager?.host || null,
    managerPort: manager?.port || null,
  };
}
