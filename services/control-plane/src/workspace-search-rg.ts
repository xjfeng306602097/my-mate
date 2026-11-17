import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import { FILE_TYPE_EXTENSIONS } from "./workspace-search-glob.js";
import type { SearchHit, WorkspaceSearchArgs } from "./workspace-search.js";

const DEFAULT_IGNORED = ["node_modules", ".git", ".hg", ".svn", "dist", "build", "coverage", ".next", ".turbo", "target", "__pycache__", ".venv", "venv"];
let resolved: string | null | undefined;

/** MY_MATE_RIPGREP_PATH, then the @vscode/ripgrep binary; null when neither exists. */
export function resolveRipgrepPath(): string | null {
  const override = process.env.MY_MATE_RIPGREP_PATH?.trim();
  if (override) return fs.existsSync(override) ? override : null;
  if (process.env.MY_MATE_RIPGREP === "off") return null;
  if (resolved !== undefined) return resolved;
  resolved = null;
  try {
    const require = createRequire(import.meta.url);
    const binary = process.platform === "win32" ? "rg.exe" : "rg";
    const candidate = require.resolve(`@vscode/ripgrep-${process.platform}-${process.env.npm_config_arch || process.arch}/bin/${binary}`);
    // Packaged Electron builds unpack the binary next to app.asar.
    const unpacked = candidate.replace(/app\.asar([/\x5c])/u, "app.asar.unpacked$1");
    resolved = fs.existsSync(unpacked) ? unpacked : fs.existsSync(candidate) ? candidate : null;
  } catch { /* fall back to JS */ }
  if (resolved && !fs.existsSync(resolved)) resolved = null;
  return resolved;
}

/** Runs ripgrep with argv (no shell). Returns null when rg cannot serve the request (caller falls back to JS). */
export async function runRipgrep(input: {
  rgPath: string; cwd: string; prefix: string; pattern: string; args: WorkspaceSearchArgs; includeIgnored: boolean;
  tick: () => void; timeoutMs?: number;
}): Promise<Map<string, { hits: SearchHit[]; count: number }> | null> {
  const { args } = input;
  const argv = ["--json", "--no-config", "--no-follow", "--no-require-git", "--sort", "path", "--max-filesize", "1M", "--no-messages", "--threads", "2"];
  if (args.literal) argv.push("-F");
  if (args.caseInsensitive) argv.push("-i"); else argv.push("-s");
  if (args.before) argv.push("-B", String(args.before));
  if (args.after) argv.push("-A", String(args.after));
  for (const glob of args.glob || []) argv.push("-g", glob);
  if (args.type) for (const ext of FILE_TYPE_EXTENSIONS[args.type] || [args.type.replace(/^\./u, "")]) argv.push("-g", `*.${ext}`);
  for (const glob of args.excludeGlob || []) argv.push("-g", `!${glob}`);
  if (!input.includeIgnored) for (const dir of DEFAULT_IGNORED) argv.push("-g", `!${dir}/`);
  argv.push("-e", input.pattern, "--", ".");
  const output = await new Promise<string | null>((resolve) => {
    const child = spawn(input.rgPath, argv, { cwd: input.cwd, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => { child.kill(); resolve(null); }, input.timeoutMs || 30_000);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024 * 1024) { child.kill(); clearTimeout(timer); resolve(null); return; }
      chunks.push(chunk);
    });
    child.on("error", () => { clearTimeout(timer); resolve(null); });
    child.on("close", (code) => { clearTimeout(timer); resolve(code === 0 || code === 1 ? Buffer.concat(chunks).toString("utf8") : null); });
  });
  input.tick();
  if (output === null) return null;
  const perFile = new Map<string, { lines: Map<number, string>; matches: number[] }>();
  for (const raw of output.split("\n")) {
    if (!raw) continue;
    let event: { type: string; data: { path?: { text?: string }; line_number?: number; lines?: { text?: string } } };
    try { event = JSON.parse(raw); } catch { continue; }
    if (event.type !== "match" && event.type !== "context") continue;
    const file = event.data.path?.text?.replace(/^\.[\\/]/u, "").replace(/\\/gu, "/");
    const text = event.data.lines?.text;
    const line = event.data.line_number;
    if (!file || text === undefined || !line) continue;
    const entry = perFile.get(file) || { lines: new Map<number, string>(), matches: [] as number[] };
    entry.lines.set(line, text.replace(/\r?\n$/u, ""));
    if (event.type === "match") entry.matches.push(line);
    perFile.set(file, entry);
  }
  const result = new Map<string, { hits: SearchHit[]; count: number }>();
  const slice = (entry: { lines: Map<number, string> }, from: number, to: number): string[] => {
    const out: string[] = [];
    for (let n = from; n <= to; n += 1) { const l = entry.lines.get(n); if (l !== undefined) out.push(l.slice(0, 500)); }
    return out;
  };
  for (const file of [...perFile.keys()].sort()) {
    const entry = perFile.get(file)!;
    const relative = input.prefix ? `${input.prefix}/${file}` : file;
    const hits = entry.matches.map((line): SearchHit => {
      const hit: SearchHit = { path: relative, line, preview: entry.lines.get(line)!.trim().slice(0, 500) };
      if (args.before) hit.before = slice(entry, Math.max(1, line - args.before), line - 1);
      if (args.after) hit.after = slice(entry, line + 1, line + args.after);
      return hit;
    });
    result.set(relative, { hits, count: entry.matches.length });
  }
  return result;
}
