import { createHash } from "node:crypto";
import { PatchError, parsePatch, type FilePatch, type PatchHunk } from "./workspace-patch-parse.js";
import type { WorkspaceOperation } from "./conversation-coding-workspace.js";

export { PatchError } from "./workspace-patch-parse.js";

export interface PatchFileReader {
  /** Raw UTF-8 text of an existing sandbox file, or null when absent. */
  (relativePath: string): string | null;
}

const sha = (text: string): string => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

function nearest(lines: string[], hunk: PatchHunk): string {
  const old = hunk.oldLines;
  if (!old.length) return "insertion hunk has no context to compare";
  let best = -1;
  let bestScore = 0;
  for (let k = 0; k + old.length <= lines.length; k += 1) {
    let score = 0;
    for (let j = 0; j < old.length; j += 1) if (lines[k + j] === old[j]) score += 1;
    if (score > bestScore) { best = k; bestScore = score; }
  }
  if (best < 0) return "no part of the file resembles the hunk";
  const j = old.findIndex((line, offset) => lines[best + offset] !== line);
  return `nearest match starts at line ${best + 1} (${bestScore}/${old.length} lines equal); first difference at line ${best + j + 1}: patch expects "${(old[j] ?? "").slice(0, 80)}" but file has "${(lines[best + j] ?? "").slice(0, 80)}"`;
}

function matchesAt(lines: string[], at: number, old: string[]): boolean {
  if (at < 0 || at + old.length > lines.length) return false;
  for (let k = 0; k < old.length; k += 1) if (lines[at + k] !== old[k]) return false;
  return true;
}

/** Apply hunks to LF-normalized text. Throws PatchError naming file, hunk index and nearest line. */
export function applyHunks(text: string, patch: FilePatch, maxOffset: number): string {
  const crlf = text.includes("\r\n");
  const normalized = text.replace(/\r\n/gu, "\n");
  let eol = normalized.endsWith("\n") || normalized === "";
  const lines = normalized === "" ? [] : normalized.split("\n");
  if (normalized.endsWith("\n")) lines.pop();
  let cursor = 0;
  let delta = 0;
  patch.hunks.forEach((hunk, index) => {
    const n = hunk.oldLines.length;
    let at = -1;
    if (patch.format === "codex") {
      let from = cursor;
      if (hunk.header) {
        const h = lines.findIndex((l, k) => k >= cursor && l.trim() === hunk.header);
        if (h < 0) throw hunkError(patch, index, lines, hunk, `context header "${hunk.header}" not found`);
        from = h + 1;
      }
      if (n === 0) at = hunk.header ? from : lines.length;
      else {
        if (hunk.eof && matchesAt(lines, lines.length - n, hunk.oldLines) && lines.length - n >= cursor) at = lines.length - n;
        for (let k = from; at < 0 && k + n <= lines.length; k += 1) if (matchesAt(lines, k, hunk.oldLines)) at = k;
      }
    } else {
      const base = (n === 0 ? (hunk.oldStart ?? 0) : (hunk.oldStart ?? 1) - 1) + delta;
      for (let off = 0; at < 0 && off <= maxOffset; off += 1) {
        for (const cand of off === 0 ? [base] : [base - off, base + off]) {
          if (cand >= cursor && matchesAt(lines, cand, hunk.oldLines)) { at = cand; break; }
        }
      }
    }
    if (at < 0) throw hunkError(patch, index, lines, hunk, patch.format === "unified" ? `expected at line ${(hunk.oldStart ?? 1) + delta} (offset search +/-${maxOffset})` : "context not found after the previous hunk");
    lines.splice(at, n, ...hunk.newLines);
    delta += hunk.newLines.length - n;
    cursor = at + hunk.newLines.length;
    if (hunk.oldNoEol !== undefined || hunk.newNoEol !== undefined) {
      if (cursor >= lines.length) eol = !hunk.newNoEol;
    }
  });
  const body = lines.join(crlf ? "\r\n" : "\n");
  return lines.length && eol ? body + (crlf ? "\r\n" : "\n") : body;
}

function hunkError(patch: FilePatch, index: number, lines: string[], hunk: PatchHunk, where: string): PatchError {
  return new PatchError("patch_hunk_mismatch",
    `${patch.path}: hunk ${index + 1} of ${patch.hunks.length} does not apply (${where}); ${nearest(lines, hunk)}. No files were changed. Re-read the file and regenerate the patch.`);
}

/** Convert a patch (either format) to an atomic workspace_apply_operations batch. */
export function buildPatchOperations(patchText: string, read: PatchFileReader, options: { maxOffset?: number } = {}): { operations: WorkspaceOperation[]; files: string[] } {
  const maxOffset = Math.max(0, Math.min(200, Math.floor(options.maxOffset ?? 0)));
  const virtual = new Map<string, string | null>();
  const current = (p: string): string | null => (virtual.has(p) ? virtual.get(p)! : read(p));
  const operations: WorkspaceOperation[] = [];
  const files: string[] = [];
  for (const patch of parsePatch(patchText)) {
    const before = current(patch.path);
    if (patch.kind === "add") {
      if (before !== null) throw new PatchError("patch_target_exists", `${patch.path}: Add File target already exists.`);
      const content = applyHunks("", patch, 0);
      const finalContent = patch.format === "codex" && content && !content.endsWith("\n") ? `${content}\n` : content;
      operations.push({ kind: "write", path: patch.path, content: finalContent, expected_sha256: null });
      virtual.set(patch.path, finalContent);
    } else if (before === null) {
      throw new PatchError("patch_target_missing", `${patch.path}: file to ${patch.kind} does not exist.`);
    } else if (patch.kind === "delete") {
      if (patch.hunks.length && applyHunks(before, patch, maxOffset) !== "") throw new PatchError("patch_hunk_mismatch", `${patch.path}: delete patch does not remove the whole file.`);
      operations.push({ kind: "delete", path: patch.path, expected_sha256: sha(before) });
      virtual.set(patch.path, null);
    } else {
      const after = patch.hunks.length ? applyHunks(before, patch, maxOffset) : before;
      if (patch.newPath && patch.newPath !== patch.path) {
        if (current(patch.newPath) !== null) throw new PatchError("patch_target_exists", `${patch.newPath}: move destination already exists.`);
        if (after === before) operations.push({ kind: "move", path: patch.path, destination: patch.newPath, expected_sha256: sha(before) });
        else operations.push({ kind: "write", path: patch.newPath, content: after, expected_sha256: null }, { kind: "delete", path: patch.path, expected_sha256: sha(before) });
        virtual.set(patch.path, null);
        virtual.set(patch.newPath, after);
        files.push(patch.newPath);
        continue;
      }
      operations.push({ kind: "write", path: patch.path, content: after, expected_sha256: sha(before) });
      virtual.set(patch.path, after);
    }
    files.push(patch.path);
  }
  return { operations, files };
}
