import { lookup } from "node:dns/promises";

export interface RuntimeWorkerFirewallTarget {
  host: string;
  port: number;
  address: string;
  family: 4 | 6;
}

export type RuntimeWorkerFirewallResolver = (
  host: string,
) => Promise<Array<{ address: string; family: 4 | 6 }>>;

function isDockerDns(address: string): boolean {
  return address === "127.0.0.11" || address === "::ffff:127.0.0.11";
}

function endpoint(entry: string): { host: string; port: number } {
  const value = entry.trim();
  const match = value.match(/^(\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]{0,253}[a-z0-9])?):(\d+)$/iu);
  if (!match) {
    throw new Error(`Runtime Worker firewall allowlist entry must be an exact host:port: ${entry}`);
  }
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Runtime Worker firewall allowlist entry must use a valid TCP port: ${entry}`);
  }
  return { host: match[1].replace(/^\[|\]$/gu, "").toLowerCase(), port };
}

async function defaultResolver(host: string): Promise<Array<{ address: string; family: 4 | 6 }>> {
  const addresses = await lookup(host.replace(/^\[|\]$/gu, ""), { all: true, verbatim: true });
  return addresses.filter((address): address is { address: string; family: 4 | 6 } => (
    address.family === 4 || address.family === 6
  ));
}

/** Resolves every destination before the namespace exists, so it never needs DNS access. */
export async function resolveRuntimeWorkerFirewallTargets(input: {
  manager?: { host: string; port: number };
  allowlist: string[];
  resolveHost?: RuntimeWorkerFirewallResolver;
}): Promise<RuntimeWorkerFirewallTarget[]> {
  const endpoints = [...(input.manager ? [input.manager] : []), ...input.allowlist.map(endpoint)];
  const resolveHost = input.resolveHost || defaultResolver;
  const targets: RuntimeWorkerFirewallTarget[] = [];
  for (const destination of endpoints) {
    let addresses: Array<{ address: string; family: 4 | 6 }>;
    try {
      addresses = await resolveHost(destination.host);
    } catch {
      throw new Error(`Runtime Worker firewall could not resolve ${destination.host}; refusing to launch.`);
    }
    if (!addresses.length || addresses.some((address) => isDockerDns(address.address))) {
      throw new Error(`Runtime Worker firewall resolved an unsafe or empty address set for ${destination.host}; refusing to launch.`);
    }
    for (const address of addresses) {
      targets.push({ ...destination, ...address });
    }
  }
  return [...new Map(targets.map((target) => [
    `${target.host}|${target.family}|${target.address}|${target.port}`,
    target,
  ])).values()];
}

export function runtimeWorkerFirewallTargetsEnv(targets: RuntimeWorkerFirewallTarget[]): string {
  return [...new Set(targets.map((target) => `${target.family}|${target.address}|${target.port}`))].join(" ");
}

export function runtimeWorkerPinnedHosts(targets: RuntimeWorkerFirewallTarget[]): string {
  const lines = ["127.0.0.1 localhost", "::1 localhost ip6-localhost ip6-loopback"];
  for (const target of targets) {
    const line = `${target.address} ${target.host}`;
    if (!lines.includes(line)) lines.push(line);
  }
  return `${lines.join("\n")}\n`;
}
