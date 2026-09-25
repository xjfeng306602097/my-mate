import path from "node:path";
import { RUN_ROUTES_DIR } from "./config.js";
import { getJsonStorageBackend } from "./storage-backend.js";
import type { RunRouteSnapshot } from "./types.js";
import { ensureDir, writeJsonAtomic } from "./utils.js";
import { validateRunRoute } from "./validators.js";
import { getRun } from "./run-store.js";
import { getRunPlan } from "./run-plan-store.js";
import { getTemplate } from "./template-store.js";
import { buildLegacyRunRouteSnapshot } from "./run-route.js";
import { readPrimaryRunRoute, writePrimaryRunRoute } from "./relational/workflow/legacy-primary-store.js";
import { recordLegacyCompatibilityReads } from "./legacy-compatibility-telemetry.js";

function routePath(runId: string): string {
  return path.join(RUN_ROUTES_DIR, `${encodeURIComponent(runId)}.json`);
}

export function saveRunRoute(route: RunRouteSnapshot): RunRouteSnapshot {
  if (!validateRunRoute(route)) {
    const detail = validateRunRoute.errors
      ?.map((error) => `${error.instancePath} ${error.message}`)
      .join("; ");
    throw new Error(`RunRoute validation failed: ${detail || "unknown schema error"}`);
  }
  writePrimaryRunRoute(route as unknown as Record<string, unknown>);
  ensureDir(RUN_ROUTES_DIR);
  writeJsonAtomic(routePath(route.run_id), route);
  return route;
}

export function getRunRoute(runId: string): RunRouteSnapshot | null {
  const primary = readPrimaryRunRoute<RunRouteSnapshot>(runId);
  if (primary !== undefined) return primary;
  const storage = getJsonStorageBackend();
  const filePath = routePath(runId);
  return storage.exists(filePath)
    ? storage.readJson<RunRouteSnapshot>(filePath)
    : null;
}

export function getRunRouteOrLegacy(runId: string): RunRouteSnapshot | null {
  const persisted = getRunRoute(runId);
  if (persisted) {
    return persisted;
  }
  const run = getRun(runId);
  const plan = getRunPlan(runId);
  if (!run || !plan) {
    return null;
  }
  recordLegacyCompatibilityReads([{
    workspaceId: typeof run.workspace_id === "string" ? run.workspace_id : "default",
    kind: "run_route_legacy_fallback",
    resourceId: runId,
    field: "run_route",
  }]);
  return buildLegacyRunRouteSnapshot({
    run,
    plan,
    templateName: getTemplate(run.template_id)?.name || null,
  });
}
