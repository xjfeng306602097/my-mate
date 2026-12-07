import fs from "node:fs";
import path from "node:path";
import type tsTypes from "typescript";
import { CodeToolError, requireTypeScript, type CodeFileView } from "./workspace-code-files.js";

export const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
export const MAX_PROJECT_FILES = 1500;
const ROOT_LIST_TTL_MS = 5_000;
const MAX_CACHED_WORKSPACES = 4;

type TS = typeof tsTypes;
declare namespace ts {
  type IScriptSnapshot = tsTypes.IScriptSnapshot;
  type LanguageService = tsTypes.LanguageService;
  type CompilerOptions = tsTypes.CompilerOptions;
  type LanguageServiceHost = tsTypes.LanguageServiceHost;
}

interface CachedFile { version: string; text: string; snapshot: ts.IScriptSnapshot }

export interface CodeIntelProject {
  service: ts.LanguageService;
  view: CodeFileView;
  deadline: number;
  rootNames: string[];
  truncated: boolean;
  toRelative(absolute: string): string | null;
}

interface WorkspaceState {
  files: Map<string, CachedFile>;
  rootNames: string[];
  truncated: boolean;
  listedAt: number;
  options: ts.CompilerOptions;
  service: ts.LanguageService;
  current: { view: CodeFileView; deadline: number };
  tsconfigVersion: string;
}

const states = new Map<string, WorkspaceState>();

function normalizeFs(value: string): string {
  return value.replaceAll("\\", "/");
}

function loadCompilerOptions(ts: TS, view: CodeFileView): { options: ts.CompilerOptions; version: string } {
  const defaults: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowJs: true, checkJs: false, strict: true, noEmit: true, skipLibCheck: true, esModuleInterop: true, jsx: ts.JsxEmit.Preserve,
  };
  const entry = view.stat("tsconfig.json");
  const text = entry ? view.read("tsconfig.json") : null;
  if (!entry || text === null) return { options: defaults, version: "none" };
  const parsed = ts.parseConfigFileTextToJson("tsconfig.json", text);
  if (!parsed.config) return { options: defaults, version: `${entry.mtimeMs}:${entry.size}` };
  const config = ts.parseJsonConfigFileContent(
    { ...parsed.config, files: [], include: [] }, ts.sys, view.root, { noEmit: true, allowJs: true }, path.join(view.root, "tsconfig.json"),
  );
  return { options: { ...defaults, ...config.options, noEmit: true, incremental: false, composite: false }, version: `${entry.mtimeMs}:${entry.size}` };
}

function createState(ts: TS, view: CodeFileView): WorkspaceState {
  const libDirectory = path.dirname(ts.getDefaultLibFilePath({}));
  const loaded = loadCompilerOptions(ts, view);
  const state = {
    files: new Map<string, CachedFile>(), rootNames: [], truncated: false, listedAt: 0, options: loaded.options,
    current: { view, deadline: Date.now() }, tsconfigVersion: loaded.version,
  } as unknown as WorkspaceState;
  const root = view.root;
  const insideRoot = (absolute: string): string | null => {
    const relative = path.relative(root, absolute);
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? normalizeFs(relative) : null;
  };
  const isTypeResolutionPath = (relative: string): boolean =>
    relative.split("/").includes("node_modules") && /(\.d\.[cm]?ts|package\.json|\.json)$/u.test(relative);
  const readText = (absolute: string): string | undefined => {
    const relative = insideRoot(absolute);
    if (relative === null) {
      return normalizeFs(absolute).startsWith(normalizeFs(libDirectory)) && fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : undefined;
    }
    if (isTypeResolutionPath(relative)) {
      const entry = state.current.view.typeResolutionFile(relative);
      if (!entry || entry.size >= 2_000_000) return undefined;
      try { return fs.readFileSync(entry.absolute, "utf8"); } catch { return undefined; }
    }
    return state.current.view.read(relative) ?? undefined;
  };
  const versionOf = (absolute: string): string => {
    try { const s = fs.statSync(absolute); return `${s.mtimeMs}:${s.size}`; } catch { return "missing"; }
  };
  const host: ts.LanguageServiceHost = {
    getCompilationSettings: () => state.options,
    getScriptFileNames: () => state.rootNames,
    getScriptVersion: (name) => versionOf(name),
    getScriptSnapshot(name) {
      const version = versionOf(name);
      const cached = state.files.get(name);
      if (cached && cached.version === version) return cached.snapshot;
      const text = readText(name);
      if (text === undefined) return undefined;
      const entry = { version, text, snapshot: ts.ScriptSnapshot.fromString(text) };
      state.files.set(name, entry);
      return entry.snapshot;
    },
    getCurrentDirectory: () => root,
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
    fileExists(name) {
      const relative = insideRoot(name);
      if (relative === null) return normalizeFs(name).startsWith(normalizeFs(libDirectory)) && fs.existsSync(name);
      return isTypeResolutionPath(relative) ? state.current.view.typeResolutionFile(relative) !== null : state.current.view.stat(relative) !== null;
    },
    readFile: readText,
    directoryExists: (name) => { try { return fs.statSync(name).isDirectory(); } catch { return false; } },
    getDirectories: (name) => { try { return fs.readdirSync(name, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } },
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    getCancellationToken: () => ({
      isCancellationRequested: () => Date.now() > state.current.deadline,
      throwIfCancellationRequested() { if (Date.now() > state.current.deadline) throw new ts.OperationCanceledException(); },
    }),
  };
  state.service = ts.createLanguageService(host, ts.createDocumentRegistry(ts.sys.useCaseSensitiveFileNames, root));
  return state;
}

export function openCodeIntelProject(view: CodeFileView, timeoutMs: number, subtree?: string): CodeIntelProject {
  const ts = requireTypeScript();
  // The language service caches source snapshots, so separate read grants and index roots.
  const cacheKey = JSON.stringify([view.root, view.scopeKey, subtree ?? null]);
  let state = states.get(cacheKey);
  const tsconfig = loadCompilerOptions(ts, view);
  if (!state || state.tsconfigVersion !== tsconfig.version) {
    state?.service.dispose();
    state = createState(ts, view);
    if (states.size >= MAX_CACHED_WORKSPACES) {
      const oldest = states.keys().next().value as string;
      states.get(oldest)?.service.dispose();
      states.delete(oldest);
    }
    states.set(cacheKey, state);
  }
  state.current = { view, deadline: Date.now() + timeoutMs };
  if (Date.now() - state.listedAt > ROOT_LIST_TTL_MS) {
    const listed = view.list({ subtree, maxFiles: MAX_PROJECT_FILES, deadline: state.current.deadline, extensions: TS_EXTENSIONS });
    state.rootNames = listed.files.map((f) => f.absolute);
    state.truncated = listed.truncated;
    state.listedAt = Date.now();
  }
  const root = view.root;
  const owner = state;
  return {
    service: owner.service, view, deadline: owner.current.deadline, rootNames: owner.rootNames, truncated: owner.truncated,
    toRelative(absolute) {
      const relative = path.relative(root, absolute);
      return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? normalizeFs(relative) : null;
    },
  };
}

export function ensureRootFile(project: CodeIntelProject, absolute: string): void {
  if (!project.rootNames.includes(absolute)) project.rootNames.push(absolute);
}

export function timeBoxed<T>(action: () => T): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof requireTypeScript().OperationCanceledException) {
      throw new CodeToolError("workspace_code_intel_timeout", "The TypeScript analysis exceeded its time budget; retry with a narrower path.");
    }
    throw error;
  }
}
