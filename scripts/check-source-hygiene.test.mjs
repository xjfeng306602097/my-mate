import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertPublicSourcePaths, maintainedSourcePaths } from "./desktop-release-binding.mjs";

test("private files stay excluded and force-adding one blocks checks and source snapshots", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-source-hygiene-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, windowsHide: true, stdio: "pipe" });
  try {
    const policy = fs.readFileSync(".gitignore", "utf8");
    fs.writeFileSync(path.join(root, ".gitignore"), policy);
    git("init", "--quiet");
    const privateFiles = [".env", "config/.env.production", "config/.npmrc", "config/provider.pem", "config/signing.p12", "config/release.keystore", "config/private.key", "config/client.pfx", "config/trust.jks", ".ssh/id_ed25519", "state/session.sqlite3-wal", "state/cache.db", "state/cache.sqlite-journal", "state/trace.har", "state/control-plane-provider-key.json", "state/studio-bearer-token.json", "state/storage-state.json", "state/storageState.json", "profile/Cookies", "profile/Login Data", "profile/Local State", "state/.auth/session.json", "services/control-plane/.playwright-mcp/page.png"];
    privateFiles.push("state/__pycache__/worker.cpython-313.pyc", "state/module.pyc");
    privateFiles.push(".envrc", "config/.netrc", "config/_netrc", "config/.pypirc", "state/.git-credentials", "state/credentials.json", "state/.credentials.json", "state/auth.json", "state/auth-state.json", "state/token.json", "state/tokens.json", "state/provider.credentials.json", "state/provider.secrets.json", "state/runtime.log");
    privateFiles.push("docs/private-plan.md", "output/audit.json", "tmp/session.txt", "research/review.md", "prototypes/demo.html", "Claude outputs/notes.md", ".codex-logs/turn.json", ".codex-tmp/turn.txt", "services/control-plane/liepin-gz-ai.yml", "services/control-plane/src/relational/conversation/integration-notes.md");
    for (const file of privateFiles) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "synthetic private fixture\n");
      assert.doesNotThrow(() => git("check-ignore", "--quiet", "--", file), file);
      assert.throws(() => assertPublicSourcePaths([file]), /cannot be distributed/u, file);
    }
    assert.doesNotThrow(() => assertPublicSourcePaths(["README.md", ".env.example", "config/.env.production.example", ".npmrc.example", "config/auth.example.json", "config/credentials.example.json", "apps/mobile/android/app/debug.keystore", "services/control-plane/src/provider-secret-store.ts"]));
    assert.throws(() => assertPublicSourcePaths(["docs/private-plan.md"]), /cannot be distributed/u);
    assert.deepEqual(maintainedSourcePaths(root), [".gitignore"]);
    fs.mkdirSync(path.join(root, "scripts"));
    for (const file of ["check-source-hygiene.mjs", "desktop-release-binding.mjs"]) fs.copyFileSync(path.resolve("scripts", file), path.join(root, "scripts", file));
    git("add", "-f", "--", "config/provider.pem");
    assert.throws(() => maintainedSourcePaths(root), /config\/provider\.pem/u);
    assert.throws(() => execFileSync(process.execPath, ["scripts/check-source-hygiene.mjs"], { cwd: root, windowsHide: true, stdio: "pipe" }), /cannot be distributed/u);
  } finally {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
