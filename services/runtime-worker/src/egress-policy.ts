type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

let restoreInstalledFetch: (() => void) | null = null;

function isProduction(environment: NodeJS.ProcessEnv): boolean {
  return String(environment.NODE_ENV || "").trim().toLowerCase() === "production";
}

function parseEntry(entry: string): { host: string; port: number | null } {
  const value = entry.trim();
  const url = new URL(value.includes("://") ? value : `http://${value}`);
  if (!["http:", "https:"].includes(url.protocol) || url.pathname !== "/" || url.search || url.hash) {
    throw new Error(`Invalid runtime worker egress allowlist entry: ${entry}`);
  }
  return {
    host: url.hostname.toLowerCase(),
    port: url.port ? Number(url.port) : null,
  };
}

function allowed(url: URL, entries: Array<{ host: string; port: number | null }>): boolean {
  if (!["http:", "https:"].includes(url.protocol)) return false;
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  return entries.some((entry) => entry.host === url.hostname.toLowerCase() && (entry.port === null || entry.port === port));
}

function deniedFetch(input: FetchInput): Promise<Response> {
  const rawUrl = typeof input === "string" || input instanceof URL ? String(input) : input.url;
  const url = new URL(rawUrl);
  return Promise.reject(Object.assign(
    new Error(`Runtime Worker egress denied for ${url.hostname}:${url.port || (url.protocol === "https:" ? 443 : 80)}.`),
    { code: "runtime_worker_egress_denied" },
  ));
}

/**
 * Enforces the configured application-level egress policy for SDK/fetch calls.
 * Docker networking remains an operator-level control; this guard is not a
 * claim that arbitrary child-process traffic can be filtered by Node.
 */
export function installRuntimeWorkerEgressPolicy(environment: NodeJS.ProcessEnv = process.env): void {
  restoreInstalledFetch?.();
  restoreInstalledFetch = null;
  const originalFetch = globalThis.fetch;
  const mode = String(environment.MY_MATE_RUNTIME_WORKER_EGRESS_MODE || "unrestricted").trim().toLowerCase();
  if (mode !== "allowlist" && mode !== "firewall_allowlist" && mode !== "none" && mode !== "unrestricted") {
    throw new Error(`Invalid runtime worker egress mode: ${mode || "(empty)"}.`);
  }
  if (mode !== "allowlist" && mode !== "firewall_allowlist") {
    if (mode === "none") {
      globalThis.fetch = deniedFetch as typeof fetch;
      restoreInstalledFetch = () => {
        globalThis.fetch = originalFetch;
      };
      return;
    }
    if (isProduction(environment) && environment.MY_MATE_RUNTIME_WORKER_ALLOW_UNRESTRICTED_EGRESS !== "1") {
      throw new Error(
        "Production Runtime Worker unrestricted egress requires MY_MATE_RUNTIME_WORKER_ALLOW_UNRESTRICTED_EGRESS=1.",
      );
    }
    return;
  }
  const entries = String(environment.MY_MATE_RUNTIME_WORKER_EGRESS_ALLOWLIST || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map(parseEntry);
  if (!entries.length) {
    throw new Error("Runtime Worker allowlist mode requires MY_MATE_RUNTIME_WORKER_EGRESS_ALLOWLIST.");
  }
  const guardedFetch = async (input: FetchInput, init?: FetchInit): Promise<Response> => {
    const rawUrl = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    const url = new URL(rawUrl);
    if (!allowed(url, entries)) {
      throw Object.assign(new Error(`Runtime Worker egress denied for ${url.hostname}:${url.port || (url.protocol === "https:" ? 443 : 80)}.`), {
        code: "runtime_worker_egress_denied",
      });
    }
    return originalFetch(input, init);
  };
  globalThis.fetch = guardedFetch;
  restoreInstalledFetch = () => {
    globalThis.fetch = originalFetch;
  };
}
