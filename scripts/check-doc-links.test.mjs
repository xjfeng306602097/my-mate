import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const script = path.resolve("scripts/check-doc-links.mjs");
test("clean-checkout docs defer generated evidence while strict audits require it", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-doc-links-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "docs"));
  const doc = path.join(root, "docs", "review.md");
  fs.writeFileSync(doc, "[evidence](../output/test/result.json)\n");
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8" });
  const sourceCheck = run();
  assert.equal(sourceCheck.status, 0);
  assert.match(sourceCheck.stdout, /1 generated evidence target/);
  assert.equal(run("--require-artifacts").status, 1);
  fs.writeFileSync(doc, "[runtime manifest](../apps/desktop/runtime/runtime-manifest.json)\n[release](../apps/desktop/release/release-artifacts.json)\n");
  assert.equal(run().status, 0);
  assert.equal(run("--require-artifacts").status, 1);
  for (const link of ["missing-source.md", "../output-copy/missing.json", "../output/../../escape.json"]) {
    fs.writeFileSync(doc, `[broken](${link})\n`);
    assert.equal(run().status, 1, link);
  }
  fs.writeFileSync(doc, "A valid document.\n");
  fs.writeFileSync(path.join(root, "README.md"), "[setup](missing-setup.md)\n");
  assert.equal(run().status, 1, "the public root README must have valid source links too");
  fs.writeFileSync(path.join(root, "README.md"), "[guide](docs/review.md)\n");
  assert.equal(run().status, 0);
  fs.writeFileSync(path.join(root, "README.md"), "# Public source checkout\n");
  fs.unlinkSync(doc);
  fs.rmdirSync(path.join(root, "docs"));
  assert.equal(run().status, 0, "public checkouts do not require local-only docs");
});
