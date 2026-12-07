import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type tsTypes from "typescript";
import {
  matchesWorkspaceGlob,
  normalizeWorkspacePathScope,
  workspacePathAllowed,
  workspacePathCanTraverse,
  type WorkspacePathScope,
} from "./workspace-scope-policy.js";
import { isSensitiveWorkspacePath } from "./workspace-scope-policy.js";

export class CodeToolError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export type TypeScriptModule = typeof tsTypes;
const nodeRequire = createRequire(import.meta.url);
let typeScriptLoader: () => TypeScriptModule | null = () => nodeRequire("typescript") as TypeScriptModule;
let typeScriptCache: { value: TypeScriptModule | null } | undefined;

/** Loads the language service only for code intelligence and repository maps. */
export function loadTypeScript(): TypeScriptModule | null {
  if (!typeScriptCache) {
    try { typeScriptCache = { value: typeScriptLoader() }; } catch { typeScriptCache = { value: null }; }
  }
  return typeScriptCache.value;
}

export function requireTypeScript(): TypeScriptModule {
  const loaded = loadTypeScript();
  if (!loaded) {
    throw new CodeToolError(
      "workspace_code_intel_unavailable",
      "The TypeScript language service is not installed in this runtime. Use workspace_run_command to run the project's type-check or build command (for example tsc --noEmit); its output is parsed into structured diagnostics.",
    );
  }
  return loaded;
}

/** Test-only: replace the loader (null restores the default) and clear the cache. */
export function setTypeScriptLoaderForTests(loader: (() => TypeScriptModule | null) | null): void {
  typeScriptLoader = loader ?? (() => nodeRequire("typescript") as TypeScriptModule);
  typeScriptCache = undefined;
}

export const CODE_SKIP_DIRECTORIES = new Set([
  "node_modules", "dist", "build", "out", ".git", "vendor", "generated", "__generated__", "coverage",
  ".next", ".turbo", ".cache", "target", "bin", "obj", "__pycache__", ".venv", "venv", ".idea", ".vscode",
]);
export const MAX_CODE_FILE_BYTES = 400_000;

export interface CodeFileEntry {
  path: string;
  absolute: string;
  size: number;
  mtimeMs: number;
}

export interface CodeFileView {
  root: string;
  scopeKey: string;
  allowed(relative: string): boolean;
  /** Type-resolution read (node_modules .d.ts/.json): sensitive + deny globs apply, realpath must stay in the root. */
  typeResolutionFile(relative: string): CodeFileEntry | null;
  stat(relative: string): CodeFileEntry | null;
  read(relative: string): string | null;
  list(options: { subtree?: string; maxFiles: number; deadline: number; extensions?: ReadonlySet<string> }): { files: CodeFileEntry[]; truncated: boolean };
}

export function createCodeFileView(root: string, scopes: WorkspacePathScope[]): CodeFileView {
  const realRoot = fs.realpathSync(root);
  const allowed = (relative: string): boolean =>
    !isSensitiveWorkspacePath(relative) && workspacePathAllowed(relative, "read", scopes);
  const scopesNormalized = scopes.map((scope) => normalizeWorkspacePathScope(scope, { read: true, write: true }));
  const notDenied = (relative: string): boolean =>
    !isSensitiveWorkspacePath(relative)
    && !scopesNormalized.some((scope) => scope.deny_globs.some((glob) => matchesWorkspaceGlob(relative, glob)));
  const entryFor = (relative: string): CodeFileEntry | null => {
    const absolute = path.join(realRoot, ...relative.split("/"));
    try {
      const link = fs.lstatSync(absolute);
      if (link.isSymbolicLink() || !link.isFile()) return null;
      if (path.relative(absolute, fs.realpathSync.native(absolute)) !== "") return null;
      return { path: relative, absolute, size: link.size, mtimeMs: link.mtimeMs };
    } catch {
      return null;
    }
  };
  return {
    root: realRoot,
    scopeKey: JSON.stringify(scopesNormalized),
    allowed,
    typeResolutionFile(relative) {
      if (!notDenied(relative)) return null;
      const absolute = path.join(realRoot, ...relative.split("/"));
      try {
        const real = fs.realpathSync(absolute);
        const inside = path.relative(realRoot, real);
        if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) return null;
        if (!notDenied(inside.replaceAll("\\", "/"))) return null;
        const info = fs.statSync(real);
        return info.isFile() ? { path: relative, absolute: real, size: info.size, mtimeMs: info.mtimeMs } : null;
      } catch {
        return null;
      }
    },
    stat(relative) {
      return allowed(relative) ? entryFor(relative) : null;
    },
    read(relative) {
      const entry = allowed(relative) ? entryFor(relative) : null;
      if (!entry || entry.size > MAX_CODE_FILE_BYTES) return null;
      const buffer = fs.readFileSync(entry.absolute);
      if (buffer.includes(0)) return null;
      return buffer.toString("utf8");
    },
    list({ subtree, maxFiles, deadline, extensions }) {
      const files: CodeFileEntry[] = [];
      let truncated = false;
      const start = subtree && subtree !== "." ? subtree : "";
      const queue: string[] = [start];
      const explicitSkip = start.split("/").some((segment) => CODE_SKIP_DIRECTORIES.has(segment.toLowerCase()));
      while (queue.length) {
        if (Date.now() > deadline || files.length >= maxFiles) { truncated = true; break; }
        const directoryRelative = queue.shift()!;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(path.join(realRoot, ...directoryRelative.split("/").filter(Boolean)), { withFileTypes: true });
        } catch {
          continue;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          const relative = directoryRelative ? `${directoryRelative}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            if (!explicitSkip && CODE_SKIP_DIRECTORIES.has(entry.name.toLowerCase())) continue;
            if (!isSensitiveWorkspacePath(relative) && workspacePathCanTraverse(relative, scopes)) queue.push(relative);
            continue;
          }
          if (!entry.isFile()) continue;
          if (extensions && !extensions.has(path.extname(entry.name).toLowerCase())) continue;
          const found = this.stat(relative);
          if (!found || found.size > MAX_CODE_FILE_BYTES) continue;
          if (files.length >= maxFiles) { truncated = true; break; }
          files.push(found);
        }
      }
      return { files, truncated };
    },
  };
}
