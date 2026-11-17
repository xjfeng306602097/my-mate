import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { sourceBinding } from "./desktop-release-binding.mjs";
import { commandEvidence, validateCommandEvidence } from "./verification-evidence.mjs";

test("command evidence rejects legacy reports, changed source, edited logs and path traversal", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "verification-evidence-"));
  try {
    fs.writeFileSync(path.join(root, ".gitignore"), "output/\n"); fs.writeFileSync(path.join(root, "source.js"), "export {};\n");
    for (const args of [["init"], ["add", "."], ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "fixture"]]) execFileSync("git", args, { cwd: root, stdio: "ignore" });
    const binding = sourceBinding(root);
    const file = path.join(root, "output/check.log"); fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, "actual command output");
    const results = { source_binding: binding, source_stable: true, final_source_digest: binding.source_tree_digest, commands: [{ status: "passed", exit_code: 0, evidence: commandEvidence(file, root) }] };
    assert.equal(validateCommandEvidence(results, root), true);
    assert.equal(validateCommandEvidence({ commands: results.commands }, root), false);
    fs.appendFileSync(file, "tamper"); assert.equal(validateCommandEvidence(results, root), false); fs.writeFileSync(file, "actual command output");
    fs.appendFileSync(path.join(root, "source.js"), "// changed\n"); assert.equal(validateCommandEvidence(results, root), false); fs.writeFileSync(path.join(root, "source.js"), "export {};\n");
    assert.equal(validateCommandEvidence({ ...results, source_stable: false }, root), false);
    results.commands[0].evidence.file = "../escape.log"; assert.equal(validateCommandEvidence(results, root), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
