/**
 * Structured compiler/linter diagnostics parsed from command output. This is
 * not a language server: it recognizes the common single-line formats emitted
 * by tsc, gcc/clang, rustc (short), go, mypy, pyright, eslint (unix/compact)
 * and similar tools, so the model gets file/line/severity records instead of
 * re-reading raw logs. Parsing is bounded and never fails the command.
 */

export interface CommandDiagnostic {
  file: string;
  line: number;
  column: number | null;
  severity: "error" | "warning" | "info";
  code: string | null;
  message: string;
}

export interface CommandDiagnosticsSummary {
  diagnostics: CommandDiagnostic[];
  diagnostic_counts: { error: number; warning: number; info: number };
  diagnostics_truncated: boolean;
}

const MAX_DIAGNOSTICS = 50;
const MAX_SCANNED_LINES = 20_000;
const MAX_MESSAGE_CHARS = 400;

// tsc: src/a.ts(12,5): error TS2322: Type 'x' is not assignable ...
const TSC = /^(?<file>[^\s()][^()]*?)\((?<line>\d+),(?<col>\d+)\):\s+(?<sev>error|warning|info)\s+(?<code>TS\d+):\s*(?<msg>.+)$/u;
// gcc/clang/rustc-short/go/eslint-unix/mypy/ruff: file:line[:col]: [severity[ code]:] message
const COLON = /^(?<file>(?:[A-Za-z]:)?[^\s:][^:]*?):(?<line>\d+)(?::(?<col>\d+))?:\s*(?:(?<sev>fatal error|error|warning|warn|note|info)(?:\[(?<bcode>[^\]]+)\])?(?:\s+(?<code>[A-Z]+\d+))?:?\s*)?(?<msg>.+)$/iu;
// pyright: /path/file.py:12:5 - error: message (reportX)
const PYRIGHT = /^\s*(?<file>(?:[A-Za-z]:)?[^\s:][^:]*?):(?<line>\d+):(?<col>\d+)\s+-\s+(?<sev>error|warning|information):\s*(?<msg>.+?)(?:\s+\((?<code>report\w+)\))?$/iu;

function severityOf(value: string | undefined, message: string): CommandDiagnostic["severity"] | null {
  const normalized = (value || "").toLowerCase();
  if (normalized === "error" || normalized === "fatal error") return "error";
  if (normalized === "warning" || normalized === "warn") return "warning";
  if (normalized === "note" || normalized === "info" || normalized === "information") return "info";
  // Untagged file:line: message lines (go vet, eslint unix) are errors only
  // when the message itself says so; otherwise they are too ambiguous.
  if (/^(?:error|syntax error|undefined|cannot|expected)\b/iu.test(message)) return "error";
  return null;
}

function plausibleFile(file: string): boolean {
  return /\.[A-Za-z0-9]{1,8}$/u.test(file) && !/^(?:https?|file|ftp)$/iu.test(file) && !file.includes("://");
}

export function parseCommandDiagnostics(output: { stdout?: string; stderr?: string }): CommandDiagnosticsSummary | null {
  const lines = `${output.stdout || ""}\n${output.stderr || ""}`.split(/\r?\n/u).slice(-MAX_SCANNED_LINES);
  const seen = new Set<string>();
  const diagnostics: CommandDiagnostic[] = [];
  const counts = { error: 0, warning: 0, info: 0 };
  for (const raw of lines) {
    const line = raw.replace(/\u001b\[[0-9;]*m/gu, "").trimEnd();
    if (!line || line.length > 4_000) continue;
    const match = TSC.exec(line) || PYRIGHT.exec(line) || COLON.exec(line);
    const groups = match?.groups;
    if (!groups) continue;
    const file = groups.file!.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
    const message = groups.msg!.trim();
    const severity = severityOf(groups.sev, message);
    if (!severity || !plausibleFile(file)) continue;
    const record: CommandDiagnostic = {
      file,
      line: Number(groups.line),
      column: groups.col ? Number(groups.col) : null,
      severity,
      code: groups.code || groups.bcode || null,
      message: message.length > MAX_MESSAGE_CHARS ? `${message.slice(0, MAX_MESSAGE_CHARS)}…` : message,
    };
    const key = `${record.file}:${record.line}:${record.column}:${record.severity}:${record.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    counts[severity] += 1;
    if (diagnostics.length < MAX_DIAGNOSTICS) diagnostics.push(record);
  }
  const total = counts.error + counts.warning + counts.info;
  if (!total) return null;
  // Errors first so a truncated list still shows what blocks the build.
  diagnostics.sort((left, right) => (left.severity === "error" ? 0 : 1) - (right.severity === "error" ? 0 : 1));
  return { diagnostics, diagnostic_counts: counts, diagnostics_truncated: total > diagnostics.length };
}
