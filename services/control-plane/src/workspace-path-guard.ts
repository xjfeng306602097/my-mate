import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { writeWindowsWorkspaceFile } from "./windows-guarded-write.js";

export class WorkspacePathGuardError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

function reject(code: string, message: string): never {
  throw new WorkspacePathGuardError(code, message);
}

function normalizeRelative(relative: string, allowRoot = false): string {
  const value = relative.trim().replaceAll("\\", "/");
  if ((!value || (!allowRoot && value === ".")) || value.startsWith("/") || /^[A-Za-z]:/u.test(value)) {
    reject("workspace_path_invalid", "Workspace paths must be relative.");
  }
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || /[:\u0000]/u.test(part) ||
    (process.platform === "win32" && (/[. ]$/u.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))))) {
    reject("workspace_path_invalid", "Workspace path traversal is not allowed.");
  }
  return parts.join("/");
}

export function optionalWorkspaceInputPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.slice(0, 20).flatMap((item) => {
    if (typeof item !== "string" || item.length > 512 || /[\u0000-\u001f*?]/u.test(item)) return [];
    try { return [normalizeRelative(item)]; } catch { return []; }
  }))];
}

function rootRealPath(root: string): string {
  let real: string;
  try {
    real = fs.realpathSync(root);
  } catch {
    reject("workspace_root_unavailable", "Workspace root is unavailable.");
  }
  const stat = fs.lstatSync(real);
  if (!stat.isDirectory() || stat.isSymbolicLink()) reject("workspace_root_invalid", "Workspace root must be a real directory.");
  return real;
}

function inspectSegments(root: string, relative: string, allowMissing: boolean): string {
  const realRoot = rootRealPath(root);
  const normalized = normalizeRelative(relative);
  let cursor = realRoot;
  for (const segment of normalized.split("/")) {
    cursor = path.join(cursor, segment);
    try {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) reject("workspace_symlink_rejected", "Symbolic links and junctions are not allowed.");
    } catch (error) {
      if (error instanceof WorkspacePathGuardError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (allowMissing) continue;
        reject("workspace_path_not_found", "Workspace path does not exist.");
      }
      reject("workspace_path_unavailable", "Workspace path could not be inspected.");
    }
  }
  const resolved = path.resolve(realRoot, ...normalized.split("/"));
  const relation = path.relative(realRoot, resolved);
  if (!relation || relation.startsWith("..") || path.isAbsolute(relation)) reject("workspace_path_invalid", "Workspace path escaped its authorized root.");
  return resolved;
}

export function resolveForRead(root: string, relative: string): string {
  if (relative.trim() === ".") return rootRealPath(root);
  const resolved = inspectSegments(root, relative, false);
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) reject("workspace_symlink_rejected", "Symbolic links and junctions are not allowed.");
  } catch (error) {
    if (error instanceof WorkspacePathGuardError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") reject("workspace_path_not_found", "Workspace path does not exist.");
    reject("workspace_path_unavailable", "Workspace path could not be inspected.");
  }
  return resolved;
}

export function resolveForWrite(root: string, relative: string): string {
  const resolved = inspectSegments(root, relative, true);
  const parent = path.dirname(resolved);
  const realRoot = rootRealPath(root);
  const parentRelative = path.relative(realRoot, parent).replaceAll("\\", "/");
  if (parentRelative) inspectSegments(realRoot, parentRelative, true);
  if (fs.existsSync(resolved)) {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) reject("workspace_symlink_rejected", "Symbolic links and junctions are not allowed.");
    if (stat.isFile() && stat.nlink > 1) reject("workspace_hardlink_rejected", "Hard-linked workspace files cannot be replaced.");
  }
  return resolved;
}

export function writeFileGuarded(root: string, relative: string, content: string | Buffer): string {
  const target = resolveForWrite(root, relative);
  if (process.platform === "win32") {
    writeWindowsWorkspaceFile(root, normalizeRelative(relative), content);
    return target;
  }
  if (process.platform !== "linux") reject("workspace_guarded_write_unsupported", "This platform has no race-resistant workspace writer.");
  const descriptors: number[] = [];
  let staging: string | undefined;
  try {
    const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
    let directory = fs.openSync("/", flags);
    descriptors.push(directory);
    for (const segment of path.resolve(root).split("/").filter(Boolean)) {
      directory = fs.openSync(`/proc/self/fd/${directory}/${segment}`, flags);
      descriptors.push(directory);
    }
    const segments = normalizeRelative(relative).split("/");
    for (const segment of segments.slice(0, -1)) {
      const child = `/proc/self/fd/${directory}/${segment}`;
      try { fs.mkdirSync(child, { mode: 0o700 }); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      directory = fs.openSync(child, flags);
      descriptors.push(directory);
    }
    const anchoredTarget = `/proc/self/fd/${directory}/${segments.at(-1)!}`;
    try {
      const stat = fs.lstatSync(anchoredTarget);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) reject("workspace_target_rejected", "Workspace target is not an ordinary unlinked file.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // A sandbox is mounted at root, not its parent. Stage outside that mount so
    // a sandbox writer cannot substitute the source name before atomic rename.
    // Use the actual root parent descriptor, independent of the relative depth.
    const rootDepth = path.resolve(root).split("/").filter(Boolean).length;
    const stagingParent = descriptors[Math.max(0, rootDepth - 1)]!;
    staging = `/proc/self/fd/${stagingParent}/.my-mate-write-${randomUUID()}`;
    fs.mkdirSync(staging, { mode: 0o700 });
    const stageFd = fs.openSync(staging, flags);
    descriptors.push(stageFd);
    const stagedFile = `/proc/self/fd/${stageFd}/content`;
    const fd = fs.openSync(stagedFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(stagedFile, anchoredTarget);
    return target;
  } finally {
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
    for (const descriptor of descriptors.reverse()) fs.closeSync(descriptor);
  }
}

export function removeGuarded(root: string, relative: string): string {
  const target = resolveForRead(root, relative);
  fs.rmSync(target, { recursive: true, force: true });
  return target;
}

export function renameGuarded(root: string, from: string, to: string): { from: string; to: string } {
  const source = resolveForRead(root, from);
  const target = resolveForWrite(root, to);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.renameSync(source, target);
  return { from: source, to: target };
}
