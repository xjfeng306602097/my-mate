const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_FILES_PER_OWNER = 500;
const MAX_SCANNED_FILES = 20_000;

/**
 * Bound on-disk evidence without touching files that are still being written.
 * Returns counts so startup maintenance can be observed in tests and logs.
 */
function pruneEvidenceDirectory(root, options = {}) {
  const maxAgeMs = Number.isFinite(options.maxAgeMs) ? Math.max(0, options.maxAgeMs) : DEFAULT_MAX_AGE_MS;
  const maxFilesPerOwner = Number.isFinite(options.maxFilesPerOwner)
    ? Math.max(1, Math.floor(options.maxFilesPerOwner))
    : DEFAULT_MAX_FILES_PER_OWNER;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const summary = { scanned: 0, removed: 0, owners: 0 };
  if (!root) return summary;
  let owners;
  try {
    owners = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return summary;
  }
  for (const owner of owners) {
    if (!owner.isDirectory()) continue;
    const ownerRoot = path.join(root, owner.name);
    let files;
    try {
      files = fs.readdirSync(ownerRoot, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /^\d+-[a-f0-9]{12}\.png$/u.test(entry.name))
        .map((entry) => {
          const filePath = path.join(ownerRoot, entry.name);
          let stat = null;
          try {
            stat = fs.statSync(filePath);
          } catch {}
          return { name: entry.name, filePath, mtimeMs: stat?.mtimeMs || 0, size: stat?.size || 0 };
        })
        .sort((left, right) => right.mtimeMs - left.mtimeMs);
    } catch {
      continue;
    }
    if (!files.length) continue;
    summary.owners += 1;
    for (const [index, file] of files.entries()) {
      if (summary.scanned >= MAX_SCANNED_FILES) break;
      summary.scanned += 1;
      const expired = maxAgeMs > 0 && now - file.mtimeMs > maxAgeMs;
      const beyondCount = index >= maxFilesPerOwner;
      if (!expired && !beyondCount) continue;
      try {
        fs.unlinkSync(file.filePath);
        summary.removed += 1;
      } catch {}
    }
    try {
      if (!fs.readdirSync(ownerRoot).length) fs.rmdirSync(ownerRoot);
    } catch {}
  }
  return summary;
}

module.exports = {
  DEFAULT_MAX_AGE_MS,
  DEFAULT_MAX_FILES_PER_OWNER,
  pruneEvidenceDirectory,
};
