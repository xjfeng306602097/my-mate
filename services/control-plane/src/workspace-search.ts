import fs from "node:fs";
import path from "node:path";
import { runRipgrep } from "./workspace-search-rg.js";
import { compileGlobs, FILE_TYPE_EXTENSIONS, GitignoreSet, type GlobMatcher } from "./workspace-search-glob.js";

export const SEARCH_MAX_FILE_BYTES = 1024 * 1024;
export const SEARCH_MAX_OUTPUT_CHARS = 48 * 1024;
const DEFAULT_IGNORED_DIRECTORIES = new Set(["node_modules", ".git", ".hg", ".svn", "dist", "build", "coverage", ".next", ".turbo", "target", "__pycache__", ".venv", "venv"]);

export interface WorkspaceSearchArgs {
  pattern?: string;
  query?: string;
  literal?: boolean;
  caseInsensitive?: boolean;
  glob?: string[];
  excludeGlob?: string[];
  type?: string;
  outputMode?: "content" | "files_with_matches" | "count";
  after?: number;
  before?: number;
  multiline?: boolean;
  headLimit?: number;
  offset?: number;
  maxResults?: number;
}

export interface SearchHit { path: string; line: number | null; preview: string; before?: string[]; after?: string[] }

export class SearchArgumentError extends Error {}

export function normalizeSearchArgs(raw: Record<string, unknown>): WorkspaceSearchArgs {
  const list = (value: unknown): string[] | undefined => {
    const items = (Array.isArray(value) ? value : typeof value === "string" ? [value] : []).filter((item): item is string => typeof item === "string" && !!item.trim());
    return items.length ? items.slice(0, 20) : undefined;
  };
  const int = (value: unknown, max: number): number | undefined => typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(max, Math.trunc(value))) : undefined;
  const context = int(raw.context ?? raw["-C"], 20);
  const mode = raw.output_mode;
  return {
    pattern: typeof raw.pattern === "string" ? raw.pattern : undefined,
    query: typeof raw.query === "string" ? raw.query : undefined,
    literal: raw.literal === true,
    caseInsensitive: raw.case_insensitive === true || raw["-i"] === true,
    glob: list(raw.glob),
    excludeGlob: list(raw.exclude_glob),
    type: typeof raw.type === "string" ? raw.type.toLowerCase() : undefined,
    outputMode: mode === "files_with_matches" || mode === "count" ? mode : "content",
    after: int(raw.after ?? raw["-A"], 20) ?? context,
    before: int(raw.before ?? raw["-B"], 20) ?? context,
    multiline: raw.multiline === true,
    headLimit: int(raw.head_limit, 1000),
    offset: int(raw.offset, 100_000),
    maxResults: int(raw.max_results, 1000),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function buildSearchRegex(args: WorkspaceSearchArgs): { regex: RegExp; legacy: boolean } {
  const legacy = !args.pattern?.trim() && !!args.query?.trim();
  const source = (args.pattern?.trim() ? args.pattern : args.query || "").slice(0, 1000);
  if (!source.trim()) throw new SearchArgumentError("A bounded search pattern is required.");
  const literal = legacy || args.literal === true;
  const flags = `gu${legacy || args.caseInsensitive ? "i" : ""}${args.multiline ? "ms" : ""}`;
  try {
    return { regex: new RegExp(literal ? escapeRegExp(legacy ? source.trim() : source) : source, flags), legacy };
  } catch (error) {
    throw new SearchArgumentError(`Invalid regular expression: ${(error as Error).message}`);
  }
}

export interface SearchFileFilter {
  include: GlobMatcher[];
  exclude: GlobMatcher[];
  extensions: Set<string> | null;
}

export function buildFileFilter(args: WorkspaceSearchArgs): SearchFileFilter {
  let extensions: Set<string> | null = null;
  if (args.type) {
    const known = FILE_TYPE_EXTENSIONS[args.type];
    extensions = new Set(known || [args.type.replace(/^\./u, "")]);
  }
  return { include: compileGlobs(args.glob || []), exclude: compileGlobs(args.excludeGlob || []), extensions };
}

export function fileAccepted(relative: string, filter: SearchFileFilter): boolean {
  if (filter.extensions) {
    const ext = path.extname(relative).slice(1).toLowerCase();
    if (!filter.extensions.has(ext)) return false;
  }
  if (filter.include.length && !filter.include.some((matcher) => matcher.test(relative))) return false;
  return !filter.exclude.some((matcher) => matcher.test(relative));
}

export interface WalkedFile { relative: string; absolute: string; size: number; mtimeMs: number }

export interface WalkOptions {
  root: string;
  startAbsolute: string;
  /** Include ignored directories (explicit search inside node_modules etc.). */
  includeIgnored: boolean;
  canTraverse: (relative: string) => boolean;
  canRead: (relative: string) => boolean;
  tick: () => void;
  maxFiles: number;
  maxDirectories: number;
}

/** Deterministic walk (sorted entries), no symlinks, honoring .gitignore and default ignored dirs. */
export async function walkWorkspaceFiles(options: WalkOptions, visit: (file: WalkedFile) => boolean | void): Promise<{ truncated: boolean; files: number; directories: number }> {
  const ignore = new GitignoreSet();
  const rootRel = path.relative(options.root, options.startAbsolute).split(path.sep).join("/");
  // Ancestors' .gitignore files apply to a subtree search too.
  const ancestors: string[] = [""];
  for (const segment of rootRel.split("/").filter(Boolean)) ancestors.push(ancestors.at(-1) ? `${ancestors.at(-1)}/${segment}` : segment);
  for (const base of ancestors) {
    try { ignore.add(base, fs.readFileSync(path.join(options.root, base, ".gitignore"), "utf8")); } catch { /* absent */ }
  }
  let files = 0;
  let directories = 0;
  let truncated = false;
  const stack = [options.startAbsolute];
  while (stack.length) {
    options.tick();
    if (++directories > options.maxDirectories) { truncated = true; break; }
    const directory = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = (await fs.promises.readdir(directory, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)); } catch { continue; }
    const base = path.relative(options.root, directory).split(path.sep).join("/");
    if (directory !== options.startAbsolute || !ancestors.includes(base)) {
      try { ignore.add(base, fs.readFileSync(path.join(directory, ".gitignore"), "utf8")); } catch { /* absent */ }
    }
    const subdirectories: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(directory, entry.name);
      const relative = base ? `${base}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!options.includeIgnored && (DEFAULT_IGNORED_DIRECTORIES.has(entry.name.toLowerCase()) || ignore.ignored(relative, true))) continue;
        if (options.canTraverse(relative)) subdirectories.push(absolute);
        continue;
      }
      if (!entry.isFile() || !options.canRead(relative)) continue;
      if (!options.includeIgnored && ignore.ignored(relative, false)) continue;
      if (++files > options.maxFiles) { truncated = true; stack.length = 0; break; }
      let stat: fs.Stats;
      try { stat = await fs.promises.stat(absolute); } catch { continue; }
      if (visit({ relative, absolute, size: stat.size, mtimeMs: stat.mtimeMs }) === false) { stack.length = 0; break; }
    }
    for (let i = subdirectories.length - 1; i >= 0; i -= 1) stack.push(subdirectories[i]!);
  }
  return { truncated, files, directories };
}

export function readSearchableText(absolute: string, size: number): string | null {
  if (size > SEARCH_MAX_FILE_BYTES) return null;
  let buffer: Buffer;
  try { buffer = fs.readFileSync(absolute); } catch { return null; }
  if (buffer.includes(0)) return null;
  return buffer.toString("utf8");
}

/** Match one file's text. Returns hits (one per matching line, or per match when multiline). */
export function matchText(text: string, regex: RegExp, args: WorkspaceSearchArgs, relative: string, cap: number): { count: number; hits: SearchHit[] } {
  regex.lastIndex = 0;
  const lines = text.split(/\r?\n/u);
  const hits: SearchHit[] = [];
  const before = args.before || 0;
  const after = args.after || 0;
  const make = (index: number, preview: string): SearchHit => {
    const hit: SearchHit = { path: relative, line: index + 1, preview: preview.trim().slice(0, 500) };
    if (before) hit.before = lines.slice(Math.max(0, index - before), index).map((l) => l.slice(0, 500));
    if (after) hit.after = lines.slice(index + 1, index + 1 + after).map((l) => l.slice(0, 500));
    return hit;
  };
  let count = 0;
  if (args.multiline) {
    const starts: number[] = [0];
    for (let i = 0; i < text.length; i += 1) if (text[i] === "\n") starts.push(i + 1);
    for (const match of text.matchAll(regex)) {
      if (match[0] === "") continue;
      count += 1;
      if (hits.length < cap) {
        let lo = 0;
        let hi = starts.length - 1;
        while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid]! <= match.index!) lo = mid; else hi = mid - 1; }
        hits.push(make(lo, match[0].split(/\r?\n/u)[0]!));
      }
    }
    return { count, hits };
  }
  for (let index = 0; index < lines.length; index += 1) {
    regex.lastIndex = 0;
    if (!regex.test(lines[index]!)) continue;
    count += 1;
    if (hits.length < cap) hits.push(make(index, lines[index]!));
  }
  return { count, hits };
}

export interface RunSearchInput {
  args: WorkspaceSearchArgs;
  walk: WalkOptions;
  /** ripgrep binary; its results are filtered through walk.canTraverse/canRead. */
  rgPath?: string | null;
}

function scopeAllowsRipgrepResult(file: string, walk: WalkOptions): boolean {
  const segments = file.split("/");
  for (let index = 1; index < segments.length; index += 1) {
    if (!walk.canTraverse(segments.slice(0, index).join("/"))) return false;
  }
  return walk.canRead(file);
}

export async function runWorkspaceSearch(input: RunSearchInput): Promise<Record<string, unknown>> {
  const { regex, legacy } = buildSearchRegex(input.args);
  const filter = buildFileFilter(input.args);
  const mode = input.args.outputMode || "content";
  const limit = Math.min(1000, input.args.headLimit || input.args.maxResults || (legacy ? 100 : 250));
  const offset = input.args.offset || 0;
  const wanted = offset + limit;
  const legacyName = legacy ? (input.args.query || "").trim().toLowerCase() : "";
  const hits: SearchHit[] = [];
  const counts: Array<{ path: string; count: number }> = [];
  const matchedFiles: string[] = [];
  let produced = 0;
  let scanned = 0;
  let yielded = 0;
  if (input.rgPath && !legacy && !input.args.multiline) {
    const prefix = path.relative(input.walk.root, input.walk.startAbsolute).split(path.sep).join("/");
    const found = await runRipgrep({ rgPath: input.rgPath, cwd: input.walk.startAbsolute, prefix, pattern: input.args.pattern!, args: input.args,
      includeIgnored: input.walk.includeIgnored, tick: input.walk.tick });
    if (found) {
      for (const [file, entry] of found) {
        // rg does not know agent scopes or sensitive-path denials; apply the same
        // traverse/read policy as the JS walk before any match is counted or returned.
        if (!scopeAllowsRipgrepResult(file, input.walk)) continue;
        if (mode === "count") { produced += 1; if (produced > offset && counts.length < limit) counts.push({ path: file, count: entry.count }); }
        else if (mode === "files_with_matches") { produced += 1; if (produced > offset && matchedFiles.length < limit) matchedFiles.push(file); }
        else for (const hit of entry.hits) { produced += 1; if (produced > offset && hits.length < limit) hits.push(hit); }
      }
      return finishSearch(input, mode, { hits, counts, matchedFiles }, { scanned: found.size, directories: 0, truncated: produced > wanted, offset, engine: "ripgrep" });
    }
  }
  const walked = await walkWorkspaceFiles(input.walk, (file) => {
    if (!fileAccepted(file.relative, filter)) return;
    scanned += 1;
    if (legacyName && path.posix.basename(file.relative).toLowerCase().includes(legacyName)) {
      produced += 1;
      if (produced > offset && hits.length < limit) hits.push({ path: file.relative, line: null, preview: path.posix.basename(file.relative) });
    }
    const text = readSearchableText(file.absolute, file.size);
    if (text === null) return;
    if (++yielded % 50 === 0) input.walk.tick();
    const { count, hits: fileHits } = matchText(text, regex, input.args, file.relative, mode === "content" ? wanted : 0);
    if (!count) return;
    if (mode === "count") { produced += 1; if (produced > offset && counts.length < limit) counts.push({ path: file.relative, count }); }
    else if (mode === "files_with_matches") { produced += 1; if (produced > offset && matchedFiles.length < limit) matchedFiles.push(file.relative); }
    else for (const hit of fileHits) { produced += 1; if (produced > offset && hits.length < limit) hits.push(hit); }
    if (produced >= wanted + 1) return false;
  });
  return finishSearch(input, mode, { hits, counts, matchedFiles }, { scanned, directories: walked.directories, truncated: walked.truncated || produced > wanted, offset, engine: "js" });
}

function finishSearch(input: RunSearchInput, mode: string, found: { hits: SearchHit[]; counts: Array<{ path: string; count: number }>; matchedFiles: string[] },
  meta: { scanned: number; directories: number; truncated: boolean; offset: number; engine: string }): Record<string, unknown> {
  const base = { ok: true, root: ".", pattern: input.args.pattern || input.args.query, output_mode: mode, scanned_files: meta.scanned, searched_directories: meta.directories, truncated: meta.truncated, offset: meta.offset, engine: meta.engine };
  if (mode === "files_with_matches") return { ...base, files: found.matchedFiles, results: found.matchedFiles.map((p) => ({ path: p, line: null, preview: "" })) };
  if (mode === "count") return { ...base, counts: found.counts, total_matches: found.counts.reduce((n, c) => n + c.count, 0), results: [] };
  return { ...base, results: boundResults(found.hits) };
}

function boundResults(hits: SearchHit[]): SearchHit[] {
  let size = 0;
  const out: SearchHit[] = [];
  for (const hit of hits) {
    size += JSON.stringify(hit).length;
    if (size > SEARCH_MAX_OUTPUT_CHARS) break;
    out.push(hit);
  }
  return out;
}

export async function runWorkspaceGlob(input: { patterns: string[]; walk: WalkOptions; limit?: number }): Promise<Record<string, unknown>> {
  const matchers = compileGlobs(input.patterns);
  const found: WalkedFile[] = [];
  const walked = await walkWorkspaceFiles(input.walk, (file) => {
    if (matchers.some((m) => m.test(file.relative))) found.push(file);
  });
  const limit = Math.min(500, Math.max(1, input.limit || 200));
  found.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.relative < b.relative ? -1 : 1));
  return { ok: true, root: ".", pattern: input.patterns, files: found.slice(0, limit).map((f) => f.relative), total: found.length, truncated: walked.truncated || found.length > limit };
}
