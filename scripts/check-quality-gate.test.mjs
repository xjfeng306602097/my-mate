import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const script = path.resolve("scripts/check-quality-gate.mjs");
function git(dir, args) { return execFileSync("git", args, { cwd: dir, encoding: "utf8" }); }
function write(dir, file, source) { const target = path.join(dir, file); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, source); }
function baseline(dir, monoliths = {}) {
  const file = path.join(dir, "quality-baseline.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, monoliths, migrationExemptions: { controlPlaneAppRouteLines: [] } }));
  return file;
}
function repository() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-quality-"));
  git(dir, ["init", "--quiet"]); git(dir, ["config", "user.email", "quality@example.test"]); git(dir, ["config", "user.name", "Quality Gate"]);
  write(dir, "src/initial.ts", "const initial: unknown = 1;\n"); git(dir, ["add", "."]); git(dir, ["commit", "--quiet", "-m", "initial"]);
  return dir;
}
function run(dir, args) { const result = spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: "utf8" }); return { status: result.status, output: `${result.stdout}${result.stderr}` }; }

test("committed range rejects violations in a clean checkout", () => {
  const dir = repository();
  try {
    const base = git(dir, ["rev-parse", "HEAD"]).trim(); write(dir, "src/committed.ts", "const value: any = 1;\n"); git(dir, ["add", "."]); git(dir, ["commit", "--quiet", "-m", "violation"]);
    const result = run(dir, ["--base", base, "--head", "HEAD", "--baseline", baseline(dir)]);
    assert.equal(result.status, 1); assert.match(result.output, /explicit any/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("committed legal range passes", () => {
  const dir = repository();
  try {
    const base = git(dir, ["rev-parse", "HEAD"]).trim(); write(dir, "src/committed.ts", "const value: unknown = 1;\n"); git(dir, ["add", "."]); git(dir, ["commit", "--quiet", "-m", "typed"]);
    const result = run(dir, ["--base", base, "--head", "HEAD", "--baseline", baseline(dir)]);
    assert.equal(result.status, 0, result.output);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("invalid committed range fails instead of scanning an empty delta", () => {
  const dir = repository();
  try {
    const result = run(dir, ["--base", "not-a-revision", "--head", "HEAD", "--baseline", baseline(dir)]);
    assert.notEqual(result.status, 0);
    assert.match(result.output, /Unable to inspect git .*diff/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("local gate includes staged and untracked source files", () => {
  const dir = repository();
  try {
    write(dir, "src/staged.ts", "// @ts-ignore\nconst staged = 1;\n"); git(dir, ["add", "src/staged.ts"]); write(dir, "src/untracked.ts", "const untracked: any = 1;\n"); write(dir, "output/generated.ts", "const ignored: any = 1;\n");
    const result = run(dir, ["--baseline", baseline(dir)]);
    assert.equal(result.status, 1); assert.match(result.output, /suppression/); assert.match(result.output, /explicit any/); assert.doesNotMatch(result.output, /output\/generated\.ts/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("new control-plane routes in app.ts are rejected", () => {
  const dir = repository();
  try {
    write(dir, "services/control-plane/src/app.ts", 'app.get("/api/new", handler);\n');
    const result = run(dir, ["--baseline", baseline(dir)]);
    assert.equal(result.status, 1); assert.match(result.output, /new HTTP routes must be registered/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const scope of ["local", "staged", "range"]) {
  for (const change of ["move", "different", "duplicate"]) {
    test(`${scope} route gate permits moves but rejects net additions: ${change}`, () => {
      const dir = repository();
      try {
        const file = "services/control-plane/src/app.ts";
        const route = 'app.get("/api/existing", handler);\n';
        const unchanged = Array.from({ length: 12 }, (_, index) => `const item${index} = ${index};\n`).join("");
        write(dir, file, route + unchanged);
        git(dir, ["add", file]); git(dir, ["commit", "--quiet", "-m", "existing route"]);
        const base = git(dir, ["rev-parse", "HEAD"]).trim();
        write(dir, file, unchanged + (change === "different" ? 'app.get("/api/new", handler);\n' : route.repeat(change === "duplicate" ? 2 : 1)));
        let args = [];
        if (scope !== "local") git(dir, ["add", file]);
        if (scope === "staged") args = ["--staged"];
        if (scope === "range") {
          git(dir, ["commit", "--quiet", "-m", "move or add routes"]);
          args = ["--base", base, "--head", "HEAD"];
        }
        const diff = git(dir, ["diff", "--unified=0", ...(scope === "range" ? [base, "HEAD"] : scope === "staged" ? ["--cached"] : []), "--", file]);
        assert.ok(diff.includes(`-${route.trim()}`), "fixture must remove the old occurrence");
        const result = run(dir, [...args, "--baseline", baseline(dir, { [file]: { bytes: 10000 } })]);
        assert.equal(result.status, change === "move" ? 0 : 1, result.output);
        if (change !== "move") assert.match(result.output, /new HTTP routes must be registered/);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  }
}

test("moved routes retain TypeScript checks and moved suppressions remain forbidden", () => {
  const dir = repository();
  try {
    const file = "services/control-plane/src/app.ts";
    const route = 'app.get("/api/existing", handler as any);\n';
    const suppression = "// @ts-ignore\n";
    const unchanged = Array.from({ length: 12 }, (_, index) => `const item${index} = ${index};\n`).join("");
    write(dir, file, suppression + route + unchanged);
    git(dir, ["add", file]); git(dir, ["commit", "--quiet", "-m", "existing violations"]);
    write(dir, file, unchanged + suppression + route);
    const result = run(dir, ["--baseline", baseline(dir, { [file]: { bytes: 10000 } })]);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /explicit any/);
    assert.match(result.output, /suppression/);
    assert.doesNotMatch(result.output, /new HTTP routes must be registered/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("committed CSS growth is constrained even though CSS is not scanned for TypeScript rules", () => {
  const dir = repository();
  try {
    write(dir, "apps/studio/src/styles.css", "body{}"); git(dir, ["add", "."]); git(dir, ["commit", "--quiet", "-m", "css baseline"]);
    const base = git(dir, ["rev-parse", "HEAD"]).trim(); write(dir, "apps/studio/src/styles.css", "body{color:red}"); git(dir, ["add", "."]); git(dir, ["commit", "--quiet", "-m", "css growth"]);
    const result = run(dir, ["--base", base, "--head", "HEAD", "--baseline", baseline(dir, { "apps/studio/src/styles.css": { bytes: 6, allowedGrowthBytes: 0 } })]);
    assert.equal(result.status, 1); assert.match(result.output, /exceeds migration budget/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("local monolith shrink is checked against the working tree when the index is unchanged", () => {
  const dir = repository();
  try {
    write(dir, "apps/studio/src/app.js", "old oversized source"); git(dir, ["add", "."]); git(dir, ["commit", "--quiet", "-m", "existing monolith"]);
    write(dir, "apps/studio/src/app.js", "old");
    const result = run(dir, ["--baseline", baseline(dir, { "apps/studio/src/app.js": { bytes: 3, allowedGrowthBytes: 0 } })]);
    assert.equal(result.status, 0, result.output);
    write(dir, "apps/studio/src/app.js", "staged growth"); git(dir, ["add", "apps/studio/src/app.js"]); write(dir, "apps/studio/src/app.js", "old");
    assert.equal(run(dir, ["--baseline", baseline(dir, { "apps/studio/src/app.js": { bytes: 3, allowedGrowthBytes: 0 } })]).status, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("the extracted provider facade cannot grow past its new budget", () => {
  const dir = repository();
  try {
    const file = "services/control-plane/src/conversation-provider.ts";
    write(dir, file, "export {};\n");
    const limit = baseline(dir, { [file]: { bytes: 11, allowedGrowthBytes: 0 } });
    assert.equal(run(dir, ["--baseline", limit]).status, 0);
    write(dir, file, "export {};\n// move new behavior to a focused module\n");
    const result = run(dir, ["--baseline", limit]);
    assert.equal(result.status, 1);
    assert.match(result.output, /conversation-provider\.ts.*exceeds migration budget/u);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("staged monolith budget reads the index rather than the working tree", () => {
  const dir = repository();
  try {
    write(dir, "apps/studio/src/app.js", "old"); git(dir, ["add", "."]); git(dir, ["commit", "--quiet", "-m", "app baseline"]);
    write(dir, "apps/studio/src/app.js", "staged growth"); git(dir, ["add", "apps/studio/src/app.js"]); write(dir, "apps/studio/src/app.js", "old");
    const result = run(dir, ["--staged", "--baseline", baseline(dir, { "apps/studio/src/app.js": { bytes: 3, allowedGrowthBytes: 0 } })]);
    assert.equal(result.status, 1); assert.match(result.output, /exceeds migration budget/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("non-ASCII maintained source paths are inspected while research snapshots are ignored", () => {
  const dir = repository();
  try {
    write(dir, "src/中文.ts", "const value: any = 1;\n"); write(dir, "research/snapshot.ts", "const ignored: any = 1;\n");
    const result = run(dir, ["--baseline", baseline(dir)]);
    assert.equal(result.status, 1); assert.match(result.output, /src\/中文\.ts/); assert.doesNotMatch(result.output, /research\/snapshot\.ts/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("TypeScript syntax is checked without treating JavaScript and fixture strings as code", () => {
  const dir = repository();
  try {
    write(dir, "scripts/fixture.js", 'const example = "const value: any = 1;";\n');
    write(dir, "src/fixture.ts", 'const example = "const value: any = 1;";\n');
    write(dir, "services/control-plane/dist-route-rework/generated.ts", "const ignored: any = 1;\n");
    const result = run(dir, ["--baseline", baseline(dir)]);
    assert.equal(result.status, 0, result.output);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a regex non-capturing any group is not a TypeScript any annotation", () => {
  const dir = repository();
  try {
    write(dir, "src/regex.ts", 'const pattern = /(?:any\\s+)?command/u;\n');
    assert.equal(run(dir, ["--baseline", baseline(dir)]).status, 0);
    write(dir, "src/regex.ts", 'const pattern = /(?:any\\s+)?command/u;\nconst unsafe: any = 1;\n');
    assert.equal(run(dir, ["--baseline", baseline(dir)]).status, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a public import uses the portable frozen route inventory without weakening later checks", () => {
  const dir = repository();
  try {
    const file = "services/control-plane/src/app.ts";
    const route = 'app.get("/api/existing", handler);\n';
    write(dir, file, route);
    git(dir, ["add", file]); git(dir, ["commit", "--quiet", "-m", "import"]);
    const baselinePath = baseline(dir, { [file]: { bytes: 10000 } });
    const config = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
    config.migrationExemptions.controlPlaneAppRouteRevision = "unavailable-private-development-revision";
    config.migrationExemptions.controlPlaneAppRouteSnapshot = [route.trim()];
    fs.writeFileSync(baselinePath, JSON.stringify(config));
    const emptyTree = git(dir, ["hash-object", "-t", "tree", "--stdin"]).trim();
    const scopes = [["--all"], [file], ["--base", emptyTree, "--head", "HEAD"]];
    for (const args of scopes) {
      const result = run(dir, [...args, "--baseline", baselinePath]);
      assert.equal(result.status, 0, result.output);
    }
    for (const added of [route, 'app.post("/api/new", handler);\n', "const unsafe: any = 1;\n"]) {
      write(dir, file, route + added);
      git(dir, ["add", file]); git(dir, ["commit", "--quiet", "-m", "violation"]);
      for (const args of [...scopes, ["--base", "HEAD^", "--head", "HEAD"]]) {
        const result = run(dir, [...args, "--baseline", baselinePath]);
        assert.equal(result.status, 1, result.output);
        assert.match(result.output, added.includes("unsafe") ? /explicit any/u : /new HTTP routes/u);
      }
      git(dir, ["reset", "--hard", "HEAD^"]);
    }
  } finally {
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const scope of ["all", "file"]) {
test(`${scope} route checks permit a pinned migration but reject new and duplicate routes`, () => {
  const dir = repository();
  try {
    const file = "services/control-plane/src/app.ts";
    const route = 'app.get("/api/existing", handler);\n';
    write(dir, file, route);
    git(dir, ["add", file]); git(dir, ["commit", "--quiet", "-m", "migration"]);
    const revision = git(dir, ["rev-parse", "HEAD"]).trim();
    const baselinePath = baseline(dir, { [file]: { bytes: 10000 }, "apps/studio/src/app.js": { bytes: 10000 }, "apps/studio/src/styles.css": { bytes: 10000 } });
    const config = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
    config.migrationExemptions.controlPlaneAppRouteRevision = revision;
    fs.writeFileSync(baselinePath, JSON.stringify(config));
    const args = scope === "all" ? ["--all"] : [file];
    const initial = run(dir, [...args, "--baseline", baselinePath]);
    assert.equal(initial.status, 0, initial.output);
    for (const added of [route, 'app.post("/api/new", handler);\n']) {
      write(dir, file, route + added);
      const result = run(dir, [...args, "--baseline", baselinePath]);
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, /new HTTP routes must be registered/);
    }
    write(dir, file, route + 'const unsafe: any = 1;\n');
    assert.match(run(dir, [...args, "--baseline", baselinePath]).output, /explicit any/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
}
