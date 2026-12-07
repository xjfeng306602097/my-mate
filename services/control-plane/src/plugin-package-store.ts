import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DATA_DIR } from "./config.js";
import { validateCapabilityPluginManifest } from "./plugin-host.js";
import { readPluginPackage, writePluginPackage } from "./plugin-package-files.js";
import { renameWithRetry } from "./storage-backend.js";

export interface PluginPackageVersion {
  plugin_id: string;
  version: string;
  digest: string;
  installed_at: string;
  installed_by: string;
}

const idPattern = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
const manifestName = "my-mate.plugin.json";
const packageRoot = () => path.join(DATA_DIR, "capability-plugin-packages");

function removeStaging(directory: string): void {
  const root = path.resolve(packageRoot());
  const relative = path.relative(root, path.resolve(directory));
  if (!/^\.(activate|previous|install)-[a-f0-9-]+$/u.test(relative) || path.isAbsolute(relative)) throw new Error("Invalid plugin staging cleanup path.");
  fs.rmSync(directory, { recursive: true, force: true });
}

function assertId(pluginId: string): void {
  if (!idPattern.test(pluginId)) throw new Error("Invalid plugin package id.");
}

function versionDirectory(pluginId: string, digest: string): string {
  assertId(pluginId);
  if (!digestPattern.test(digest)) throw new Error("Invalid plugin package digest.");
  return path.join(packageRoot(), pluginId, digest);
}

function manifestFromSnapshot(snapshot: ReturnType<typeof readPluginPackage>, source: string) {
  const file = snapshot.files.find((item) => item.relativePath === manifestName);
  if (!file) throw new Error("Plugin package requires my-mate.plugin.json.");
  const manifest = validateCapabilityPluginManifest(JSON.parse(file.bytes.toString("utf8")), source);
  if (manifest.entrypoint && !manifest.entrypoint.startsWith("builtin:")) {
    const normalized = manifest.entrypoint.replaceAll("\\", "/");
    if (path.isAbsolute(normalized) || normalized.split("/").includes("..") ||
      !snapshot.files.some((item) => item.relativePath === normalized.replace(/^\.\//u, ""))) {
      throw new Error("Plugin entrypoint must be a regular file inside the package.");
    }
  }
  return manifest;
}

function withPackageLock<T>(pluginId: string, action: () => T): T {
  const directory = path.join(packageRoot(), pluginId);
  fs.mkdirSync(directory, { recursive: true });
  const lock = path.join(directory, "mutation.lock");
  if (fs.existsSync(lock)) {
    const owner = fs.readFileSync(lock, "utf8");
    const pid = Number(owner);
    if (Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH" && fs.readFileSync(lock, "utf8") === owner) fs.unlinkSync(lock);
      }
    }
  }
  const handle = fs.openSync(lock, "wx", 0o600);
  try {
    fs.writeFileSync(handle, String(process.pid));
    return action();
  } finally {
    fs.closeSync(handle);
    fs.unlinkSync(lock);
  }
}

export function activePluginPackageDigest(pluginId: string): string | null {
  assertId(pluginId);
  const active = path.join(DATA_DIR, "plugins", pluginId);
  return fs.existsSync(active) ? readPluginPackage(active).digest : null;
}

export function listPluginPackageVersions(pluginId: string): PluginPackageVersion[] {
  assertId(pluginId);
  const directory = path.join(packageRoot(), pluginId);
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter((entry) => digestPattern.test(entry)).map((digest) => {
    const record = JSON.parse(fs.readFileSync(path.join(directory, digest, "record.json"), "utf8")) as PluginPackageVersion;
    if (record.plugin_id !== pluginId || record.digest !== digest) throw new Error("Plugin package version record is inconsistent.");
    return record;
  }).sort((left, right) => right.installed_at.localeCompare(left.installed_at));
}

function activate(
  record: PluginPackageVersion,
  snapshot: ReturnType<typeof readPluginPackage>,
  expectedCurrentDigest: string | null,
  beforeActivate: () => void | (() => void),
): void {
  if (activePluginPackageDigest(record.plugin_id) !== expectedCurrentDigest) {
    throw new Error("Plugin package changed; reload its current digest before installing or rolling back.");
  }
  const active = path.join(DATA_DIR, "plugins", record.plugin_id);
  const temporary = path.join(packageRoot(), `.activate-${randomUUID()}`);
  const backup = path.join(packageRoot(), `.previous-${randomUUID()}`);
  let movedPrevious = false;
  let activated = false;
  let restoreEnablement: void | (() => void) = undefined;
  try {
    writePluginPackage(temporary, snapshot.files);
    restoreEnablement = beforeActivate();
    fs.mkdirSync(path.dirname(active), { recursive: true });
    if (fs.existsSync(active)) {
      renameWithRetry(active, backup);
      movedPrevious = true;
    }
    try { renameWithRetry(temporary, active); activated = true; } catch (error) {
      if (movedPrevious) renameWithRetry(backup, active);
      movedPrevious = false;
      throw error;
    }
  } catch (error) {
    if (typeof restoreEnablement === "function") restoreEnablement();
    throw error;
  } finally {
    removeStaging(temporary);
    if (movedPrevious && activated) removeStaging(backup);
  }
}

export function installPluginPackage(input: {
  sourcePath: string;
  installedBy: string;
  expectedPluginId?: string;
  expectedCurrentDigest?: string | null;
  beforeActivate?: (pluginId: string) => void | (() => void);
}): PluginPackageVersion {
  const snapshot = readPluginPackage(path.resolve(input.sourcePath));
  const manifest = manifestFromSnapshot(snapshot, input.sourcePath);
  if (input.expectedPluginId && manifest.id !== input.expectedPluginId) throw new Error("The selected folder contains a different plugin.");
  return withPackageLock(manifest.id, () => {
    const directory = versionDirectory(manifest.id, snapshot.digest);
    let record: PluginPackageVersion;
    if (fs.existsSync(directory)) {
      record = listPluginPackageVersions(manifest.id).find((item) => item.digest === snapshot.digest)!;
      if (readPluginPackage(path.join(directory, "package")).digest !== snapshot.digest) throw new Error("Stored plugin package digest mismatch.");
    } else {
      record = { plugin_id: manifest.id, version: manifest.version, digest: snapshot.digest, installed_at: new Date().toISOString(), installed_by: input.installedBy };
      const staging = path.join(packageRoot(), `.install-${randomUUID()}`);
      try {
        writePluginPackage(path.join(staging, "package"), snapshot.files);
        fs.writeFileSync(path.join(staging, "record.json"), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx", mode: 0o600 });
        renameWithRetry(staging, directory);
      } finally { removeStaging(staging); }
    }
    activate(record, snapshot, input.expectedCurrentDigest || null, () => input.beforeActivate?.(manifest.id));
    return record;
  });
}

export function rollbackPluginPackage(input: {
  pluginId: string;
  digest: string;
  expectedCurrentDigest: string | null;
  beforeActivate?: (pluginId: string) => void | (() => void);
}): PluginPackageVersion {
  const directory = versionDirectory(input.pluginId, input.digest);
  return withPackageLock(input.pluginId, () => {
    const record = listPluginPackageVersions(input.pluginId).find((item) => item.digest === input.digest);
    if (!record) throw new Error("Plugin package version not found.");
    const snapshot = readPluginPackage(path.join(directory, "package"));
    const manifest = manifestFromSnapshot(snapshot, directory);
    if (snapshot.digest !== record.digest || manifest.id !== record.plugin_id || manifest.version !== record.version) throw new Error("Stored plugin package digest mismatch.");
    activate(record, snapshot, input.expectedCurrentDigest, () => input.beforeActivate?.(input.pluginId));
    return record;
  });
}
