import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { bindingDigest, sha256, sourceBinding } from "./desktop-release-binding.mjs";

const repoScripts = path.resolve("scripts");
function run(root, file, env = {}) {
  return execFileSync(process.execPath, [path.join(root, "scripts", file)], { cwd: root, encoding: "utf8", env: { ...process.env, ...env } });
}
function write(root, file, text = "") {
  const target = path.join(root, ...file.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-release-binding-"));
  fs.mkdirSync(path.join(root, "scripts"));
  for (const file of ["desktop-release-binding.mjs", "hash-desktop-release.mjs", "verify-desktop-release.mjs"]) {
    fs.copyFileSync(path.join(repoScripts, file), path.join(root, "scripts", file));
  }
  write(root, ".gitignore", "apps/desktop/runtime/\napps/desktop/release/\n");
  write(root, "package.json", '{"version":"1.0.0"}');
  write(root, "apps/desktop/package.json", '{"version":"1.0.0"}');
  write(root, "package-lock.json", "lock-a");
  execFileSync("git", ["init"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-m", "fixture"], { cwd: root });
  const binding = sourceBinding(root);
  for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.md", "packages/execution-runtime/package.json", "packages/execution-runtime/dist/process-output.js", "packages/execution-runtime/dist/native-sandbox.js"]) write(root, `apps/desktop/runtime/${file}`);
  for (const file of ["services/control-plane/dist/src/server.js", "services/control-plane/dist/src/db/migrations/0001-system.sql", "services/api-gateway/dist/src/server.js", "apps/studio/server.mjs", "apps/studio/index.html", "schemas/.keep", "plugins/.keep", "skills/.keep"]) write(root, `apps/desktop/runtime/${file}`);
  write(root, "apps/desktop/runtime/runtime-manifest.json", JSON.stringify({ release_binding: binding, release_binding_digest: bindingDigest(binding) }));
  write(root, "apps/desktop/release/app.exe", "artifact-a");
  return root;
}

test("release hash is repeatable and gates stale, dirty, lockfile, and tampered inputs", () => {
  const root = fixture();
  try {
    run(root, "hash-desktop-release.mjs");
    const first = fs.readFileSync(path.join(root, "apps/desktop/release/release-artifacts.json"), "utf8");
    run(root, "hash-desktop-release.mjs");
    assert.equal(fs.readFileSync(path.join(root, "apps/desktop/release/release-artifacts.json"), "utf8"), first);
    assert.throws(() => run(root, "verify-desktop-release.mjs", { MY_MATE_REQUIRE_DESKTOP_ARTIFACTS: "true" }), /requires an .exe artifact and verification evidence/u);
    const evidence = path.join(root, 'apps/desktop/runtime/test-evidence.json');
    const rawFile = "raw/check.txt";
    write(root, `apps/desktop/runtime/${rawFile}`, "actual test output");
    const binding = sourceBinding(root);
    fs.writeFileSync(evidence, JSON.stringify({ schema_version: 1, source_binding_digest: binding.source_tree_digest, commit: binding.commit,
      checks: ["check", "test", "live_provider", "process_restart", "electron_ui"].map((kind) => ({ name: kind, kind, ok: true, evidence: { file: rawFile, sha256: sha256("actual test output") } })) }));
    run(root, "hash-desktop-release.mjs", { MY_MATE_RELEASE_EVIDENCE: evidence });
    run(root, "verify-desktop-release.mjs", { MY_MATE_REQUIRE_DESKTOP_ARTIFACTS: "true" });
    fs.appendFileSync(path.join(root, "apps/desktop/release/evidence", rawFile), "tampered evidence");
    assert.throws(() => run(root, "verify-desktop-release.mjs"), /check evidence digest mismatch/u);
    run(root, "hash-desktop-release.mjs", { MY_MATE_RELEASE_EVIDENCE: evidence });
    fs.appendFileSync(path.join(root, "apps/desktop/release/app.exe"), "tamper");
    assert.throws(() => run(root, "verify-desktop-release.mjs"), /artifact digest mismatch/u);
    fs.writeFileSync(path.join(root, "apps/desktop/release/app.exe"), "artifact-a");
    fs.appendFileSync(path.join(root, "package-lock.json"), "changed");
    assert.throws(() => run(root, "hash-desktop-release.mjs"), /clean runtime built from the current candidate/u);
    fs.writeFileSync(path.join(root, "package-lock.json"), "lock-a");
    fs.appendFileSync(path.join(root, "new-source.mjs"), "export {};\n");
    assert.throws(() => run(root, "verify-desktop-release.mjs"), /source binding does not match|dirty/u);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
