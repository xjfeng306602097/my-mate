import type { ArtifactRecord } from "../types.js";
import { resolvePublishedRuntimeArtifactPath } from "../durable-artifact-publisher.js";
import { listWorkerLeaseRecords } from "../runtime/worker-lease-store.js";
import { runWorkspaceHostPath } from "../runtime/run-workspace.js";
import path from "node:path";
import fs from "node:fs";

export function runtimeArtifactRelativePath(storageUri: string): string | null {
  if (!storageUri.startsWith("workspace://")) return null;
  const relativePath = storageUri.slice("workspace://".length).replaceAll("\\", "/");
  const segments = relativePath.split("/").filter(Boolean);
  if (
    !segments.length ||
    relativePath.includes("\0") ||
    relativePath.startsWith("/") ||
    /^[A-Za-z]:\//u.test(relativePath) ||
    segments.some((segment) => segment === "." || segment === "..")
  ) {
    return null;
  }
  return segments.join("/");
}

export function resolveRuntimeArtifactPath(runId: string, artifact: ArtifactRecord): string | null {
  const published = resolvePublishedRuntimeArtifactPath(runId, artifact);
  if (published) return published;
  const relativePath = runtimeArtifactRelativePath(artifact.storage_uri);
  if (!relativePath) return null;
  const leaseRoots = listWorkerLeaseRecords(runId)
    .filter((lease) => !artifact.node_run_id || lease.node_run_id === artifact.node_run_id)
    .map((lease) => lease.metadata?.workspace_host_path)
    .filter((value): value is string => typeof value === "string" && !!value.trim());
  const roots = [...new Set([...leaseRoots, runWorkspaceHostPath(runId)])];
  for (const rootValue of roots) {
    const root = path.resolve(rootValue);
    if (!fs.existsSync(root)) continue;
    const candidate = path.resolve(root, ...relativePath.split("/"));
    const relativeToRoot = path.relative(root, candidate);
    if (relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) continue;
    try {
      const realRoot = fs.realpathSync(root);
      const realCandidate = fs.realpathSync(candidate);
      const realRelative = path.relative(realRoot, realCandidate);
      if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) continue;
      if (fs.statSync(realCandidate).isFile()) return realCandidate;
    } catch {
      continue;
    }
  }
  return null;
}

export function runtimeArtifactDownloadUri(runId: string, artifactId: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/download`;
}
