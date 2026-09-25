import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const script = path.resolve("scripts/check-module-freshness.mjs");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-module-gate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "services", "example");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: "@my-mate/example" }));
  fs.writeFileSync(path.join(directory, "README.md"), "# Example\n\n## Known Limitations and Deferred Work\n\nLocal only.\n");
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8" });
  assert.equal(run("--write").status, 0);
  return { root, directory, run };
}

test("module freshness check emits a first-level dependency graph", () => {
  const result = spawnSync(process.execPath, [script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schema_version, 1);
  assert.ok(report.modules.some((module) => module.path === "services/control-plane"));
  assert.deepEqual(report.problems, []);
});

test("a new dependency makes the graph stale until explicitly regenerated", (t) => {
  const { root, directory, run } = fixture(t);
  const sibling = path.join(root, "packages", "shared");
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, "package.json"), JSON.stringify({ name: "@my-mate/shared" }));
  fs.copyFileSync(path.join(directory, "README.md"), path.join(sibling, "README.md"));
  fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({
    name: "@my-mate/example", dependencies: { "@my-mate/shared": "file:../../packages/shared" },
  }));
  const stale = run();
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /graph.json is stale/);
  assert.equal(run("--write").status, 0);
  assert.equal(run().status, 0);
});

test("regeneration cannot mask missing documentation or unresolved peer dependencies", (t) => {
  const { directory, run } = fixture(t);
  fs.unlinkSync(path.join(directory, "README.md"));
  fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({
    name: "@my-mate/example", peerDependencies: { "@my-mate/absent": "*" },
  }));
  const invalid = run("--write");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /README.md is required/);
  assert.match(invalid.stderr, /internal dependency @my-mate\/absent/);
});

test("an existing README must state limitations and a malformed graph fails", (t) => {
  const { root, directory, run } = fixture(t);
  fs.writeFileSync(path.join(directory, "README.md"), "# Example\n");
  fs.writeFileSync(path.join(root, "docs", "architecture", "module-dependency-graph.json"), "{broken");
  const invalid = run();
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Known Limitations and Deferred Work/);
  assert.match(invalid.stderr, /graph.json is invalid/);
});
