import fs from "node:fs";
import path from "node:path";
import { sourceBinding, sha256 } from "./desktop-release-binding.mjs";

/** Old, edited, or differently-bound evidence must never inherit a passing status. */
export function validateCommandEvidence(results, root) {
  const current = sourceBinding(root);
  if (!results?.source_binding || results.source_binding.commit !== current.commit ||
    results.source_binding.source_tree_digest !== current.source_tree_digest || results.source_stable !== true ||
    results.final_source_digest !== current.source_tree_digest || !Array.isArray(results.commands) || !results.commands.length) return false;
  return results.commands.every(command => {
    const relative = command.evidence?.file;
    if (command.status !== "passed" || command.exit_code !== 0 || typeof relative !== "string" ||
      path.isAbsolute(relative) || /[:\0]/u.test(relative) || relative.split(/[\\/]/u).some(part => !part || part === "." || part === "..")) return false;
    const file = path.resolve(root, relative);
    return fs.existsSync(file) && fs.lstatSync(file).isFile() && sha256(fs.readFileSync(file)) === command.evidence.sha256;
  });
}

export function commandEvidence(file, root) {
  return { file: path.relative(root, file).replaceAll("\\", "/"), sha256: sha256(fs.readFileSync(file)) };
}
