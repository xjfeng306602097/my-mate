import path from "node:path";
import fs from "node:fs";
import type tsTypes from "typescript";
import { CodeToolError, createCodeFileView, requireTypeScript, type CodeFileView } from "./workspace-code-files.js";
import { ensureRootFile, openCodeIntelProject, timeBoxed, TS_EXTENSIONS, type CodeIntelProject } from "./workspace-code-intel-host.js";
import type { WorkspacePathScope } from "./workspace-scope-policy.js";
import { resolveForRead } from "./workspace-path-guard.js";

export const CODE_INTEL_OPERATIONS = ["diagnostics", "definition", "references", "hover"] as const;
const MAX_DIAGNOSTIC_FILES = 10;
const MAX_DIAGNOSTICS = 100;
const DEFAULT_REFERENCES = 50;
const MAX_REFERENCES = 200;
const DEFAULT_TIMEOUT_MS = 20_000;

export interface CodeIntelInput {
  root: string;
  scopes: WorkspacePathScope[];
  args: Record<string, unknown>;
  /** Normalizes and scope-checks a caller path (throws on traversal/sensitive/denied). */
  normalizePath: (value: unknown) => string;
  timeoutMs?: number;
}

function unsupported(file: string): Record<string, unknown> {
  return {
    ok: false,
    code: "unsupported_language",
    path: file,
    message: `workspace_code_intel supports TypeScript and JavaScript only (${[...TS_EXTENSIONS].join(" ")}). For ${path.extname(file) || "this file"}, run the project's build or test command with workspace_run_command; its output is parsed into structured diagnostics.`,
  };
}

function severity(category: tsTypes.DiagnosticCategory): string {
  const ts = requireTypeScript();
  return category === ts.DiagnosticCategory.Error ? "error"
    : category === ts.DiagnosticCategory.Warning ? "warning" : "info";
}

function locate(project: CodeIntelProject, absolute: string, offset: number): { line: number; column: number } {
  const source = project.service.getProgram()?.getSourceFile(absolute);
  if (!source) return { line: 1, column: 1 };
  const position = source.getLineAndCharacterOfPosition(Math.max(0, offset));
  return { line: position.line + 1, column: position.character + 1 };
}

function describe(project: CodeIntelProject, absolute: string, start: number): Record<string, unknown> {
  const relative = project.toRelative(absolute);
  const position = locate(project, absolute, start);
  if (relative === null) return { file: `external:${path.basename(absolute)}`, ...position };
  const text = project.view.read(relative)?.split(/\r?\n/u)[position.line - 1] ?? "";
  return { file: relative, ...position, preview: text.trim().slice(0, 200) };
}

function resolveOffset(text: string, args: Record<string, unknown>): number {
  const symbol = typeof args.symbol === "string" ? args.symbol.trim() : "";
  const lines = text.split("\n");
  const line = Number(args.line);
  const column = Number(args.column);
  if (Number.isInteger(line) && line >= 1 && line <= lines.length) {
    const base = lines.slice(0, line - 1).reduce((sum, l) => sum + l.length + 1, 0);
    if (Number.isInteger(column) && column >= 1) return base + Math.min(column - 1, lines[line - 1].length);
    if (symbol) {
      const hit = lines[line - 1].search(new RegExp(`(?<![\\w$])${symbol.replace(/[$]/gu, "\\$")}(?![\\w$])`, "u"));
      if (hit >= 0) return base + hit;
    }
    throw new CodeToolError("invalid_arguments", "Provide column, or a symbol that occurs on the given line.");
  }
  if (symbol) {
    const hit = text.search(new RegExp(`(?<![\\w$])${symbol.replace(/[$]/gu, "\\$")}(?![\\w$])`, "u"));
    if (hit >= 0) return hit;
    throw new CodeToolError("workspace_symbol_not_found", `Symbol ${symbol} does not occur in the file.`);
  }
  throw new CodeToolError("invalid_arguments", "Provide line and column, or a symbol name.");
}

function diagnostics(project: CodeIntelProject, files: string[]): Record<string, unknown> {
  const ts = requireTypeScript();
  const out: Array<Record<string, unknown>> = [];
  let truncated = false;
  for (const relative of files) {
    const absolute = path.join(project.view.root, ...relative.split("/"));
    ensureRootFile(project, absolute);
    const found = [
      ...timeBoxed(() => project.service.getSyntacticDiagnostics(absolute)),
      ...timeBoxed(() => project.service.getSemanticDiagnostics(absolute)),
    ];
    for (const item of found) {
      if (out.length >= MAX_DIAGNOSTICS) { truncated = true; break; }
      const position = item.start === undefined ? { line: 1, column: 1 } : locate(project, absolute, item.start);
      out.push({ file: relative, ...position, code: `TS${item.code}`, message: ts.flattenDiagnosticMessageText(item.messageText, "\n").slice(0, 600), severity: severity(item.category) });
    }
  }
  return { ok: true, operation: "diagnostics", files, diagnostics: out, error_count: out.filter((d) => d.severity === "error").length, truncated };
}

export function runCodeIntel(input: CodeIntelInput): Record<string, unknown> {
  const operation = String(input.args.operation || "");
  if (!(CODE_INTEL_OPERATIONS as readonly string[]).includes(operation)) {
    throw new CodeToolError("invalid_arguments", `operation must be one of ${CODE_INTEL_OPERATIONS.join(", ")}.`);
  }
  const requested = Array.isArray(input.args.paths) && input.args.paths.length
    ? input.args.paths.slice(0, MAX_DIAGNOSTIC_FILES) : [input.args.path];
  if (operation !== "diagnostics" && requested.length !== 1) throw new CodeToolError("invalid_arguments", "A single path is required.");
  const files = [...new Set(requested.map((value) => input.normalizePath(value)))];
  const unsupportedFile = files.find((f) => !TS_EXTENSIONS.has(path.extname(f).toLowerCase()));
  if (unsupportedFile) return unsupported(unsupportedFile);
  requireTypeScript();
  const view: CodeFileView = createCodeFileView(input.root, input.scopes);
  for (const file of files) {
    if (!view.stat(file)) throw new CodeToolError("workspace_file_not_found", `File ${file} is not readable in the Workspace.`);
  }
  const subtree = input.args.project_root === undefined ? undefined : input.normalizePath(input.args.project_root);
  if (subtree && (!files.every(file => file.startsWith(`${subtree}/`)) || !fs.statSync(resolveForRead(view.root, subtree)).isDirectory())) {
    throw new CodeToolError("invalid_arguments", "project_root must be a Workspace directory containing all requested files.");
  }
  const project = openCodeIntelProject(view, input.timeoutMs ?? DEFAULT_TIMEOUT_MS, subtree);
  const result = operation === "diagnostics" ? diagnostics(project, files) : navigate(project, operation, files[0], input.args);
  return project.truncated ? { ...result, project_truncated: true, hint: "Set project_root to a smaller directory for more complete references." } : result;
}

function navigate(project: CodeIntelProject, operation: string, file: string, args: Record<string, unknown>): Record<string, unknown> {
  const ts = requireTypeScript();
  const absolute = path.join(project.view.root, ...file.split("/"));
  ensureRootFile(project, absolute);
  const text = project.view.read(file);
  if (text === null) throw new CodeToolError("workspace_file_too_large", `File ${file} is too large or binary for code intelligence.`);
  const offset = resolveOffset(text, args);
  if (operation === "hover") {
    const info = timeBoxed(() => project.service.getQuickInfoAtPosition(absolute, offset));
    if (!info) return { ok: true, operation, found: false };
    return {
      ok: true, operation, found: true, kind: info.kind,
      signature: ts.displayPartsToString(info.displayParts).slice(0, 1500),
      documentation: ts.displayPartsToString(info.documentation).slice(0, 1500),
    };
  }
  if (operation === "definition") {
    const defs = timeBoxed(() => project.service.getDefinitionAtPosition(absolute, offset)) ?? [];
    return { ok: true, operation, locations: defs.slice(0, 20).map((d) => ({ ...describe(project, d.fileName, d.textSpan.start), kind: d.kind, name: d.name })) };
  }
  const limit = Math.min(MAX_REFERENCES, Math.max(1, Math.floor(Number(args.max_results) || DEFAULT_REFERENCES)));
  const refs = timeBoxed(() => project.service.getReferencesAtPosition(absolute, offset)) ?? [];
  const visible = refs.filter((r) => { const rel = project.toRelative(r.fileName); return rel !== null && project.view.allowed(rel); });
  return {
    ok: true, operation, total: visible.length, truncated: visible.length > limit,
    references: visible.slice(0, limit).map((r) => ({ ...describe(project, r.fileName, r.textSpan.start), is_definition: Boolean((r as { isDefinition?: boolean }).isDefinition) })),
  };
}
