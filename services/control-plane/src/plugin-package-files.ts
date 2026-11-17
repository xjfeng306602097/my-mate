import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const MAX_FILES = 4096;
const MAX_BYTES = 32 * 1024 * 1024;

/** A bounded package snapshot also freezes the bytes used by installation. */
export function readPluginPackage(root: string): {
  digest: string;
  files: Array<{ relativePath: string; bytes: Buffer }>;
} {
  const files: Array<{ relativePath: string; bytes: Buffer }> = [];
  let bytes = 0;
  let entries = 0;
  function visit(target: string): void {
    if (++entries > MAX_FILES) throw new Error("Plugin package exceeds the 4096-entry limit.");
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) throw new Error("Plugin packages cannot contain symbolic links or junctions.");
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(target).sort()) visit(path.join(target, name));
      return;
    }
    if (!stat.isFile()) throw new Error("Plugin packages must contain only regular files and directories.");
    if (stat.size + bytes > MAX_BYTES) throw new Error("Plugin package exceeds the 32 MiB limit.");
    const content = fs.readFileSync(target);
    bytes += content.length;
    if (bytes > MAX_BYTES) throw new Error("Plugin package exceeds the 32 MiB limit.");
    files.push({ relativePath: path.relative(root, target).split(path.sep).join("/"), bytes: content });
  }
  if (!fs.lstatSync(root).isDirectory()) throw new Error("Plugin package source must be a directory.");
  visit(root);
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${Buffer.byteLength(file.relativePath)}:${file.relativePath}:${file.bytes.length}:`).update(file.bytes);
  return { digest: hash.digest("hex"), files };
}

export function digestPluginPackage(root: string): string {
  return readPluginPackage(root).digest;
}

export function writePluginPackage(root: string, files: ReturnType<typeof readPluginPackage>["files"]): void {
  fs.mkdirSync(root, { recursive: true });
  for (const file of files) {
    const target = path.resolve(root, file.relativePath);
    const relative = path.relative(root, target);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Invalid plugin package file path.");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.bytes, { flag: "wx", mode: 0o600 });
  }
}
