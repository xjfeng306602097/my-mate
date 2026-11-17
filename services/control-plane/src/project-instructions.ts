import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Instruction files in priority order (first = highest priority, rendered first). */
export const DEFAULT_INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", ".my-mate/instructions.md"] as const;
export const MAX_INSTRUCTION_TOTAL_BYTES = 32 * 1024;
export const MAX_INSTRUCTION_FILE_BYTES = 16 * 1024;
export const MAX_IMPORT_DEPTH = 5;

export interface InstructionSource {
  /** Display label, e.g. "AGENTS.md" or "packages/a/AGENTS.md" or "~/.my-mate/AGENTS.md". */
  label: string;
  file: string;
  scope: "global" | "workspace" | "nested";
  mtimeMs: number;
}

export interface ProjectInstructions {
  text: string | null;
  hash: string | null;
  sources: InstructionSource[];
  truncated: boolean;
}

export interface ProjectInstructionOptions {
  /** Working subdirectory relative to (and inside) the root. */
  cwd?: string;
  fileNames?: readonly string[];
  globalDir?: string | null;
  maxTotalBytes?: number;
}

function globalInstructionDir(): string {
  const base = process.env.MY_MATE_DATA_DIR?.trim();
  return base ? path.join(base, "instructions") : path.join(os.homedir(), ".my-mate");
}

function insideRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function readTextFile(file: string, limit: number): { text: string; clipped: boolean; omitted: number } | null {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const fd = fs.openSync(file, "r");
    try {
      const size = Math.min(stat.size, limit);
      const buffer = Buffer.alloc(size);
      fs.readSync(fd, buffer, 0, size, 0);
      if (buffer.includes(0)) return null;
      return { text: buffer.toString("utf8"), clipped: stat.size > limit, omitted: Math.max(0, stat.size - limit) };
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

/** Expand `@relative/path` import lines (own line or inline token), bounded depth, confined to root. */
function expandImports(text: string, file: string, root: string, depth: number, seen: Set<string>): string {
  if (depth >= MAX_IMPORT_DEPTH) return text;
  return text.split(/\r?\n/u).map((line) => {
    const match = /^\s*@(\.{0,2}\/?[\w.\-/]+)\s*$/u.exec(line);
    if (!match) return line;
    const target = path.resolve(path.dirname(file), match[1]!);
    if (!insideRoot(root, target) || seen.has(target)) return line;
    const real = (() => { try { return fs.realpathSync(target); } catch { return null; } })();
    if (!real || !insideRoot(fs.realpathSync(root), real)) return line;
    const imported = readTextFile(target, MAX_INSTRUCTION_FILE_BYTES);
    if (!imported) return line;
    seen.add(target);
    return expandImports(imported.text, target, root, depth + 1, seen).trimEnd();
  }).join("\n");
}

function directoriesFromRootTo(root: string, cwd: string | undefined): string[] {
  const dirs = [root];
  if (!cwd || cwd === ".") return dirs;
  const target = path.resolve(root, cwd);
  if (!insideRoot(root, target)) return dirs;
  let current = root;
  for (const segment of path.relative(root, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    dirs.push(current);
  }
  return dirs;
}

export function loadProjectInstructions(root: string, options: ProjectInstructionOptions = {}): ProjectInstructions {
  const names = options.fileNames || DEFAULT_INSTRUCTION_FILES;
  const maxTotal = options.maxTotalBytes ?? MAX_INSTRUCTION_TOTAL_BYTES;
  const resolvedRoot = path.resolve(root);
  const candidates: Array<{ file: string; label: string; scope: InstructionSource["scope"]; boundary: string }> = [];
  const globalDir = options.globalDir === undefined ? globalInstructionDir() : options.globalDir;
  if (globalDir) {
    for (const name of names) candidates.push({ file: path.join(globalDir, path.basename(name)), label: `~/.my-mate/${path.basename(name)}`, scope: "global", boundary: globalDir });
  }
  for (const dir of directoriesFromRootTo(resolvedRoot, options.cwd)) {
    for (const name of names) {
      const file = path.join(dir, name);
      const label = path.relative(resolvedRoot, file).split(path.sep).join("/");
      candidates.push({ file, label, scope: dir === resolvedRoot ? "workspace" : "nested", boundary: resolvedRoot });
    }
  }
  const sources: InstructionSource[] = [];
  const blocks: string[] = [];
  let used = 0;
  let truncated = false;
  for (const candidate of candidates) {
    const loaded = readTextFile(candidate.file, MAX_INSTRUCTION_FILE_BYTES);
    if (!loaded || !loaded.text.trim()) continue;
    let body = expandImports(loaded.text, candidate.file, candidate.boundary, 0, new Set([candidate.file])).trim();
    let clipped = loaded.clipped;
    let omitted = loaded.omitted;
    const remaining = maxTotal - used;
    if (remaining <= 0) { truncated = true; break; }
    if (Buffer.byteLength(body) > remaining) {
      const kept = Buffer.from(body).subarray(0, remaining).toString("utf8");
      omitted += Buffer.byteLength(body) - Buffer.byteLength(kept);
      body = kept; clipped = true;
    }
    if (clipped) { truncated = true; body += "\n[Instructions truncated]"; }
    used += Buffer.byteLength(body);
    blocks.push(`Project instructions from ${candidate.label} — follow them unless the user overrides:\n${body}`);
    sources.push({ label: candidate.label, file: candidate.file, scope: candidate.scope, mtimeMs: fs.statSync(candidate.file).mtimeMs });
  }
  if (!blocks.length) return { text: null, hash: null, sources: [], truncated: false };
  const text = blocks.join("\n\n");
  return { text, hash: createHash("sha256").update(text).digest("hex"), sources, truncated };
}

/**
 * Loading reads at most a handful of small files, so every call reloads: new,
 * edited and deleted files are picked up immediately. Cache stability comes from
 * `hash` (equal content => byte-identical text), which keeps the stable prompt
 * prefix unchanged until the instruction content really changes.
 */
export function loadProjectInstructionsCached(root: string, options: ProjectInstructionOptions = {}): ProjectInstructions {
  return loadProjectInstructions(root, options);
}
