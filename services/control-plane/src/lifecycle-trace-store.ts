import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DATA_DIR } from "./config.js";

export type LifecycleTraceAttribute = string | number | boolean | string[];
export interface LifecycleTraceScope {
  workspaceId: string;
  sessionId: string;
  rootSessionId: string;
  correlations?: Record<string, LifecycleTraceAttribute>;
}
export interface LifecycleTraceAnchor { traceparent: string; root_session_id: string }
export interface LifecycleSpanRecord {
  schema_version: 1;
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  name: string;
  kind: number;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  status: "unfinished" | "ok" | "error";
  attributes: Record<string, LifecycleTraceAttribute>;
  events: Array<{ name: string; at: string; attributes: Record<string, LifecycleTraceAttribute> }>;
}

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const directory = (workspaceId: string, sessionId: string) => path.join(DATA_DIR, "lifecycle-traces", digest(workspaceId), digest(sessionId));
const read = <T>(file: string): T | null => { try { return JSON.parse(fs.readFileSync(file, "utf8")) as T; } catch { return null; } };
let writeFailures = 0;

export function traceStorageHealth() { return { write_failures: writeFailures }; }

function write(file: string, value: unknown): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { writeFailures += 1; } // Observability must not change the business outcome.
}

export function readSessionTraceAnchor(workspaceId: string, sessionId: string): LifecycleTraceAnchor | null {
  const value = read<LifecycleTraceAnchor>(path.join(directory(workspaceId, sessionId), "_context.json"));
  return value && /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/.test(value.traceparent) && typeof value.root_session_id === "string" ? value : null;
}

export function saveSessionTraceAnchor(scope: LifecycleTraceScope, traceparent: string): void {
  write(path.join(directory(scope.workspaceId, scope.sessionId), "_context.json"), { traceparent, root_session_id: scope.rootSessionId });
}

export function saveLifecycleSpan(scope: LifecycleTraceScope, record: LifecycleSpanRecord): void {
  write(path.join(directory(scope.workspaceId, scope.rootSessionId), `${record.started_at.replace(/[:.]/g, "-")}-${record.span_id}.json`), record);
}

export function readSessionLifecycleTrace(workspaceId: string, sessionId: string, options: { limit?: number; after?: string } = {}) {
  const anchor = readSessionTraceAnchor(workspaceId, sessionId);
  const root = directory(workspaceId, anchor?.root_session_id || sessionId);
  const limit = Math.max(1, Math.min(500, Math.floor(options.limit || 200)));
  const after = options.after || "";
  let names: string[] = [];
  try { names = fs.readdirSync(root).filter(name => !name.startsWith("_") && name.endsWith(".json")).sort(); } catch { /* no tracing data yet */ }
  const page = names.filter(name => name > after).slice(0, limit + 1);
  const items = page.slice(0, limit).map(name => read<LifecycleSpanRecord>(path.join(root, name))).filter((item): item is LifecycleSpanRecord => !!item);
  return { schema_version: 1, session_id: sessionId, root_session_id: anchor?.root_session_id || sessionId,
    trace_id: anchor?.traceparent.split("-")[1] || null, items, has_more: page.length > limit,
    next_after: page.length > limit ? page[limit - 1] : null, total_spans: names.length,
    unfinished_spans_on_page: items.filter(item => item.status === "unfinished").length,
    content_capture: false, storage: traceStorageHealth() };
}

/** Remove inactive trace directories only; authoritative task/checkpoint records are unaffected. */
export async function pruneLifecycleTraces(retentionDays = 14): Promise<number> {
  const root = path.join(DATA_DIR, "lifecycle-traces");
  const cutoff = Date.now() - Math.max(1, retentionDays) * 86_400_000;
  let removed = 0;
  try {
    const canonicalRoot = await fs.promises.realpath(root);
    for await (const workspace of await fs.promises.opendir(root)) {
      if (!workspace.isDirectory() || !/^[a-f0-9]{64}$/.test(workspace.name)) continue;
      const workspacePath = path.join(root, workspace.name);
      for await (const session of await fs.promises.opendir(workspacePath)) {
        if (!session.isDirectory() || !/^[a-f0-9]{64}$/.test(session.name)) continue;
        const target = path.join(workspacePath, session.name);
        const resolved = await fs.promises.realpath(target);
        if (!resolved.startsWith(`${canonicalRoot}${path.sep}`)) continue;
        let activity = (await fs.promises.stat(target)).mtimeMs;
        const anchor = read<LifecycleTraceAnchor>(path.join(target, "_context.json"));
        if (anchor && typeof anchor.root_session_id === "string") {
          const parent = await fs.promises.stat(path.join(workspacePath, digest(anchor.root_session_id))).catch(() => null);
          activity = Math.max(activity, parent?.mtimeMs || 0);
        }
        if (activity < cutoff) { await fs.promises.rm(target, { recursive: true, force: true }); removed += 1; }
      }
    }
  } catch { /* maintenance is best effort */ }
  return removed;
}
