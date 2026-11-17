import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { bindingDigest, sha256, sourceBinding, validateReleaseVerificationReport } from "./desktop-release-binding.mjs";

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
  for (const file of ["desktop-release-binding.mjs", "desktop-signatures.mjs", "hash-desktop-release.mjs", "verify-desktop-release.mjs", "run-bound-acceptance.mjs"]) {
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
      producer: "my-mate-desktop-release/v1", source_stable: true, candidate_only: false,
      checks: ["check", "test", "live_provider", "process_restart", "electron_ui"].map((kind) => ({ name: kind, kind, ok: true, fixture: false, exit_code: 0, evidence: { file: rawFile, sha256: sha256("actual test output") } })) }));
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

test("strict release rejects ambiguous, unstable, failed or generic command evidence", () => {
  const root = fixture();
  try {
    const binding = sourceBinding(root);
    const report = { schema_version: 1, source_binding_digest: binding.source_tree_digest, commit: binding.commit,
      producer: "my-mate-desktop-release/v1", source_stable: true, candidate_only: false,
      checks: [{ name: "live_provider", kind: "live_provider", ok: true, fixture: false, exit_code: 0,
        evidence: { file: "live/acceptance.log", sha256: sha256("fixture gate output") } }] };
    assert.doesNotThrow(() => validateReleaseVerificationReport(report, binding, { strict: true }));
    for (const patch of [{ producer: undefined }, { source_stable: undefined }, { source_stable: false }, { candidate_only: undefined }, { candidate_only: true }]) {
      assert.throws(() => validateReleaseVerificationReport({ ...report, ...patch }, binding, { strict: true }), /strict|maintained|stable|candidate/iu);
    }
    for (const patch of [{ fixture: undefined }, { fixture: true }, { exit_code: undefined }, { exit_code: 1 }]) {
      assert.throws(() => validateReleaseVerificationReport({ ...report, checks: [{ ...report.checks[0], ...patch }] }, binding, { strict: true }), /strict|invalid/iu);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("release acceptance refuses arbitrary commands and checks live provider subresults", () => {
  const root = fixture();
  try {
    const cli = path.join(root, "scripts/run-bound-acceptance.mjs");
    const exec = args => execFileSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", env: process.env });
    assert.throws(() => exec(["--release", "--kind", "live_provider", "--output", "output/rejected", "--live", "--", "-e", "process.exit(0)"]), /maintained|release|Usage/iu);
    assert.equal(fs.existsSync(path.join(root, "output/rejected")), false);
    write(root, "scripts/live-acceptance.mjs", "import fs from 'node:fs'; const file=process.argv.find(x=>x.startsWith('--output=')).slice(9); fs.writeFileSync(file,JSON.stringify({status:'passed',lanes:[]}));");
    execFileSync("git", ["add", "scripts/live-acceptance.mjs"], { cwd: root });
    execFileSync("git", ["commit", "-m", "fixture producer"], { cwd: root });
    assert.throws(() => exec(["--release", "--kind", "live_provider", "--output", "output/no-provider"]));
    const report = JSON.parse(fs.readFileSync(path.join(root, "output/no-provider/live_provider-verification.json"), "utf8"));
    assert.equal(report.checks[0].ok, false);
    assert.equal(report.checks[0].error_code, "live_provider_evidence_missing");
    assert.equal(report.checks[0].fixture, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Desktop publishing follows build, maintained acceptance, hashing and strict verification", () => {
  const workflow = fs.readFileSync(".github/workflows/desktop-release.yml", "utf8");
  const build = workflow.indexOf("run: npm run desktop:dist");
  const acceptance = workflow.indexOf("node scripts/run-bound-acceptance.mjs --release");
  const hash = workflow.indexOf("npm run desktop:hash");
  const verify = workflow.indexOf("run: node scripts/verify-desktop-release.mjs");
  const publish = workflow.indexOf("uses: softprops/action-gh-release");
  assert.ok(build > 0 && build < acceptance && acceptance < hash && hash < verify && verify < publish);
  assert.match(workflow.slice(hash, verify), /MY_MATE_REQUIRE_DESKTOP_ARTIFACTS: "true"/u);
  assert.match(workflow, /MY_MATE_RELEASE_EVIDENCE = \$reports/u);
  assert.match(workflow, /MY_MATE_LIVE_PROVIDERS: \$\{\{ vars\.MY_MATE_LIVE_PROVIDERS \}\}/u);
  assert.equal(workflow.slice(0, workflow.indexOf("steps:")).includes("MY_MATE_REQUIRE_DESKTOP_SIGNING"), false,
    "signing configuration must not leak into acceptance fixtures");
  assert.match(workflow.slice(build, acceptance), /Get-AuthenticodeSignature/u);
  assert.match(workflow.slice(publish), /release-artifacts\.json/u);
  assert.match(workflow.slice(publish), /acceptance-evidence\.zip/u);
});
