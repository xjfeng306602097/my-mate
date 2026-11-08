export type ExecutionNetwork = "none" | "public_unrestricted" | "firewall_allowlist";
export type ExecutionWorkspaceAccess = "readonly" | "scoped_write";

export interface ExecutionPermissionContract {
  network: {
    effective: ExecutionNetwork;
    dockerNetwork: string;
    enforcement: "network_none" | "docker_network_unrestricted" | "network_namespace_firewall";
    egressAllowlist: string[];
  };
  filesystem: {
    rootReadOnly: true;
    workspaceAccess: ExecutionWorkspaceAccess;
    temporaryFilesystem: string;
    cacheWritable: boolean;
    nativeSandbox: "docker" | "landlock";
  };
  capabilities: { dropAll: true; noNewPrivileges: true };
  resources: { memory: string; cpus: string; pids: string };
}

export function buildExecutionPermissionContract(input: {
  network: "none" | "public" | "firewall_allowlist";
  dockerNetwork?: string;
  firewallReady?: boolean;
  egressAllowlist?: string[];
  production?: boolean;
  allowUnrestrictedEgress?: boolean;
  unrestrictedReason?: string;
  workspaceAccess: ExecutionWorkspaceAccess;
  temporaryFilesystem: string;
  cacheWritable?: boolean;
  nativeSandbox?: "docker" | "landlock";
  resources: { memory: string; cpus: string; pids: string };
}): ExecutionPermissionContract {
  // Public access can be granted through a confirmed allowlist namespace.
  if (input.network === "public" && input.firewallReady) return buildExecutionPermissionContract({ ...input, network: "firewall_allowlist" });
  const egressAllowlist = [...new Set(input.egressAllowlist || [])].sort();
  if (input.network === "firewall_allowlist" && (!input.firewallReady || !egressAllowlist.length)) {
    throw new Error("firewall_allowlist requires confirmed firewall rules and a non-empty destination allowlist.");
  }
  if (input.network === "firewall_allowlist" && !/^container:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/u.test(input.dockerNetwork || "")) {
    throw new Error("firewall_allowlist requires the Worker's Docker network namespace to be shared with its confirmed firewall keeper.");
  }
  if (input.network === "public" && input.production === true && (!input.allowUnrestrictedEgress || !input.unrestrictedReason?.trim())) {
    throw Object.assign(
      new Error("Production unrestricted egress requires explicit operator acknowledgement and a non-empty audit reason."),
      { code: "unrestricted_egress_not_authorized" },
    );
  }
  const effective = input.network === "none" ? "none" : input.network === "public" ? "public_unrestricted" : "firewall_allowlist";
  return {
    network: {
      effective,
      dockerNetwork: input.network === "none" ? "none" : input.dockerNetwork || "bridge",
      enforcement: effective === "none" ? "network_none" : effective === "firewall_allowlist" ? "network_namespace_firewall" : "docker_network_unrestricted",
      egressAllowlist: effective === "firewall_allowlist" ? egressAllowlist : [],
    },
    filesystem: { rootReadOnly: true, workspaceAccess: input.workspaceAccess, temporaryFilesystem: input.temporaryFilesystem, cacheWritable: input.cacheWritable === true, nativeSandbox: input.nativeSandbox || "docker" },
    capabilities: { dropAll: true, noNewPrivileges: true },
    resources: input.resources,
  };
}

export function dockerExecutionSecurityArgs(contract: ExecutionPermissionContract): string[] {
  return [
    "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", contract.resources.memory, "--cpus", contract.resources.cpus, "--pids-limit", contract.resources.pids,
    "--tmpfs", contract.filesystem.temporaryFilesystem, "--network", contract.network.dockerNetwork,
  ];
}
