import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  normalizeWorkspacePathScope,
  workspacePathAllowed,
  workspacePathCanTraverse,
  type WorkspacePathScope,
} from "@my-mate/shared-types/workspace-path-scope";
import type { RuntimeWorkerJob } from "./types.js";

const INTERNAL_RUNTIME_ROOTS = new Set([".my-mate", "artifacts"]);

interface FileSnapshot {
  sha256: string;
  size: number;
}

export interface ScopedWorkspaceHandle {
  sourceRoot: string;
  scopedRoot: string;
  scope: Required<WorkspacePathScope>;
  baseline: Map<string, FileSnapshot>;
  previousProcessWorkspace: string | undefined;
  previousJobWorkspace: string | undefined;
  previousJobOutput: string | undefined;
}

function relativePath(root: string, absolutePath: string): string {
  return path.relative(root, absolutePath).split(path.sep).join("/");
}

function fileSnapshot(filePath: string): FileSnapshot {
  const content = fs.readFileSync(filePath);
  return {
    sha256: createHash("sha256").update(content).digest("hex"),
    size: content.length,
  };
}

function listProjectFiles(root: string): Map<string, FileSnapshot> {
  const files = new Map<string, FileSnapshot>();
  const visit = (directory: string): void => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (directory === root && INTERNAL_RUNTIME_ROOTS.has(entry.name)) continue;
      const absolutePath = path.join(directory, entry.name);
      const stat = fs.lstatSync(absolutePath);
      if (stat.isSymbolicLink()) throw new Error(`Scoped Workspace contains a forbidden symlink: ${relativePath(root, absolutePath)}`);
      if (entry.isDirectory()) visit(absolutePath);
      else if (entry.isFile()) files.set(relativePath(root, absolutePath), fileSnapshot(absolutePath));
    }
  };
  visit(root);
  return files;
}

function copyInternalRuntimeRoots(sourceRoot: string, targetRoot: string): void {
  for (const name of INTERNAL_RUNTIME_ROOTS) {
    const source = path.join(sourceRoot, name);
    if (!fs.existsSync(source)) continue;
    fs.cpSync(source, path.join(targetRoot, name), { recursive: true, force: true });
  }
}

function materializeProjectView(sourceRoot: string, targetRoot: string, scope: Required<WorkspacePathScope>): void {
  const scopes = [scope];
  const visit = (sourceDirectory: string): void => {
    for (const entry of fs.readdirSync(sourceDirectory, { withFileTypes: true })) {
      if (sourceDirectory === sourceRoot && INTERNAL_RUNTIME_ROOTS.has(entry.name)) continue;
      const sourcePath = path.join(sourceDirectory, entry.name);
      const relative = relativePath(sourceRoot, sourcePath);
      const stat = fs.lstatSync(sourcePath);
      if (stat.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        const readTraversal = workspacePathCanTraverse(relative, scopes, "read");
        const writeTraversal = workspacePathCanTraverse(relative, scopes, "write");
        if (!readTraversal && !writeTraversal) continue;
        const targetDirectory = path.join(targetRoot, ...relative.split("/"));
        fs.mkdirSync(targetDirectory, { recursive: true });
        visit(sourcePath);
        try { fs.chmodSync(targetDirectory, writeTraversal ? 0o755 : 0o555); } catch {}
        continue;
      }
      if (!entry.isFile() || !workspacePathAllowed(relative, "read", scopes)) continue;
      const targetPath = path.join(targetRoot, ...relative.split("/"));
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.copyFileSync(sourcePath, targetPath);
      try { fs.chmodSync(targetPath, workspacePathAllowed(relative, "write", scopes) ? 0o644 : 0o444); } catch {}
    }
  };
  visit(sourceRoot);
  copyInternalRuntimeRoots(sourceRoot, targetRoot);
}

function restoreEnvironment(job: RuntimeWorkerJob, handle: ScopedWorkspaceHandle): void {
  if (handle.previousProcessWorkspace === undefined) delete process.env.MY_MATE_WORKSPACE;
  else process.env.MY_MATE_WORKSPACE = handle.previousProcessWorkspace;
  if (handle.previousJobWorkspace === undefined) delete job.provision.env.MY_MATE_WORKSPACE;
  else job.provision.env.MY_MATE_WORKSPACE = handle.previousJobWorkspace;
  if (handle.previousJobOutput === undefined) delete job.provision.env.MY_MATE_OUTPUT_DIR;
  else job.provision.env.MY_MATE_OUTPUT_DIR = handle.previousJobOutput;
}

export function prepareScopedWorkspace(job: RuntimeWorkerJob): ScopedWorkspaceHandle | null {
  const configured = job.provision.workspace.path_scope;
  if (!configured || !job.provision.workspace.project_local_repo) return null;
  const sourceRoot = path.resolve(job.provision.env.MY_MATE_WORKSPACE || process.env.MY_MATE_WORKSPACE || process.cwd());
  const scope = normalizeWorkspacePathScope(configured, { read: true, write: true });
  const scopedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-runtime-scope-"));
  materializeProjectView(sourceRoot, scopedRoot, scope);
  const handle: ScopedWorkspaceHandle = {
    sourceRoot,
    scopedRoot,
    scope,
    baseline: listProjectFiles(scopedRoot),
    previousProcessWorkspace: process.env.MY_MATE_WORKSPACE,
    previousJobWorkspace: job.provision.env.MY_MATE_WORKSPACE,
    previousJobOutput: job.provision.env.MY_MATE_OUTPUT_DIR,
  };
  process.env.MY_MATE_WORKSPACE = scopedRoot;
  job.provision.env.MY_MATE_WORKSPACE = scopedRoot;
  delete job.provision.env.MY_MATE_OUTPUT_DIR;
  return handle;
}

export function commitScopedWorkspace(job: RuntimeWorkerJob, handle: ScopedWorkspaceHandle): string[] {
  const current = listProjectFiles(handle.scopedRoot);
  const paths = new Set([...handle.baseline.keys(), ...current.keys()]);
  const changed = [...paths].filter((relative) => {
    const before = handle.baseline.get(relative);
    const after = current.get(relative);
    return !before || !after || before.sha256 !== after.sha256 || before.size !== after.size;
  });
  const denied = changed.filter((relative) => !workspacePathAllowed(relative, "write", [handle.scope]));
  if (denied.length) {
    throw Object.assign(new Error(`Runtime Worker changed paths outside its write scope: ${denied.join(", ")}`), {
      code: "workspace_scope_denied",
      paths: denied,
    });
  }
  for (const relative of changed) {
    const source = path.join(handle.scopedRoot, ...relative.split("/"));
    const target = path.join(handle.sourceRoot, ...relative.split("/"));
    if (!current.has(relative)) {
      fs.rmSync(target, { force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
  copyInternalRuntimeRoots(handle.scopedRoot, handle.sourceRoot);
  job.provision.workspace.metadata = {
    ...job.provision.workspace.metadata,
    workspace_scope_enforced: true,
    workspace_scope_changed_paths: changed,
  };
  return changed;
}

export function disposeScopedWorkspace(job: RuntimeWorkerJob, handle: ScopedWorkspaceHandle): void {
  restoreEnvironment(job, handle);
  fs.rmSync(handle.scopedRoot, { recursive: true, force: true });
}
