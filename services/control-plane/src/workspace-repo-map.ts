import { CodeToolError, createCodeFileView } from "./workspace-code-files.js";
import { extractSymbols, identifierCounts, REPO_MAP_EXTENSIONS, type RepoSymbol } from "./workspace-repo-symbols.js";
import type { WorkspacePathScope } from "./workspace-scope-policy.js";

const DEFAULT_MAX_TOKENS = 2000;
const MAX_TOKENS_CAP = 8000;
const MAX_FILES = 2000;
const MAX_SYMBOLS_PER_FILE = 40;
const TIMEOUT_MS = 15_000;
const MAX_CACHED_ROOTS = 4;

interface FileInfo { signature: string; symbols: RepoSymbol[]; counts: Map<string, number> }
const caches = new Map<string, Map<string, FileInfo>>();

export interface RepoMapInput {
  root: string;
  scopes: WorkspacePathScope[];
  args: Record<string, unknown>;
  normalizePath: (value: unknown) => string;
}

function focusTerms(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return list.map((item) => String(item).trim().replaceAll("\\", "/").toLowerCase()).filter(Boolean).slice(0, 20);
}

export function renderRepoMapLine(symbol: RepoSymbol): string {
  return `  ${symbol.kind} ${symbol.name}(${symbol.line})`;
}

export function buildRepoMap(input: RepoMapInput): Record<string, unknown> {
  const maxTokens = Math.min(MAX_TOKENS_CAP, Math.max(200, Math.floor(Number(input.args.max_tokens) || DEFAULT_MAX_TOKENS)));
  const subtree = input.args.path === undefined || input.args.path === "" ? "." : input.normalizePath(input.args.path);
  const focus = focusTerms(input.args.focus);
  const view = createCodeFileView(input.root, input.scopes);
  const deadline = Date.now() + TIMEOUT_MS;
  // Ranking uses the whole workspace so a subtree map still reflects cross-references.
  const listed = view.list({ maxFiles: MAX_FILES, deadline, extensions: REPO_MAP_EXTENSIONS });
  let cache = caches.get(view.root);
  if (!cache) {
    if (caches.size >= MAX_CACHED_ROOTS) caches.delete(caches.keys().next().value as string);
    cache = new Map();
    caches.set(view.root, cache);
  }
  const live = new Set<string>();
  let timedOut = false;
  for (const file of listed.files) {
    live.add(file.path);
    const signature = `${file.mtimeMs}:${file.size}`;
    if (cache.get(file.path)?.signature === signature) continue;
    if (Date.now() > deadline) { timedOut = true; break; }
    const text = view.read(file.path);
    if (text === null) continue;
    cache.set(file.path, { signature, symbols: extractSymbols(file.path, text), counts: identifierCounts(text) });
  }
  for (const key of cache.keys()) if (!live.has(key)) cache.delete(key);

  const totals = new Map<string, number>();
  for (const info of cache.values()) for (const [name, n] of info.counts) totals.set(name, (totals.get(name) ?? 0) + n);
  const prefix = subtree === "." ? "" : `${subtree}/`;
  const ranked: Array<{ path: string; score: number; symbols: RepoSymbol[] }> = [];
  for (const [file, info] of cache) {
    if (prefix && !file.startsWith(prefix)) continue;
    if (!info.symbols.length) continue;
    let score = 0;
    for (const symbol of info.symbols) {
      if (!symbol.exported || symbol.kind === "method") continue;
      score += Math.max(0, (totals.get(symbol.name) ?? 0) - (info.counts.get(symbol.name) ?? 0));
    }
    const lowerPath = file.toLowerCase();
    for (const term of focus) {
      if (lowerPath.includes(term)) score += 1000;
      else if (info.symbols.some((s) => s.name.toLowerCase().includes(term))) score += 200;
    }
    ranked.push({ path: file, score, symbols: info.symbols });
  }
  ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  const budgetChars = maxTokens * 4;
  const lines: string[] = [];
  let used = 0;
  let shown = 0;
  for (const entry of ranked) {
    const chosen = [...entry.symbols].sort((a, b) => Number(b.exported) - Number(a.exported) || a.line - b.line).slice(0, MAX_SYMBOLS_PER_FILE).sort((a, b) => a.line - b.line);
    const block = [`${entry.path}:`, ...chosen.map(renderRepoMapLine)].join("\n") + "\n";
    if (used + block.length > budgetChars) {
      if (shown > 0) break;
      lines.push(block.slice(0, budgetChars));
      used = budgetChars;
      shown += 1;
      break;
    }
    lines.push(block);
    used += block.length;
    shown += 1;
  }
  const map = lines.join("");
  if (!ranked.length && prefix && !view.list({ subtree, maxFiles: 1, deadline }).files.length) {
    throw new CodeToolError("workspace_path_not_found", `No indexable source files under ${subtree}.`);
  }
  return {
    ok: true, path: subtree, map, files_shown: shown, files_indexed: ranked.length, estimated_tokens: Math.ceil(used / 4),
    truncated: shown < ranked.length || listed.truncated || timedOut,
    note: shown < ranked.length ? "Lower-ranked files omitted; pass path or focus to see more." : undefined,
  };
}
