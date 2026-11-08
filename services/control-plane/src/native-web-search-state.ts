import path from "node:path";
import { createHash } from "node:crypto";
import { DATA_DIR } from "./config.js";
import { getJsonStorageBackend, runJsonStorageTransaction } from "./storage-backend.js";
import { providerModelConfigurationRevision } from "./provider-connection-store.js";
import type { ProviderConnectionRecord } from "./types.js";

interface SearchRoute {
  connection: ProviderConnectionRecord;
  model: string;
  apiKey: string;
}
interface Cooldown { until: number; reason: "unsupported" | "missing_evidence"; probe_owner?: string; probe_until?: number }

function statePath(route: SearchRoute): string {
  // Credentials affect search support too. Only the combined digest is stored.
  const key = createHash("sha256").update(JSON.stringify([
    "responses-search-v1", providerModelConfigurationRevision(route.connection, route.model), route.apiKey,
  ])).digest("hex");
  return path.join(DATA_DIR, "native-web-search-state", `${key}.json`);
}

export function nativeWebSearchRouteAvailable(route: SearchRoute, owner: string, now = Date.now()): boolean {
  const file = statePath(route);
  if (!getJsonStorageBackend().exists(file)) return true;
  return runJsonStorageTransaction(() => {
    const storage = getJsonStorageBackend();
    if (!storage.exists(file)) return true;
    const state = storage.readJson<Cooldown>(file);
    if (state.until > now) return false;
    if (state.probe_until && state.probe_until > now && state.probe_owner !== owner) return false;
    // ponytail: legacy file-json has one Control Plane writer (data-dir lease);
    // SQLite transactions serialize recovery claims across writers.
    storage.writeJson(file, { ...state, probe_owner: owner, probe_until: now + 120_000 });
    return true;
  });
}

export function recordNativeWebSearchDowngrade(route: SearchRoute, reason: Cooldown["reason"], now = Date.now()): void {
  getJsonStorageBackend().writeJson(statePath(route), { until: now + 24 * 60 * 60 * 1_000, reason });
}

export function recordNativeWebSearchSuccess(route: SearchRoute): void {
  const storage = getJsonStorageBackend();
  const file = statePath(route);
  if (storage.exists(file)) storage.removeJson(file);
}
