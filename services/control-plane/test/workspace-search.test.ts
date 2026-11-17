import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeSearchArgs, runWorkspaceSearch, runWorkspaceGlob, type WalkOptions } from "../src/workspace-search.js";
import { loadProjectInstructions } from "../src/project-instructions.js";

function fixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ws-search-"));
  const w = (p: string, c: string) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), c); };
  w("src/a.ts", "const Foo = 1;\nfunction bar() {}\nfoo();\n");
  w("src/b.py", "def foo(): pass\n");
  w("docs/n.md", "# Foo\n");
  w("node_modules/x/i.ts", "foo\n");
  w("ignored/z.ts", "foo\n");
  w(".gitignore", "ignored/\n");
  fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([102, 111, 111, 0]));
  return root;
}
const walk = (root: string, start = root, ext: Partial<WalkOptions> = {}): WalkOptions => ({
  root, startAbsolute: start, includeIgnored: false, canTraverse: () => true, canRead: () => true, tick: () => {}, maxFiles: 1000, maxDirectories: 1000, ...ext,
});
const search = (root: string, raw: Record<string, unknown>) => runWorkspaceSearch({ args: normalizeSearchArgs(raw), walk: walk(root) });

test("regex, case, type, glob, gitignore, binary", async () => {
  const root = fixture();
  let r = await search(root, { pattern: "fo+(?![a-z])", output_mode: "files_with_matches" });
  assert.deepEqual(r.files, ["src/a.ts", "src/b.py"]);
  r = await search(root, { pattern: "foo", case_insensitive: true, output_mode: "files_with_matches" });
  assert.deepEqual(r.files, ["docs/n.md", "src/a.ts", "src/b.py"]);
  r = await search(root, { pattern: "foo", type: "py", output_mode: "files_with_matches" });
  assert.deepEqual(r.files, ["src/b.py"]);
  r = await search(root, { pattern: "foo", glob: ["**/*.ts"], exclude_glob: "docs/**", output_mode: "count" });
  assert.deepEqual(r.counts, [{ path: "src/a.ts", count: 1 }]);
  await assert.rejects(search(root, { pattern: "(" }), /Invalid regular expression/);
});

test("context lines, offset, legacy query", async () => {
  const root = fixture();
  let r = await search(root, { pattern: "bar", "-C": 1 }) as { results: Array<{ line: number; before: string[]; after: string[] }> };
  assert.equal(r.results[0]!.line, 2);
  assert.deepEqual(r.results[0]!.before, ["const Foo = 1;"]);
  assert.deepEqual(r.results[0]!.after, ["foo();"]);
  const legacy = await search(root, { query: "FOO" }) as { results: Array<{ path: string }> };
  assert.ok(legacy.results.length >= 3);
  const paged = await search(root, { query: "foo", offset: 1, head_limit: 1 }) as { results: unknown[] };
  assert.equal(paged.results.length, 1);
  const multi = await search(root, { pattern: "bar[(][)] [{][}].foo", multiline: true }) as { results: Array<{ line: number }> };
  assert.equal(multi.results[0]!.line, 2);
});

test("explicit ignored dir, scope denial, glob tool", async () => {
  const root = fixture();
  const inside = await runWorkspaceSearch({ args: normalizeSearchArgs({ pattern: "foo", output_mode: "files_with_matches" }), walk: walk(root, path.join(root, "node_modules"), { includeIgnored: true }) });
  assert.deepEqual(inside.files, ["node_modules/x/i.ts"]);
  const denied = await runWorkspaceSearch({ args: normalizeSearchArgs({ pattern: "foo", output_mode: "files_with_matches" }), walk: walk(root, root, { canRead: (p) => !p.startsWith("src/") }) });
  assert.deepEqual(denied.files, ["docs/n.md"].filter(() => false));
  const g = await runWorkspaceGlob({ patterns: ["src/**/*.ts"], walk: walk(root) });
  assert.deepEqual(g.files, ["src/a.ts"]);
});

test("project instructions: nesting, imports, caps, hash stability", () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, "AGENTS.md"), "root rules\n@docs/extra.md\n");
  fs.writeFileSync(path.join(root, "docs", "extra.md"), "imported text");
  fs.writeFileSync(path.join(root, "src", "CLAUDE.md"), "nested rules");
  const outside = path.join(os.tmpdir(), "outside-secret.md");
  fs.writeFileSync(outside, "SECRET");
  fs.appendFileSync(path.join(root, "AGENTS.md"), `@../${path.basename(outside)}\n`);
  const a = loadProjectInstructions(root, { cwd: "src", globalDir: null });
  assert.match(a.text!, /Project instructions from AGENTS\.md/);
  assert.match(a.text!, /imported text/);
  assert.match(a.text!, /nested rules/);
  assert.doesNotMatch(a.text!, /SECRET/);
  assert.equal(loadProjectInstructions(root, { cwd: "src", globalDir: null }).hash, a.hash);
  assert.equal(loadProjectInstructions(root, { globalDir: null }).text!.includes("nested rules"), false);
  fs.writeFileSync(path.join(root, "AGENTS.md"), "x".repeat(40_000));
  const big = loadProjectInstructions(root, { globalDir: null, maxTotalBytes: 1000 });
  assert.equal(big.truncated, true);
  assert.ok(big.text!.length < 1300);
  fs.writeFileSync(path.join(root, "AGENTS.md"), "changed");
  assert.notEqual(loadProjectInstructions(root, { globalDir: null }).hash, a.hash);
});

import { resolveRipgrepPath } from "../src/workspace-search-rg.js";

test("rg and JS engines agree on a fixture", async (t) => {
  const rg = resolveRipgrepPath();
  if (!rg) { t.skip("ripgrep unavailable"); return; }
  const root = fixture();
  const cases: Array<Record<string, unknown>> = [
    { pattern: "foo", case_insensitive: true, output_mode: "files_with_matches" },
    { pattern: "foo", output_mode: "count" },
    { pattern: "bar", "-C": 1 },
    { pattern: "Foo", type: "ts" },
    { pattern: "foo", glob: ["**/*.py"], literal: true },
    { pattern: "foo", exclude_glob: "docs/**", case_insensitive: true },
  ];
  for (const raw of cases) {
    const viaRg = await runWorkspaceSearch({ args: normalizeSearchArgs(raw), walk: walk(root), rgPath: rg });
    const viaJs = await runWorkspaceSearch({ args: normalizeSearchArgs(raw), walk: walk(root) });
    assert.equal(viaRg.engine, "ripgrep");
    const strip = (v: Record<string, unknown>) => JSON.stringify({ r: v.results, f: v.files, c: v.counts });
    assert.equal(strip(viaRg), strip(viaJs), JSON.stringify(raw));
  }
});

test("walk skips symlinks escaping the workspace", async () => {
  const root = fixture();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ws-outside-"));
  fs.writeFileSync(path.join(outside, "secret.txt"), "foo secret");
  try { fs.symlinkSync(outside, path.join(root, "link"), "junction"); } catch { return; }
  const r = await search(root, { pattern: "secret", output_mode: "files_with_matches" });
  assert.deepEqual(r.files, []);
  const g = await runWorkspaceGlob({ patterns: ["**/*.txt"], walk: walk(root) });
  assert.deepEqual(g.files, []);
});

test("rg results obey scope traverse/read policy like the JS walk", async (t) => {
  const rg = resolveRipgrepPath();
  if (!rg) { t.skip("ripgrep unavailable"); return; }
  const root = fixture();
  fs.writeFileSync(path.join(root, ".env"), "FOO_SECRET=foo\n");
  try {
    const policy = {
      canTraverse: (p: string) => !p.startsWith("src"),
      canRead: (p: string) => p !== ".env" && !p.startsWith("src/"),
    };
    const raw = { pattern: "foo", case_insensitive: true, output_mode: "content" };
    const viaRg = await runWorkspaceSearch({ args: normalizeSearchArgs(raw), walk: walk(root, root, policy), rgPath: rg });
    const viaJs = await runWorkspaceSearch({ args: normalizeSearchArgs(raw), walk: walk(root, root, policy) });
    assert.equal(viaRg.engine, "ripgrep");
    const text = JSON.stringify(viaRg);
    assert.doesNotMatch(text, /FOO_SECRET/);
    assert.doesNotMatch(text, /src\//);
    const paths = (result: Record<string, unknown>) => (result.results as Array<{ path: string }>).map((hit) => hit.path).sort();
    assert.deepEqual(paths(viaRg), paths(viaJs));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
