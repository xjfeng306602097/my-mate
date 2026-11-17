import assert from "node:assert/strict";
import test from "node:test";
import { buildExecutionPermissionContract, dockerExecutionSecurityArgs } from "../src/execution-permission-contract.js";

test("execution contracts report only enforceable network boundaries", () => {
  const offline = buildExecutionPermissionContract({
    network: "none", workspaceAccess: "readonly", temporaryFilesystem: "/tmp:rw,noexec,nosuid,size=128m",
    resources: { memory: "512m", cpus: "1", pids: "128" },
  });
  assert.equal(offline.network.effective, "none");
  assert.deepEqual(dockerExecutionSecurityArgs(offline), [
    "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", "512m", "--cpus", "1", "--pids-limit", "128",
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=128m", "--network", "none",
  ]);

  const publicNetwork = buildExecutionPermissionContract({
    network: "public", workspaceAccess: "scoped_write", temporaryFilesystem: "/tmp:rw,noexec,nosuid,size=512m",
    cacheWritable: true, resources: { memory: "2g", cpus: "2", pids: "512" },
  });
  assert.equal(publicNetwork.network.effective, "public_unrestricted");
  assert.equal(publicNetwork.network.enforcement, "docker_network_unrestricted");
  assert.equal(publicNetwork.network.dockerNetwork, "bridge");
});

test("firewall contracts fail closed before a keeper has confirmed rules", () => {
  assert.throws(
    () => buildExecutionPermissionContract({
      network: "firewall_allowlist", workspaceAccess: "scoped_write", temporaryFilesystem: "/tmp:rw,noexec,nosuid,size=512m",
      resources: { memory: "2g", cpus: "2", pids: "256" }, egressAllowlist: ["api.example.test:443"],
    }),
    /confirmed firewall rules/u,
  );
  assert.throws(
    () => buildExecutionPermissionContract({
      network: "firewall_allowlist", firewallReady: true, workspaceAccess: "scoped_write", temporaryFilesystem: "/tmp:rw,noexec,nosuid,size=512m",
      resources: { memory: "2g", cpus: "2", pids: "256" },
    }),
    /non-empty destination allowlist/u,
  );
  assert.throws(
    () => buildExecutionPermissionContract({
      network: "firewall_allowlist", firewallReady: true, workspaceAccess: "scoped_write", temporaryFilesystem: "/tmp:rw,noexec,nosuid,size=512m",
      resources: { memory: "2g", cpus: "2", pids: "256" }, egressAllowlist: ["api.example.test:443"],
    }),
    /network namespace/u,
  );
  const enforced = buildExecutionPermissionContract({
    network: "firewall_allowlist", firewallReady: true, dockerNetwork: "container:egress-keeper", workspaceAccess: "scoped_write",
    temporaryFilesystem: "/tmp:rw,noexec,nosuid,size=512m", resources: { memory: "2g", cpus: "2", pids: "256" },
    egressAllowlist: ["api.example.test:443"],
  });
  assert.equal(enforced.network.enforcement, "network_namespace_firewall");
});

test("production public execution requires an audited unrestricted egress acknowledgement", () => {
  const base = {
    network: "public" as const,
    production: true,
    workspaceAccess: "scoped_write" as const,
    temporaryFilesystem: "/tmp:rw,noexec,nosuid,size=512m",
    resources: { memory: "2g", cpus: "2", pids: "256" },
  };
  assert.throws(
    () => buildExecutionPermissionContract(base),
    (error: Error & { code?: string }) => error.code === "unrestricted_egress_not_authorized",
  );
  const acknowledged = buildExecutionPermissionContract({
    ...base,
    allowUnrestrictedEgress: true,
    unrestrictedReason: "approved integration endpoint access",
  });
  assert.equal(acknowledged.network.effective, "public_unrestricted");
  assert.equal(acknowledged.network.enforcement, "docker_network_unrestricted");
});
