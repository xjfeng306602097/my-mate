export interface PluginProcessOptions {
  pluginId: string;
  pluginDir: string;
  dataDir: string;
  entrypoint: string;
  manifest: Record<string, unknown>;
  grantedCapabilities: string[];
  requestTimeoutMs?: number;
  maxMessageBytes?: number;
  maxConcurrency?: number;
  maxCrashes?: number;
  backoffBaseMs?: number;
  /** Extra env names copied from the host; MY_MATE_* names must be listed here explicitly. */
  envAllowlist?: string[];
  hostHandlers?: Record<string, (params: Record<string, unknown>) => unknown>;
  audit?: (note: string) => void;
}

export type PluginProcessState = "idle" | "running" | "degraded" | "circuit_open";

export class PluginRpcError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const BASE_ENV = ["PATH", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "LANG", "TZ"];

export function permissionFlagName(flags: ReadonlySet<string> = process.allowedNodeEnvironmentFlags): string | null {
  if (flags.has("--permission")) return "--permission";
  if (flags.has("--experimental-permission")) return "--experimental-permission";
  return null;
}

/** Only a fixed base set plus an explicit allowlist; provider secrets and MY_MATE_* never pass implicitly. */
export function scrubbedPluginEnv(allow: string[] = []): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of [...BASE_ENV, ...allow]) {
    const v = process.env[name];
    if (typeof v === "string") env[name] = v;
  }
  return env;
}
