const fs = require("node:fs");
const path = require("node:path");
const {
  canonicalDirectory,
  rejectUnsafeRelativePath,
  resolveWithinRoot,
  sensitivePathReason,
  TEXT_EXTENSIONS,
} = require("./workspace-capability.cjs");

const IGNORED_WORKSPACE_REFERENCE_DIRECTORIES = new Set([
  ".git", ".hg", ".svn", ".cache", ".next", ".tmp", ".venv",
  "node_modules", "venv", "__pycache__", "build", "coverage", "dist",
]);

const DEFAULT_WORKSPACE_REFERENCE_LIMITS = Object.freeze({
  maxDirectories: 750,
  maxFiles: 2_000,
  maxDepth: 20,
  maxEntriesPerDirectory: 500,
  maxResults: 40,
  maxQueryLength: 160,
  maxBuildDurationMs: 4_000,
});

const MAX_WORKSPACE_REFERENCE_LIMITS = Object.freeze({
  maxDirectories: 1_000,
  maxFiles: 5_000,
  maxDepth: 32,
  maxEntriesPerDirectory: 1_000,
  maxResults: 100,
  maxQueryLength: 256,
  maxBuildDurationMs: 10_000,
});

function referenceIndexError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizedLimits(overrides = {}) {
  const limits = {};
  for (const [key, fallback] of Object.entries(DEFAULT_WORKSPACE_REFERENCE_LIMITS)) {
    const value = Number(overrides?.[key]);
    limits[key] = Number.isFinite(value) && value > 0
      ? Math.min(MAX_WORKSPACE_REFERENCE_LIMITS[key], Math.floor(value))
      : fallback;
  }
  return limits;
}

function assertNotAborted(signal) {
  if (signal?.aborted) {
    throw referenceIndexError("workspace-reference-cancelled", "Workspace file indexing was cancelled.");
  }
}

function normalizeCapabilityId(capabilityId) {
  const value = String(capabilityId || "").trim();
  if (!value || value.length > 256) {
    throw referenceIndexError("workspace-reference-capability-invalid", "A Workspace capability identifier is required.");
  }
  return value;
}

function toRelativePath(rootPath, targetPath) {
  return path.relative(rootPath, targetPath).split(path.sep).join("/");
}

function publicReference(relativePath) {
  const normalized = relativePath.split("\\").join("/");
  return Object.freeze({
    relativePath: normalized,
    name: normalized.split("/").at(-1) || normalized,
    extension: path.extname(normalized).toLowerCase(),
  });
}

function isSensitiveEntry(entryPath) {
  const normalizedName = path.basename(entryPath).toLowerCase();
  return Boolean(
    sensitivePathReason(entryPath) ||
    sensitivePathReason(path.join(entryPath, "__workspace_reference_probe__")) ||
    [".ssh", ".gnupg", ".aws"].includes(normalizedName)
  );
}

function isIgnoredDirectory(entryPath) {
  return IGNORED_WORKSPACE_REFERENCE_DIRECTORIES.has(path.basename(entryPath).toLowerCase());
}

function compareReferences(left, right) {
  return left.relativePath.localeCompare(right.relativePath, undefined, { sensitivity: "base" });
}

/**
 * A capability-bound, in-memory index for @file completion. Its public API
 * returns only relative file metadata; the canonical workspace root remains a
 * private implementation detail and must not be serialized over IPC.
 */
class WorkspaceReferenceIndex {
  #capabilityId;
  #workspaceRoot;
  #fs;
  #limits;
  #entries = [];
  #generation = 0;
  #lastBuild = null;

  constructor({ capabilityId, workspaceRoot, fsImpl = fs, limits } = {}) {
    this.#capabilityId = normalizeCapabilityId(capabilityId);
    if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) {
      throw referenceIndexError("workspace-reference-root-invalid", "A selected Workspace root is required.");
    }
    this.#workspaceRoot = workspaceRoot;
    this.#fs = fsImpl;
    this.#limits = normalizedLimits(limits);
  }

  static async create(options = {}) {
    const index = new WorkspaceReferenceIndex(options);
    await index.refresh({ signal: options.signal });
    return index;
  }

  get capabilityId() {
    return this.#capabilityId;
  }

  get limits() {
    return { ...this.#limits };
  }

  snapshot() {
    return Object.freeze({
      capabilityId: this.#capabilityId,
      generation: this.#generation,
      entries: this.entries(),
      build: this.#lastBuild ? { ...this.#lastBuild, truncationReasons: [...this.#lastBuild.truncationReasons] } : null,
    });
  }

  entries() {
    return this.#entries.map((entry) => ({ ...entry }));
  }

  search(query = "", { limit } = {}) {
    const normalizedQuery = String(query ?? "").trim();
    if (normalizedQuery.length > this.#limits.maxQueryLength) {
      throw referenceIndexError("workspace-reference-query-too-long", `Workspace file search is limited to ${this.#limits.maxQueryLength} characters.`);
    }
    const resultLimit = Math.max(1, Math.min(this.#limits.maxResults, Number(limit) || this.#limits.maxResults));
    const foldedQuery = normalizedQuery.toLocaleLowerCase();
    const results = foldedQuery
      ? this.#entries.filter((entry) => entry.relativePath.toLocaleLowerCase().includes(foldedQuery))
      : this.#entries;
    return results.slice(0, resultLimit).map((entry) => ({ ...entry }));
  }

  referenceFor(relativePath) {
    const safePath = rejectUnsafeRelativePath(relativePath).split("\\").join("/");
    if (
      !safePath ||
      safePath.startsWith("/") ||
      /^[a-z]:/iu.test(safePath) ||
      safePath.split("/").some((part) => part === "." || part === ".." || !part)
    ) {
      throw referenceIndexError("workspace-reference-path-invalid", "Workspace file references must be non-empty relative paths.");
    }
    const entry = this.#entries.find((item) => item.relativePath === safePath);
    if (!entry) throw referenceIndexError("workspace-reference-not-indexed", "Workspace file reference is not available in this index.");
    return { ...entry };
  }

  async refresh({ signal } = {}) {
    assertNotAborted(signal);
    const startedAt = Date.now();
    const rootPath = await canonicalDirectory(this.#workspaceRoot, this.#fs);
    const entries = [];
    const pending = [{ realPath: rootPath, relativePath: "", depth: 0 }];
    const visitedDirectories = new Set([rootPath]);
    const truncationReasons = new Set();
    let scannedDirectories = 0;
    let skippedEntries = 0;
    let directoryErrors = 0;

    while (pending.length) {
      assertNotAborted(signal);
      if (Date.now() - startedAt > this.#limits.maxBuildDurationMs) {
        truncationReasons.add("duration");
        break;
      }
      if (scannedDirectories >= this.#limits.maxDirectories) {
        truncationReasons.add("directories");
        break;
      }
      const current = pending.shift();
      scannedDirectories += 1;
      let directory;
      try {
        directory = await this.#fs.promises.opendir(current.realPath);
      } catch {
        directoryErrors += 1;
        continue;
      }

      let entryCount = 0;
      try {
        for await (const dirent of directory) {
          assertNotAborted(signal);
          if (Date.now() - startedAt > this.#limits.maxBuildDurationMs) {
            truncationReasons.add("duration");
            break;
          }
          entryCount += 1;
          if (entryCount > this.#limits.maxEntriesPerDirectory) {
            truncationReasons.add("directory-entries");
            break;
          }
          const candidateRelativePath = current.relativePath ? `${current.relativePath}/${dirent.name}` : dirent.name;
          const candidateLexicalPath = path.join(current.realPath, dirent.name);
          if (isSensitiveEntry(candidateLexicalPath)) {
            skippedEntries += 1;
            continue;
          }
          let candidateRealPath;
          try {
            candidateRealPath = await resolveWithinRoot(rootPath, candidateRelativePath, { fs: this.#fs, purpose: "Workspace file indexing" });
          } catch {
            // Broken links and links outside the selected capability are never indexed.
            skippedEntries += 1;
            continue;
          }
          if (isSensitiveEntry(candidateRealPath)) {
            skippedEntries += 1;
            continue;
          }
          const stat = await this.#fs.promises.stat(candidateRealPath).catch(() => null);
          if (!stat) {
            skippedEntries += 1;
            continue;
          }
          if (stat.isDirectory()) {
            if (isIgnoredDirectory(candidateRealPath)) {
              skippedEntries += 1;
              continue;
            }
            if (current.depth >= this.#limits.maxDepth) {
              truncationReasons.add("depth");
              continue;
            }
            if (!visitedDirectories.has(candidateRealPath)) {
              if (visitedDirectories.size >= this.#limits.maxDirectories) {
                truncationReasons.add("directories");
                continue;
              }
              visitedDirectories.add(candidateRealPath);
              pending.push({
                realPath: candidateRealPath,
                relativePath: toRelativePath(rootPath, candidateRealPath),
                depth: current.depth + 1,
              });
            }
            continue;
          }
          if (!stat.isFile()) continue;
          if (!TEXT_EXTENSIONS.has(path.extname(candidateRealPath).toLowerCase())) {
            skippedEntries += 1;
            continue;
          }
          if (entries.length >= this.#limits.maxFiles) {
            truncationReasons.add("files");
            break;
          }
          entries.push(publicReference(toRelativePath(rootPath, candidateRealPath)));
        }
      } finally {
        await directory.close().catch(() => null);
      }
      if (truncationReasons.has("duration") || truncationReasons.has("files")) break;
    }

    assertNotAborted(signal);
    entries.sort(compareReferences);
    this.#entries = entries;
    this.#generation += 1;
    this.#lastBuild = Object.freeze({
      scannedFiles: entries.length,
      scannedDirectories,
      skippedEntries,
      directoryErrors,
      truncated: truncationReasons.size > 0,
      truncationReasons: Object.freeze([...truncationReasons].sort()),
      durationMs: Date.now() - startedAt,
    });
    return this.snapshot();
  }
}

async function createWorkspaceReferenceIndex(options) {
  return WorkspaceReferenceIndex.create(options);
}

module.exports = {
  DEFAULT_WORKSPACE_REFERENCE_LIMITS,
  MAX_WORKSPACE_REFERENCE_LIMITS,
  IGNORED_WORKSPACE_REFERENCE_DIRECTORIES,
  WorkspaceReferenceIndex,
  createWorkspaceReferenceIndex,
  referenceIndexError,
};
