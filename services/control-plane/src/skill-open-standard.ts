import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanSkillPackage, type SkillScanResult } from "./skill-marketplace.js";
import type { SkillPackageManifest } from "./types.js";

export type OpenStandardOrigin = ".claude/skills" | ".agents/skills";
export type OpenStandardSource = "open_project" | "open_user";
export type OpenStandardContextMode = "inline" | "fork";

export interface OpenStandardFrontmatter {
  name: string | null;
  description: string | null;
  when_to_use: string | null;
  version: string | null;
  user_invocable: boolean;
  disable_model_invocation: boolean;
  allowed_tools: string[];
  paths: string[];
  context: OpenStandardContextMode;
  agent: string | null;
  model: string | null;
  effort: string | null;
  shell: string | null;
  license: string | null;
}

export interface ParsedOpenStandardSkillMarkdown {
  frontmatter: OpenStandardFrontmatter;
  body: string;
  description: string;
}

export interface MappedOpenStandardTools {
  allowedTools: string[];
  unmappedTools: string[];
  hasWriteOrShellTool: boolean;
}

export interface OpenStandardSkillDiscoveryOptions {
  projectRoots?: readonly string[];
  userHome?: string | null;
  workspaceId?: string | null;
  disable?: boolean;
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
  repoRoot?: string;
}

export interface DiscoveredOpenStandardSkillDirectory {
  skillId: string;
  dirPath: string;
  realPath: string;
  source: OpenStandardSource;
  origin: OpenStandardOrigin;
  workspaceId: string | null;
}

export interface OpenStandardSkillPackage {
  manifest: SkillPackageManifest;
  source: OpenStandardSource;
  workspaceId: string | null;
  rootPath: string;
  manifestPath: string;
  instructions: string;
  instructionsDigest: string;
  manifestDigest: string;
  packageDigest: string;
  installedAt: null;
  error: null;
}

export type OpenStandardSkillReadResult =
  | {
      ok: true;
      pkg: OpenStandardSkillPackage;
      scan: SkillScanResult;
    }
  | {
      ok: false;
      skillId: string;
      name: string;
      rootPath: string;
      manifestPath: string;
      source: OpenStandardSource;
      origin: OpenStandardOrigin;
      workspaceId: string | null;
      error: string;
      blockers: SkillScanResult["blockers"];
    };

const SKILL_ID_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u;
const MAX_RESOURCE_BYTES = 256 * 1024;
const MAX_GLOB_PATTERN_LENGTH = 512;
const SENSITIVE_SEGMENTS = new Set([".git", ".ssh", ".aws", ".azure", ".gnupg", "node_modules", "credentials", "secrets"]);
const SENSITIVE_NAMES = /^(?:\.env(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:pem|p12|pfx|key|keystore))$/iu;

const ORIGIN_TIERS: readonly OpenStandardOrigin[] = [".claude/skills", ".agents/skills"];

const OPEN_STANDARD_TOOL_MAP: Readonly<Record<string, string>> = {
  read: "workspace_read_text",
  read_file: "workspace_read_text",
  workspace_read_text: "workspace_read_text",
  edit: "workspace_apply_patch",
  multiedit: "workspace_apply_patch",
  write: "workspace_apply_patch",
  write_file: "workspace_apply_patch",
  workspace_apply_patch: "workspace_apply_patch",
  bash: "workspace_run_command",
  powershell: "workspace_run_command",
  shell: "workspace_run_command",
  workspace_run_command: "workspace_run_command",
  grep: "workspace_search",
  workspace_search: "workspace_search",
  glob: "workspace_glob",
  workspace_glob: "workspace_glob",
  ls: "workspace_list",
  workspace_list: "workspace_list",
  webfetch: "web_fetch",
  web_fetch: "web_fetch",
  websearch: "web_search",
  web_search: "web_search",
};

const WRITE_OR_SHELL_TOOLS = new Set(["workspace_apply_patch", "workspace_run_command"]);

type YamlScalarOrList = string | boolean | string[];

function canonicalPathKey(targetPath: string): string {
  const normalized = path.resolve(targetPath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function normalizeOpenStandardSkillId(directoryName: string): string {
  const cleaned = directoryName
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/([._-])[._-]+/gu, "$1")
    .replace(/^[._-]+|[._-]+$/gu, "");
  if (!cleaned) return "open-skill";
  const prefixed = /^[a-z]/u.test(cleaned) ? cleaned : `s-${cleaned}`;
  return SKILL_ID_PATTERN.test(prefixed) ? prefixed : "open-skill";
}

function stripTrailingComment(raw: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        i += 1;
      } else if (ch === quote) {
        if (quote === "'" && raw[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#" && (i === 0 || /\s/u.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function unquoteYamlScalar(raw: string): { value: string; quoted: boolean } {
  const trimmed = stripTrailingComment(raw);
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    let out = "";
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === "\\" && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (next === "n") out += "\n";
        else if (next === "r") out += "\r";
        else if (next === "t") out += "\t";
        else if (next === '"' || next === "\\") out += next;
        else out += `\\${next}`;
        i += 1;
      } else {
        out += inner[i];
      }
    }
    return { value: out, quoted: true };
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return { value: trimmed.slice(1, -1).replaceAll("''", "'"), quoted: true };
  }
  return { value: trimmed, quoted: false };
}

function splitCommaSeparatedRespectingDelimiters(input: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        i += 1;
        current += input[i];
      } else if (ch === quote) {
        if (quote === "'" && input[i + 1] === "'") {
          i += 1;
          current += input[i];
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}" && braceDepth > 0) braceDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;

    if (ch === "," && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      const cleaned = unquoteYamlScalar(current).value.trim();
      if (cleaned) parts.push(cleaned);
      current = "";
    } else {
      current += ch;
    }
  }
  const tail = unquoteYamlScalar(current).value.trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseYamlValue(raw: string): YamlScalarOrList {
  const trimmed = stripTrailingComment(raw);
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return splitCommaSeparatedRespectingDelimiters(inner);
  }
  const { value, quoted } = unquoteYamlScalar(trimmed);
  if (!quoted) {
    const lower = value.toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return value;
}

function parseRawFrontmatterBlock(lines: readonly string[]): Record<string, YamlScalarOrList> {
  const result: Record<string, YamlScalarOrList> = {};
  let index = 0;

  while (index < lines.length) {
    const rawLine = lines[index];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      index += 1;
      continue;
    }
    // Only parse top-level keys (column 0). Nested maps under unknown keys are skipped safely.
    if (/^\s/u.test(rawLine)) {
      index += 1;
      continue;
    }
    const keyMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/u.exec(rawLine);
    if (!keyMatch) {
      index += 1;
      continue;
    }
    const key = keyMatch[1].toLowerCase();
    const rest = keyMatch[2].trim();
    index += 1;

    // Multi-line block scalar (|, |-, |+, >, >-, >+)
    if (/^[|>][+-]?$/u.test(rest)) {
      const folded = rest.startsWith(">");
      const blockLines: string[] = [];
      let minIndent = Number.POSITIVE_INFINITY;
      while (index < lines.length) {
        const nextLine = lines[index];
        if (!nextLine.trim()) {
          blockLines.push("");
          index += 1;
          continue;
        }
        const indentMatch = /^(\s+)/u.exec(nextLine);
        if (!indentMatch) break;
        minIndent = Math.min(minIndent, indentMatch[1].length);
        blockLines.push(nextLine);
        index += 1;
      }
      const stripped = blockLines.map((line) => (line.trim() ? line.slice(Number.isFinite(minIndent) ? minIndent : 0) : ""));
      if (folded) {
        const paragraphs: string[] = [];
        let currentParagraph: string[] = [];
        for (const line of stripped) {
          if (!line.trim()) {
            if (currentParagraph.length) {
              paragraphs.push(currentParagraph.join(" "));
              currentParagraph = [];
            }
          } else {
            currentParagraph.push(line.trim());
          }
        }
        if (currentParagraph.length) paragraphs.push(currentParagraph.join(" "));
        result[key] = paragraphs.join("\n\n").trim();
      } else {
        result[key] = stripped.join("\n").trim();
      }
      continue;
    }

    // Empty value after colon: check for multi-line YAML sequence (`- item`)
    if (!rest) {
      const listItems: string[] = [];
      let lookahead = index;
      while (lookahead < lines.length) {
        const candidate = lines[lookahead];
        const candidateTrimmed = candidate.trim();
        if (!candidateTrimmed || candidateTrimmed.startsWith("#")) {
          lookahead += 1;
          continue;
        }
        const itemMatch = /^\s*-\s+(.*)$/u.exec(candidate);
        if (itemMatch) {
          const itemValue = unquoteYamlScalar(itemMatch[1]).value.trim();
          if (itemValue) listItems.push(itemValue);
          lookahead += 1;
          index = lookahead;
          continue;
        }
        // Stop when encountering another top-level key or unrelated non-list block
        if (!/^\s/u.test(candidate)) break;
        lookahead += 1;
        index = lookahead;
      }
      result[key] = listItems.length > 0 ? listItems : "";
      continue;
    }

    result[key] = parseYamlValue(rest);
  }

  return result;
}

function asOptionalString(value: YamlScalarOrList | undefined): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  return null;
}

function asBoolean(value: YamlScalarOrList | undefined, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return fallback;
}

function asStringList(value: YamlScalarOrList | undefined): string[] {
  if (Array.isArray(value)) {
    return [...new Set(value.map((item) => item.trim()).filter(Boolean))];
  }
  if (typeof value === "string" && value.trim()) {
    return [...new Set(splitCommaSeparatedRespectingDelimiters(value))];
  }
  return [];
}

function extractFallbackDescription(body: string): string {
  const lines = body.split(/\r?\n/u);
  let inFence = false;
  let inHtmlComment = false;
  let firstHeading = "";
  const paragraphLines: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      if (paragraphLines.length) break;
      continue;
    }
    if (inFence) continue;
    if (inHtmlComment) {
      if (trimmed.includes("-->")) inHtmlComment = false;
      continue;
    }
    if (trimmed.startsWith("<!--")) {
      if (!trimmed.includes("-->")) inHtmlComment = true;
      continue;
    }
    if (!trimmed) {
      if (paragraphLines.length) break;
      continue;
    }
    if (/^#{1,6}\s+/u.test(trimmed)) {
      if (paragraphLines.length) break;
      if (!firstHeading) firstHeading = trimmed.replace(/^#{1,6}\s+/u, "").trim();
      continue;
    }
    if (/^([-*_])\1{2,}\s*$/u.test(trimmed)) {
      if (paragraphLines.length) break;
      continue;
    }
    paragraphLines.push(trimmed);
  }

  const paragraph = paragraphLines.join(" ").trim();
  if (paragraph) return paragraph;
  return firstHeading;
}

export function parseOpenStandardSkillMarkdown(markdown: string): ParsedOpenStandardSkillMarkdown {
  const normalized = markdown.replace(/^\uFEFF/u, "");
  const lines = normalized.split(/\r?\n/u);
  let rawFields: Record<string, YamlScalarOrList> = {};
  let body = normalized;

  if (lines.length > 0 && lines[0].trim() === "---") {
    let closingIndex = -1;
    for (let i = 1; i < lines.length; i += 1) {
      const candidate = lines[i].trim();
      if (candidate === "---" || candidate === "...") {
        closingIndex = i;
        break;
      }
    }
    if (closingIndex !== -1) {
      rawFields = parseRawFrontmatterBlock(lines.slice(1, closingIndex));
      body = lines.slice(closingIndex + 1).join("\n").trim();
    }
  }

  const contextRaw = asOptionalString(rawFields.context)?.toLowerCase();
  const frontmatter: OpenStandardFrontmatter = {
    name: asOptionalString(rawFields.name),
    description: asOptionalString(rawFields.description),
    when_to_use: asOptionalString(rawFields.when_to_use ?? rawFields["when-to-use"]),
    version: asOptionalString(rawFields.version),
    user_invocable: asBoolean(rawFields["user-invocable"] ?? rawFields.user_invocable, true),
    disable_model_invocation: asBoolean(rawFields["disable-model-invocation"] ?? rawFields.disable_model_invocation, false),
    allowed_tools: asStringList(rawFields["allowed-tools"] ?? rawFields.allowed_tools),
    paths: asStringList(rawFields.paths),
    context: contextRaw === "fork" ? "fork" : "inline",
    agent: asOptionalString(rawFields.agent),
    model: asOptionalString(rawFields.model),
    effort: asOptionalString(rawFields.effort),
    shell: asOptionalString(rawFields.shell),
    license: asOptionalString(rawFields.license),
  };

  const description = frontmatter.description || extractFallbackDescription(body) || "";

  return {
    frontmatter,
    body,
    description,
  };
}

export function mapOpenStandardTools(rawTools: readonly string[]): MappedOpenStandardTools {
  const allowedTools: string[] = [];
  const allowedSet = new Set<string>();
  const unmappedTools: string[] = [];
  const unmappedSet = new Set<string>();

  for (const rawEntry of rawTools) {
    const trimmed = rawEntry.trim();
    if (!trimmed) continue;
    const parenIndex = trimmed.indexOf("(");
    const baseName = (parenIndex >= 0 ? trimmed.slice(0, parenIndex) : trimmed).trim();
    const mapped = OPEN_STANDARD_TOOL_MAP[baseName.toLowerCase()];
    if (mapped && SKILL_ID_PATTERN.test(mapped)) {
      if (!allowedSet.has(mapped)) {
        allowedSet.add(mapped);
        allowedTools.push(mapped);
      }
    } else if (!unmappedSet.has(trimmed)) {
      unmappedSet.add(trimmed);
      unmappedTools.push(trimmed);
    }
  }

  const hasWriteOrShellTool = allowedTools.some((tool) => WRITE_OR_SHELL_TOOLS.has(tool));
  return { allowedTools, unmappedTools, hasWriteOrShellTool };
}

function normalizeGlobPath(value: string): string {
  return value
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/u, "")
    .replace(/^\/+/u, "")
    .replace(/\/{2,}/gu, "/");
}

function compileGlobPattern(rawPattern: string): RegExp | null {
  const normalized = normalizeGlobPath(rawPattern);
  if (!normalized || normalized.length > MAX_GLOB_PATTERN_LENGTH) return null;
  const collapsed = normalized.replace(/(?:\*\*\/)+/gu, "**/");
  let regex = "^";
  let i = 0;

  while (i < collapsed.length) {
    const ch = collapsed[i];
    if (ch === "*") {
      if (collapsed[i + 1] === "*") {
        let end = i + 2;
        while (collapsed[end] === "*") end += 1;
        if (collapsed[end] === "/") {
          regex += "(?:.*/)?";
          i = end + 1;
        } else {
          regex += ".*";
          i = end;
        }
      } else {
        regex += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regex += "[^/]";
      i += 1;
    } else if (ch === "{") {
      const close = collapsed.indexOf("}", i + 1);
      if (close > i + 1 && !collapsed.slice(i + 1, close).includes("{")) {
        const alternatives = collapsed
          .slice(i + 1, close)
          .split(",")
          .map((alt) => alt.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
        regex += `(?:${alternatives.join("|")})`;
        i = close + 1;
      } else {
        regex += "\\{";
        i += 1;
      }
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      i += 1;
    }
  }

  regex += "$";
  return new RegExp(regex, "u");
}

export function matchesConditionalSkillPaths(patterns: readonly string[], filePaths: readonly string[]): boolean {
  const cleanedPatterns = patterns.map((pattern) => pattern.trim()).filter(Boolean);
  if (cleanedPatterns.length === 0) return true;
  const normalizedFiles = filePaths.map(normalizeGlobPath).filter(Boolean);
  if (normalizedFiles.length === 0) return false;

  const positive: RegExp[] = [];
  const negative: RegExp[] = [];
  for (const pattern of cleanedPatterns) {
    if (pattern.startsWith("!")) {
      const compiled = compileGlobPattern(pattern.slice(1));
      if (compiled) negative.push(compiled);
    } else {
      const compiled = compileGlobPattern(pattern);
      if (compiled) positive.push(compiled);
    }
  }

  if (positive.length === 0 && negative.length === 0) return false;

  return normalizedFiles.some((filePath) => {
    const matchedPositive = positive.length === 0 ? true : positive.some((regex) => regex.test(filePath));
    if (!matchedPositive) return false;
    return !negative.some((regex) => regex.test(filePath));
  });
}

export function isOpenStandardDiscoveryDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.MY_MATE_DISABLE_OPEN_SKILLS_DIR || "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function isPathInside(candidate: string, parentDir: string): boolean {
  const resolvedCandidate = canonicalPathKey(candidate);
  const resolvedParent = canonicalPathKey(parentDir);
  if (resolvedCandidate === resolvedParent) return true;
  const prefix = resolvedParent.endsWith(path.sep) ? resolvedParent : `${resolvedParent}${path.sep}`;
  return resolvedCandidate.startsWith(prefix);
}

function isIsolatedTestEnvironment(options: OpenStandardSkillDiscoveryOptions = {}): boolean {
  const env = options.env || process.env;
  if (env.NODE_ENV === "test") return true;
  if (env.NODE_TEST_CONTEXT !== undefined) return true;
  if (process.execArgv.includes("--test")) return true;

  const dataDir = options.dataDir || env.MY_MATE_DATA_DIR;
  if (dataDir && dataDir.trim()) {
    const resolvedDataDir = path.resolve(dataDir);
    if (isPathInside(resolvedDataDir, os.tmpdir())) return true;
    if (options.repoRoot && isPathInside(resolvedDataDir, path.join(options.repoRoot, "tmp"))) return true;
    const segments = resolvedDataDir.split(path.sep).map((segment) => segment.toLowerCase());
    if (segments.some((segment) => segment === "test-control-plane" || segment.startsWith("my-mate-test-"))) {
      return true;
    }
  }
  return false;
}

export function resolveOpenStandardUserHome(options: OpenStandardSkillDiscoveryOptions = {}): string | null {
  const env = options.env || process.env;
  if (options.disable || isOpenStandardDiscoveryDisabled(env)) return null;
  if (options.userHome !== undefined) {
    return options.userHome && options.userHome.trim() ? path.resolve(options.userHome) : null;
  }
  const explicitHome = (env.MY_MATE_OPEN_SKILLS_HOME || "").trim();
  if (explicitHome) return path.resolve(explicitHome);
  if (isIsolatedTestEnvironment(options)) return null;
  const home = os.homedir();
  return home ? path.resolve(home) : null;
}

function findSkillMarkdownFilename(directory: string): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return null;
  }
  let fallback: string | null = null;
  for (const entry of entries) {
    if (entry.name === "SKILL.md") return entry.name;
    if (!fallback && entry.name.toLowerCase() === "skill.md") fallback = entry.name;
  }
  return fallback;
}

function collectSafeOpenStandardResources(realDir: string, skillMdFilename: string): string[] {
  const resources: string[] = [];
  const visit = (current: string, relativeRoot: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      if (SENSITIVE_SEGMENTS.has(entry.name.toLowerCase()) || SENSITIVE_NAMES.test(entry.name)) continue;
      const fullPath = path.join(current, entry.name);
      const relative = relativeRoot ? `${relativeRoot}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        visit(fullPath, relative);
      } else if (entry.isFile()) {
        if (!relativeRoot && (entry.name === skillMdFilename || entry.name === "my-mate.skill.json" || entry.name === "my-mate.installation.json" || entry.name === "my-mate.signature.json")) {
          continue;
        }
        try {
          const stat = fs.lstatSync(fullPath);
          if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= MAX_RESOURCE_BYTES) {
            resources.push(relative);
          }
        } catch {
          // Ignore unreadable auxiliary files; security scanner still inspects the directory.
        }
      }
    }
  };
  visit(realDir, "");
  return resources.sort((left, right) => left.localeCompare(right));
}

function parseConfiguredProjectRoots(options: OpenStandardSkillDiscoveryOptions): string[] {
  const env = options.env || process.env;
  const rawRoots = options.projectRoots !== undefined
    ? [...options.projectRoots]
    : (env.MY_MATE_OPEN_SKILLS_PROJECT_ROOTS || "").split(path.delimiter);
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const item of rawRoots) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    const key = canonicalPathKey(resolved);
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(resolved);
    }
  }
  return roots;
}

function resolveOriginDirectory(baseRoot: string, origin: OpenStandardOrigin): string {
  const [dotDir, skillsDir] = origin.split("/");
  return path.join(baseRoot, dotDir, skillsDir);
}

export function discoverOpenStandardSkillDirectories(
  options: OpenStandardSkillDiscoveryOptions = {},
): DiscoveredOpenStandardSkillDirectory[] {
  const env = options.env || process.env;
  if (options.disable || isOpenStandardDiscoveryDisabled(env)) return [];

  const workspaceId = options.workspaceId ?? null;
  const discovered: DiscoveredOpenStandardSkillDirectory[] = [];
  const seenRealPaths = new Set<string>();
  const seenSkillIds = new Set<string>();

  const scanTier = (baseRoot: string, source: OpenStandardSource, origin: OpenStandardOrigin) => {
    const skillsRoot = resolveOriginDirectory(baseRoot, origin);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(skillsRoot, { withFileTypes: true });
    } catch {
      return;
    }

    const sorted = [...entries].sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of sorted) {
      if (entry.name.startsWith(".")) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;

      const entryPath = path.join(skillsRoot, entry.name);
      let realPath: string;
      try {
        realPath = fs.realpathSync(entryPath);
        if (!fs.statSync(realPath).isDirectory()) continue;
      } catch {
        continue;
      }

      if (!findSkillMarkdownFilename(realPath)) continue;

      const realKey = canonicalPathKey(realPath);
      if (seenRealPaths.has(realKey)) continue;

      const skillId = normalizeOpenStandardSkillId(entry.name);
      if (seenSkillIds.has(skillId)) continue;

      seenRealPaths.add(realKey);
      seenSkillIds.add(skillId);
      discovered.push({
        skillId,
        dirPath: entryPath,
        realPath,
        source,
        origin,
        workspaceId,
      });
    }
  };

  // Tier 1: Project roots (.claude/skills before .agents/skills)
  for (const projectRoot of parseConfiguredProjectRoots(options)) {
    for (const origin of ORIGIN_TIERS) {
      scanTier(projectRoot, "open_project", origin);
    }
  }

  // Tier 2: User home (.claude/skills before .agents/skills)
  const userHome = resolveOpenStandardUserHome(options);
  if (userHome) {
    for (const origin of ORIGIN_TIERS) {
      scanTier(userHome, "open_user", origin);
    }
  }

  return discovered;
}

function normalizeSemver(rawVersion: string | null): string {
  if (!rawVersion) return "1.0.0";
  const stripped = rawVersion.trim().replace(/^v(?=\d)/iu, "");
  return SEMVER_PATTERN.test(stripped) ? stripped : "1.0.0";
}

export function readOpenStandardSkillPackage(
  dirPath: string,
  source: OpenStandardSource,
  origin: OpenStandardOrigin,
  workspaceId: string | null = null,
): OpenStandardSkillReadResult {
  const entryName = path.basename(dirPath);
  const skillId = normalizeOpenStandardSkillId(entryName);

  let realDir: string;
  try {
    realDir = fs.realpathSync(path.resolve(dirPath));
    if (!fs.statSync(realDir).isDirectory()) {
      return {
        ok: false,
        skillId,
        name: entryName,
        rootPath: path.resolve(dirPath),
        manifestPath: path.join(path.resolve(dirPath), "SKILL.md"),
        source,
        origin,
        workspaceId,
        error: `${dirPath} is not a directory.`,
        blockers: [],
      };
    }
  } catch (error) {
    return {
      ok: false,
      skillId,
      name: entryName,
      rootPath: path.resolve(dirPath),
      manifestPath: path.join(path.resolve(dirPath), "SKILL.md"),
      source,
      origin,
      workspaceId,
      error: error instanceof Error ? error.message : "Unable to resolve open-standard Skill directory.",
      blockers: [],
    };
  }

  const skillMdFilename = findSkillMarkdownFilename(realDir);
  if (!skillMdFilename) {
    return {
      ok: false,
      skillId,
      name: entryName,
      rootPath: realDir,
      manifestPath: path.join(realDir, "SKILL.md"),
      source,
      origin,
      workspaceId,
      error: `${realDir} is missing SKILL.md.`,
      blockers: [],
    };
  }

  const skillMdPath = path.join(realDir, skillMdFilename);
  try {
    const stat = fs.lstatSync(skillMdPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_RESOURCE_BYTES) {
      return {
        ok: false,
        skillId,
        name: entryName,
        rootPath: realDir,
        manifestPath: skillMdPath,
        source,
        origin,
        workspaceId,
        error: `${skillMdPath} must be a bounded regular file.`,
        blockers: [],
      };
    }
  } catch (error) {
    return {
      ok: false,
      skillId,
      name: entryName,
      rootPath: realDir,
      manifestPath: skillMdPath,
      source,
      origin,
      workspaceId,
      error: error instanceof Error ? error.message : "Unable to read SKILL.md metadata.",
      blockers: [],
    };
  }

  const scan = scanSkillPackage(realDir);
  // Open-standard directories intentionally omit my-mate.skill.json and may name the file skill.md.
  const securityBlockers = scan.blockers.filter((blocker) => blocker.code !== "package_contract_missing");
  if (securityBlockers.length > 0) {
    const summary = securityBlockers.map((blocker) => `${blocker.code} (${blocker.file}): ${blocker.message}`).join("; ");
    return {
      ok: false,
      skillId,
      name: entryName,
      rootPath: realDir,
      manifestPath: skillMdPath,
      source,
      origin,
      workspaceId,
      error: `Open-standard Skill blocked by security scan: ${summary}`,
      blockers: securityBlockers,
    };
  }

  let rawBytes: Buffer;
  try {
    rawBytes = fs.readFileSync(skillMdPath);
  } catch (error) {
    return {
      ok: false,
      skillId,
      name: entryName,
      rootPath: realDir,
      manifestPath: skillMdPath,
      source,
      origin,
      workspaceId,
      error: error instanceof Error ? error.message : "Unable to read SKILL.md.",
      blockers: [],
    };
  }

  const rawContent = rawBytes.toString("utf-8");
  const parsed = parseOpenStandardSkillMarkdown(rawContent);
  const instructions = parsed.body.trim() || rawContent.trim();
  if (!instructions) {
    return {
      ok: false,
      skillId,
      name: entryName,
      rootPath: realDir,
      manifestPath: skillMdPath,
      source,
      origin,
      workspaceId,
      error: `${skillMdPath} cannot be empty.`,
      blockers: [],
    };
  }

  const mappedTools = mapOpenStandardTools(parsed.frontmatter.allowed_tools);
  const name = parsed.frontmatter.name || entryName;
  const description = parsed.description || `Open-standard Skill (${name}).`;
  const version = normalizeSemver(parsed.frontmatter.version);
  const riskLevel = mappedTools.hasWriteOrShellTool ? "T2" : "T1";
  const trustLevel = source === "open_project" ? "workspace" : "community";
  const resources = collectSafeOpenStandardResources(realDir, skillMdFilename);

  const metadata: Record<string, unknown> = {
    open_standard: true,
    open_standard_origin: origin,
    when_to_use: parsed.frontmatter.when_to_use,
    conditional_paths: parsed.frontmatter.paths,
    context_mode: parsed.frontmatter.context,
    user_invocable: parsed.frontmatter.user_invocable,
    disable_model_invocation: parsed.frontmatter.disable_model_invocation,
    unmapped_tools: mappedTools.unmappedTools,
  };
  if (parsed.frontmatter.agent) metadata.agent = parsed.frontmatter.agent;
  if (parsed.frontmatter.model) metadata.model = parsed.frontmatter.model;
  if (parsed.frontmatter.effort) metadata.effort = parsed.frontmatter.effort;
  if (parsed.frontmatter.shell) metadata.shell = parsed.frontmatter.shell;

  const manifest: SkillPackageManifest = {
    schema_version: 1,
    id: skillId,
    name,
    version,
    description,
    category: "open-standard",
    risk_level: riskLevel,
    allowed_tools: mappedTools.allowedTools,
    required_capabilities: [],
    permission_scopes: [],
    activation_keywords: [],
    negative_keywords: [],
    activation_policy: parsed.frontmatter.disable_model_invocation ? "explicit_only" : "advisory",
    platforms: [],
    resources,
    scripts: [],
    input_schema: {},
    output_contract: {},
    enabled_by_default: false,
    publisher: null,
    license: parsed.frontmatter.license,
    trust_level: trustLevel,
    metadata,
  };

  return {
    ok: true,
    pkg: {
      manifest,
      source,
      workspaceId,
      rootPath: realDir,
      manifestPath: skillMdPath,
      instructions,
      instructionsDigest: createHash("sha256").update(instructions).digest("hex"),
      manifestDigest: createHash("sha256").update(rawBytes).digest("hex"),
      packageDigest: scan.package_digest,
      installedAt: null,
      error: null,
    },
    scan: {
      ...scan,
      blockers: [],
      installable: true,
    },
  };
}
