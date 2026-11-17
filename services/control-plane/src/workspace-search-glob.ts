/** Small glob and .gitignore matchers (no dependency). Paths use "/" separators. */

function escapeRegex(ch: string): string {
  return /[\\^$.*+?()[\]{}|]/u.test(ch) ? `\\${ch}` : ch;
}

export function globToRegexSource(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        i += 1;
        if (glob[i + 1] === "/") { i += 1; out += "(?:.*/)?"; } else out += ".*";
      } else out += "[^/]*";
    } else if (ch === "?") out += "[^/]";
    else if (ch === "{") {
      const end = glob.indexOf("}", i);
      if (end < 0) { out += "\\{"; continue; }
      out += `(?:${glob.slice(i + 1, end).split(",").map((part) => globToRegexSource(part)).join("|")})`;
      i = end;
    } else if (ch === "[") {
      const end = glob.indexOf("]", i + 2);
      if (end < 0) { out += "\\["; continue; }
      let body = glob.slice(i + 1, end);
      if (body.startsWith("!")) body = `^${body.slice(1)}`;
      out += `[${body.replace(/\\/gu, "\\\\")}]`;
      i = end;
    } else out += escapeRegex(ch);
  }
  return out;
}

export interface GlobMatcher { test(relativePath: string): boolean }

/** Patterns without "/" match the basename at any depth (ripgrep/gitignore style). */
export function compileGlob(pattern: string): GlobMatcher {
  let glob = pattern.trim().replace(/\\/gu, "/");
  const anchored = glob.startsWith("/") || glob.replace(/\/$/u, "").includes("/");
  glob = glob.replace(/^\.?\//u, "");
  if (glob.endsWith("/")) glob += "**";
  const source = globToRegexSource(glob);
  const regex = new RegExp(anchored ? `^${source}$` : `(?:^|/)${source}$`, "u");
  return { test: (value) => regex.test(value) };
}

export function compileGlobs(patterns: string[]): GlobMatcher[] {
  return patterns.map(compileGlob);
}

interface IgnoreRule { negate: boolean; dirOnly: boolean; regex: RegExp }

export class GitignoreSet {
  /** Rules per directory (relative, "" for root), applied to paths below it. */
  private readonly rules: Array<{ base: string; rule: IgnoreRule }> = [];

  add(base: string, content: string): void {
    for (const raw of content.split(/\r?\n/u)) {
      let line = raw.replace(/\s+$/u, "");
      if (!line || line.startsWith("#")) continue;
      let negate = false;
      if (line.startsWith("!")) { negate = true; line = line.slice(1); }
      const dirOnly = line.endsWith("/");
      if (dirOnly) line = line.slice(0, -1);
      if (!line) continue;
      const anchored = line.includes("/");
      line = line.replace(/^\//u, "");
      const source = globToRegexSource(line);
      this.rules.push({ base, rule: { negate, dirOnly, regex: new RegExp(anchored ? `^${source}$` : `(?:^|/)${source}$`, "u") } });
    }
  }

  ignored(relativePath: string, isDirectory: boolean): boolean {
    let result = false;
    for (const { base, rule } of this.rules) {
      if (base && !relativePath.startsWith(`${base}/`)) continue;
      if (rule.dirOnly && !isDirectory) continue;
      const sub = base ? relativePath.slice(base.length + 1) : relativePath;
      if (rule.regex.test(sub)) result = !rule.negate;
    }
    return result;
  }
}

export const FILE_TYPE_EXTENSIONS: Record<string, string[]> = {
  ts: ["ts", "tsx", "mts", "cts"], js: ["js", "jsx", "mjs", "cjs"], py: ["py", "pyi"], go: ["go"], rust: ["rs"], rs: ["rs"],
  java: ["java"], kotlin: ["kt", "kts"], cs: ["cs"], c: ["c", "h"], cpp: ["cc", "cpp", "cxx", "hpp", "hh", "h"], rb: ["rb"],
  php: ["php"], swift: ["swift"], md: ["md", "markdown", "mdx"], json: ["json", "jsonc"], yaml: ["yml", "yaml"], toml: ["toml"],
  html: ["html", "htm"], css: ["css", "scss", "less"], sh: ["sh", "bash", "zsh"], sql: ["sql"], xml: ["xml"], txt: ["txt"],
};
