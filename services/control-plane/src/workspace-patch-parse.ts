/** Parsers for git-style unified diffs and the Codex apply_patch envelope. Pure; no filesystem access. */

export class PatchError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export interface PatchHunk {
  oldLines: string[];
  newLines: string[];
  /** 1-based start in the old file (unified only). */
  oldStart?: number;
  /** Codex `@@ header` context line. */
  header?: string;
  eof?: boolean;
  oldNoEol?: boolean;
  newNoEol?: boolean;
}

export interface FilePatch {
  kind: "add" | "delete" | "update";
  path: string;
  /** Set for rename / move. */
  newPath?: string;
  hunks: PatchHunk[];
  format: "unified" | "codex";
}

const splitPatch = (text: string): string[] => text.split(/\r?\n/u);

export function detectPatchFormat(text: string): "codex" | "unified" {
  return /^\s*\*\*\* Begin Patch\s*$/mu.test(text) ? "codex" : "unified";
}

export function parsePatch(text: string): FilePatch[] {
  if (typeof text !== "string" || !text.trim()) throw new PatchError("invalid_patch", "patch must be a non-empty string.");
  const patches = detectPatchFormat(text) === "codex" ? parseCodex(text) : parseUnified(text);
  if (!patches.length) throw new PatchError("invalid_patch", "The patch contains no file changes.");
  return patches;
}

function parseCodex(text: string): FilePatch[] {
  const lines = splitPatch(text);
  let i = lines.findIndex((line) => line.trim() === "*** Begin Patch");
  const end = lines.findIndex((line, index) => index > i && line.trim() === "*** End Patch");
  if (end < 0) throw new PatchError("invalid_patch", "Missing '*** End Patch' line.");
  const out: FilePatch[] = [];
  i += 1;
  while (i < end) {
    const line = lines[i]!;
    const add = /^\*\*\* Add File: (.+)$/u.exec(line);
    const del = /^\*\*\* Delete File: (.+)$/u.exec(line);
    const upd = /^\*\*\* Update File: (.+)$/u.exec(line);
    if (!line.trim()) { i += 1; continue; }
    if (add) {
      const added: string[] = [];
      i += 1;
      while (i < end && !lines[i]!.startsWith("*** ")) {
        if (!lines[i]!.startsWith("+")) throw new PatchError("invalid_patch", `Add File ${add[1]}: line ${i + 1} must start with '+'.`);
        added.push(lines[i]!.slice(1));
        i += 1;
      }
      out.push({ kind: "add", path: add[1]!.trim(), format: "codex", hunks: [{ oldLines: [], newLines: added }] });
    } else if (del) {
      out.push({ kind: "delete", path: del[1]!.trim(), format: "codex", hunks: [] });
      i += 1;
    } else if (upd) {
      const patch: FilePatch = { kind: "update", path: upd[1]!.trim(), format: "codex", hunks: [] };
      i += 1;
      const move = /^\*\*\* Move to: (.+)$/u.exec(lines[i] || "");
      if (move) { patch.newPath = move[1]!.trim(); i += 1; }
      let hunk: PatchHunk | null = null;
      while (i < end && !/^\*\*\* (Add|Delete|Update) File: /u.test(lines[i]!)) {
        const l = lines[i]!;
        if (l.startsWith("@@")) {
          hunk = { oldLines: [], newLines: [], ...(l.slice(2).trim() ? { header: l.slice(2).trim() } : {}) };
          patch.hunks.push(hunk);
        } else if (l === "*** End of File") {
          if (hunk) hunk.eof = true;
        } else {
          if (!hunk) { hunk = { oldLines: [], newLines: [] }; patch.hunks.push(hunk); }
          const sign = l[0];
          const body = l.slice(1);
          if (sign === "+") hunk.newLines.push(body);
          else if (sign === "-") hunk.oldLines.push(body);
          else if (sign === " " || l === "") { hunk.oldLines.push(body); hunk.newLines.push(body); }
          else throw new PatchError("invalid_patch", `Update File ${patch.path}: unexpected line ${i + 1}: ${l.slice(0, 80)}`);
        }
        i += 1;
      }
      if (!patch.hunks.length && !patch.newPath) throw new PatchError("invalid_patch", `Update File ${patch.path} has no hunks.`);
      out.push(patch);
    } else {
      throw new PatchError("invalid_patch", `Unexpected line ${i + 1}: ${line.slice(0, 80)}`);
    }
  }
  return out;
}

function cleanName(raw: string): string | null {
  let name = raw.split("\t")[0]!.trim();
  if (name.startsWith("\"") && name.endsWith("\"")) name = name.slice(1, -1);
  return name === "/dev/null" ? null : name;
}

function stripPrefix(name: string, prefix: "a/" | "b/"): string {
  return name.startsWith(prefix) ? name.slice(2) : name;
}

const isFileHeader = (lines: string[], i: number): boolean =>
  lines[i]!.startsWith("--- ") && (lines[i + 1] || "").startsWith("+++ ");

function parseUnified(text: string): FilePatch[] {
  const lines = splitPatch(text);
  const out: FilePatch[] = [];
  let i = 0;
  let renameFrom: string | null = null;
  let renameTo: string | null = null;
  let gitNew = false;
  let gitDelete = false;
  let gitPaths: [string, string] | null = null;
  const flushPureGit = (): void => {
    if (renameFrom && renameTo) out.push({ kind: "update", path: renameFrom, newPath: renameTo, hunks: [], format: "unified" });
  };
  while (i < lines.length) {
    const line = lines[i]!;
    const git = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/u.exec(line);
    if (git) {
      flushPureGit();
      renameFrom = renameTo = null; gitNew = gitDelete = false;
      gitPaths = [git[1]!, git[2]!];
      i += 1; continue;
    }
    if (line.startsWith("rename from ")) { renameFrom = line.slice(12).trim(); i += 1; continue; }
    if (line.startsWith("rename to ")) { renameTo = line.slice(10).trim(); i += 1; continue; }
    if (line.startsWith("new file mode")) { gitNew = true; i += 1; continue; }
    if (line.startsWith("deleted file mode")) { gitDelete = true; i += 1; continue; }
    if (!isFileHeader(lines, i)) { i += 1; continue; }
    const oldName = cleanName(line.slice(4));
    const newName = cleanName(lines[i + 1]!.slice(4));
    i += 2;
    const oldPath = oldName === null ? null : stripPrefix(oldName, "a/");
    const newPath = newName === null ? null : stripPrefix(newName, "b/");
    const kind = oldPath === null || gitNew ? "add" : newPath === null || gitDelete ? "delete" : "update";
    const target = kind === "add" ? (newPath ?? gitPaths?.[1] ?? "") : (oldPath ?? gitPaths?.[0] ?? "");
    const patch: FilePatch = { kind, path: target, hunks: [], format: "unified" };
    if (kind === "update" && newPath && newPath !== oldPath) patch.newPath = newPath;
    renameFrom = renameTo = null; gitNew = gitDelete = false;
    i = parseUnifiedHunks(lines, i, patch);
    out.push(patch);
  }
  flushPureGit();
  return out;
}

function parseUnifiedHunks(lines: string[], start: number, patch: FilePatch): number {
  let i = start;
  while (i < lines.length) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(lines[i]!);
    if (!m) {
      if (lines[i]!.startsWith("diff --git ") || isFileHeader(lines, i)) break;
      i += 1; continue;
    }
    const hunk: PatchHunk = { oldLines: [], newLines: [], oldStart: Number(m[1]) };
    let oldLeft = m[2] === undefined ? 1 : Number(m[2]);
    let newLeft = m[4] === undefined ? 1 : Number(m[4]);
    i += 1;
    let last = "";
    while (i < lines.length) {
      const l = lines[i]!;
      if (oldLeft <= 0 && newLeft <= 0 && !l.startsWith("\\")) break;
      if (l.startsWith("@@ ") || l.startsWith("diff --git ") || isFileHeader(lines, i)) break;
      const sign = l[0] ?? " ";
      const body = l.slice(1);
      if (sign === "\\") {
        if (last === "-") hunk.oldNoEol = true;
        else { hunk.newNoEol = true; if (last === " ") hunk.oldNoEol = true; }
        i += 1; continue;
      }
      if (sign === "+") { hunk.newLines.push(body); newLeft -= 1; }
      else if (sign === "-") { hunk.oldLines.push(body); oldLeft -= 1; }
      else if (sign === " " || l === "") { hunk.oldLines.push(body); hunk.newLines.push(body); oldLeft -= 1; newLeft -= 1; }
      else break;
      last = sign;
      i += 1;
    }
    patch.hunks.push(hunk);
  }
  return i;
}
