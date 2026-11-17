/**
 * Model-facing unified diff. Edits are usually local, so the common prefix
 * and suffix are trimmed first and only the changed middle is aligned with
 * LCS. When the middle is too large for a bounded table the middle is shown
 * as one delete/insert block: still a correct diff, just not minimal.
 */

const MAX_LCS_CELLS = 4_000_000;
const MAX_LINE_CHARS = 2_000;

type Op = { kind: " " | "-" | "+"; text: string; oldLine: number; newLine: number };

export interface UnifiedDiffResult {
  text: string;
  added_lines: number;
  deleted_lines: number;
  hunks: number;
}

function splitLines(content: string): string[] {
  if (!content) return [];
  const lines = content.replace(/\r\n/gu, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function middleOps(oldLines: string[], newLines: string[], oldStart: number, newStart: number): Op[] {
  const ops: Op[] = [];
  const n = oldLines.length;
  const m = newLines.length;
  if ((n + 1) * (m + 1) > MAX_LCS_CELLS) {
    oldLines.forEach((text, index) => ops.push({ kind: "-", text, oldLine: oldStart + index, newLine: newStart }));
    newLines.forEach((text, index) => ops.push({ kind: "+", text, oldLine: oldStart + n, newLine: newStart + index }));
    return ops;
  }
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] = oldLines[i] === newLines[j]
        ? table[(i + 1) * width + j + 1]! + 1
        : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && oldLines[i] === newLines[j]) {
      ops.push({ kind: " ", text: oldLines[i]!, oldLine: oldStart + i, newLine: newStart + j });
      i += 1;
      j += 1;
    } else if (i < n && (j >= m || table[(i + 1) * width + j]! >= table[i * width + j + 1]!)) {
      // Deletions first on ties, matching conventional unified diff output.
      ops.push({ kind: "-", text: oldLines[i]!, oldLine: oldStart + i, newLine: newStart + j });
      i += 1;
    } else {
      ops.push({ kind: "+", text: newLines[j]!, oldLine: oldStart + i, newLine: newStart + j });
      j += 1;
    }
  }
  return ops;
}

function range(start: number, count: number): string {
  return count === 1 ? `${start}` : `${count === 0 ? Math.max(0, start - 1) : start},${count}`;
}

export function unifiedDiff(before: string, after: string, options: { path: string; contextLines?: number }): UnifiedDiffResult {
  const context = Math.max(0, Math.min(20, Math.floor(options.contextLines ?? 3)));
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix += 1;
  const ops: Op[] = [];
  for (let index = 0; index < prefix; index += 1) ops.push({ kind: " ", text: oldLines[index]!, oldLine: index + 1, newLine: index + 1 });
  ops.push(...middleOps(oldLines.slice(prefix, oldLines.length - suffix), newLines.slice(prefix, newLines.length - suffix), prefix + 1, prefix + 1));
  for (let index = suffix; index > 0; index -= 1) {
    ops.push({ kind: " ", text: oldLines[oldLines.length - index]!, oldLine: oldLines.length - index + 1, newLine: newLines.length - index + 1 });
  }
  const changed = ops.map((op, index) => op.kind === " " ? -1 : index).filter(index => index >= 0);
  const header = [`--- a/${options.path}`, `+++ b/${options.path}`];
  if (!changed.length) return { text: "", added_lines: 0, deleted_lines: 0, hunks: 0 };
  // Group changes whose context windows touch into one hunk.
  const groups: Array<[number, number]> = [];
  for (const index of changed) {
    const last = groups.at(-1);
    if (last && index - last[1] <= context * 2 + 1) last[1] = index;
    else groups.push([index, index]);
  }
  const body: string[] = [];
  let added = 0;
  let deleted = 0;
  for (const [first, lastChanged] of groups) {
    const start = Math.max(0, first - context);
    const end = Math.min(ops.length - 1, lastChanged + context);
    const slice = ops.slice(start, end + 1);
    const oldCount = slice.filter(op => op.kind !== "+").length;
    const newCount = slice.filter(op => op.kind !== "-").length;
    body.push(`@@ -${range(slice[0]!.oldLine, oldCount)} +${range(slice[0]!.newLine, newCount)} @@`);
    for (const op of slice) {
      if (op.kind === "+") added += 1;
      if (op.kind === "-") deleted += 1;
      body.push(`${op.kind}${op.text.length > MAX_LINE_CHARS ? `${op.text.slice(0, MAX_LINE_CHARS)}…[line truncated]` : op.text}`);
    }
  }
  return { text: [...header, ...body].join("\n"), added_lines: added, deleted_lines: deleted, hunks: groups.length };
}
