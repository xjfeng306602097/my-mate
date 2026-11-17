import assert from "node:assert/strict";
import test from "node:test";
import {
  assertRuntimeWorkerNetworkPolicyLaunchable,
  buildRuntimeWorkerNetworkPolicy,
  managerEndpointFromUrl,
  parseRuntimeWorkerEgressAllowlist,
} from "../src/runtime-worker-network-policy.js";
import { resolveRuntimeWorkerFirewallTargets, runtimeWorkerPinnedHosts } from "../src/runtime-worker-firewall-keeper.js";

test("manager endpoint maps localhost to the Docker host gateway and infers the port", () => {
  assert.deepEqual(managerEndpointFromUrl("ws://127.0.0.1:4010"), {
    host: "host.docker.internal",
    port: 4010,
    endpoint: "host.docker.internal:4010",
  });
});

test("production workers fail closed on every connected Docker network without explicit egress acknowledgement", () => {
  assert.throws(
    () => buildRuntimeWorkerNetworkPolicy({ network: "bridge", managerUrl: "ws://manager.internal:4010", production: true }),
    /unrestricted egress/,
  );
  assert.throws(
    () => buildRuntimeWorkerNetworkPolicy({ network: "my-mate-runtime", managerUrl: "ws://manager.internal:4010", production: true }),
    /unrestricted egress/,
  );
});

test("connected worker networks are accurately labeled as unrestricted", () => {
  assert.deepEqual(
    buildRuntimeWorkerNetworkPolicy({
      network: "my-mate-runtime",
      managerUrl: "ws://manager.internal:4010",
      production: true,
      allowUnrestrictedEgress: true,
      unrestrictedReason: "operator-approved integration test",
    }),
    {
      network: "my-mate-runtime",
      mode: "unrestricted",
      enforcement: "operator_acknowledged",
      egressAllowlist: [],
      proxyUrl: null,
      proxyPolicyId: null,
      proxyAuthSecretRef: null,
      unrestrictedReason: "operator-approved integration test",
      managerHost: "manager.internal",
      managerPort: 4010,
    },
  );
});

test("configured production proxy allowlist is normalized into an enforced worker policy", () => {
  assert.deepEqual(parseRuntimeWorkerEgressAllowlist("https://api.example.test:8443,https://api.example.test:443,http://http.example.test:80,api.example.test"), [
    "api.example.test",
    "api.example.test:443",
    "api.example.test:8443",
    "http.example.test:80",
  ]);
  assert.deepEqual(
    buildRuntimeWorkerNetworkPolicy({
      network: "my-mate-runtime",
      managerUrl: "ws://manager.internal:4010",
      production: true,
      egressMode: "proxy_allowlist",
      egressAllowlist: ["api.example.test:443"],
      egressProxyUrl: "https://egress-proxy.internal:8443",
      egressProxyPolicyId: "policy-integration-test",
      egressProxyAuthSecretRef: "secret://runtime-worker-egress",
    }),
    {
      network: "my-mate-runtime",
      mode: "proxy_allowlist",
      enforcement: "authenticated_proxy",
      egressAllowlist: ["api.example.test:443"],
      proxyUrl: "https://egress-proxy.internal:8443",
      proxyPolicyId: "policy-integration-test",
      proxyAuthSecretRef: "secret://runtime-worker-egress",
      unrestrictedReason: null,
      managerHost: "manager.internal",
      managerPort: 4010,
    },
  );
});

test("proxy allowlist cannot launch without a real externally enforced Docker route", () => {
  const policy = buildRuntimeWorkerNetworkPolicy({
    network: "my-mate-runtime",
    managerUrl: "ws://manager.internal:4010",
    egressMode: "proxy_allowlist",
    egressAllowlist: ["api.example.test:443"],
    egressProxyUrl: "https://egress-proxy.internal:8443",
    egressProxyPolicyId: "policy-test",
    egressProxyAuthSecretRef: "secret://proxy",
  });
  assert.throws(() => assertRuntimeWorkerNetworkPolicyLaunchable(policy), (error: unknown) => (
    (error as { code?: string }).code === "runtime_worker_proxy_boundary_unavailable"
  ));
});

test("firewall allowlist is admitted in production only with a manager and destinations", () => {
  assert.deepEqual(
    buildRuntimeWorkerNetworkPolicy({
      network: "my-mate-runtime",
      managerUrl: "wss://manager.example.test:8443",
      production: true,
      egressMode: "firewall_allowlist",
      egressAllowlist: ["api.example.test:443"],
    }),
    {
      network: "my-mate-runtime",
      mode: "firewall_allowlist",
      enforcement: "network_namespace_firewall",
      egressAllowlist: ["api.example.test:443"],
      proxyUrl: null,
      proxyPolicyId: null,
      proxyAuthSecretRef: null,
      unrestrictedReason: null,
      managerHost: "manager.example.test",
      managerPort: 8443,
    },
  );
});

test("firewall resolution pins only numeric addresses and refuses Docker DNS", async () => {
  const targets = await resolveRuntimeWorkerFirewallTargets({
    manager: { host: "manager.example.test", port: 4010 },
    allowlist: ["api.example.test:443", "alias.example.test:443"],
    resolveHost: async (host) => host === "manager.example.test"
      ? [{ address: "192.0.2.10", family: 4 }]
      : [{ address: "2001:db8::10", family: 6 }, { address: "192.0.2.20", family: 4 }],
  });
  assert.deepEqual(targets.map((target) => `${target.family}|${target.address}|${target.port}`), [
    "4|192.0.2.10|4010",
    "6|2001:db8::10|443",
    "4|192.0.2.20|443",
    "6|2001:db8::10|443",
    "4|192.0.2.20|443",
  ]);
  const hosts = runtimeWorkerPinnedHosts(targets);
  assert.match(hosts, /2001:db8::10 api\.example\.test/);
  assert.match(hosts, /2001:db8::10 alias\.example\.test/);
  await assert.rejects(
    resolveRuntimeWorkerFirewallTargets({
      manager: { host: "manager.example.test", port: 4010 },
      allowlist: ["api.example.test:443"],
      resolveHost: async () => [{ address: "127.0.0.11", family: 4 }],
    }),
    /unsafe or empty address set/,
  );
  await assert.rejects(
    resolveRuntimeWorkerFirewallTargets({
      manager: { host: "manager.example.test", port: 4010 },
      allowlist: ["api.example.test:443"],
      resolveHost: async () => { throw new Error("DNS unavailable"); },
    }),
    /could not resolve/,
  );
  await assert.rejects(
    resolveRuntimeWorkerFirewallTargets({
      manager: { host: "manager.example.test", port: 4010 },
      allowlist: ["api.example.test"],
      resolveHost: async () => [{ address: "192.0.2.10", family: 4 }],
    }),
    /exact host:port/,
  );
});

test("IPv6 manager endpoints resolve without URL brackets", async () => {
  assert.deepEqual(managerEndpointFromUrl("ws://[2001:db8::7]:4010"), {
    host: "2001:db8::7",
    port: 4010,
    endpoint: "[2001:db8::7]:4010",
  });
  const resolvedHosts: string[] = [];
  await resolveRuntimeWorkerFirewallTargets({
    manager: { host: "2001:db8::7", port: 4010 },
    allowlist: ["api.example.test:443"],
    resolveHost: async (host) => {
      resolvedHosts.push(host);
      return [{ address: "2001:db8::7", family: 6 }];
    },
  });
  assert.deepEqual(resolvedHosts, ["2001:db8::7", "api.example.test"]);
});

test("network none cannot be used when the worker needs a Manager WebSocket", () => {
  assert.throws(
    () => buildRuntimeWorkerNetworkPolicy({ network: "none", managerUrl: "ws://manager.internal:4010" }),
    /network=none cannot reach/,
  );
});
