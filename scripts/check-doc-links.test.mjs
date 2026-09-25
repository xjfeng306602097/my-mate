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
  for (const link of ["missing-source.md", "../output-copy/missing.json", "../output/../../escape.json"]) {
    fs.writeFileSync(doc, `[broken](${link})\n`);
    assert.equal(run().status, 1, link);
  }
});
