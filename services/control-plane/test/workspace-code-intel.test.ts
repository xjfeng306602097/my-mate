import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTypeScriptLoaderForTests } from "../src/workspace-code-files.js";
import { runCodeIntel } from "../src/workspace-code-intel.js";
import { buildRepoMap } from "../src/workspace-repo-map.js";
import { normalizeWorkspacePathScope } from "../src/workspace-scope-policy.js";
import { callTool, fixture, FIXTURE_FILES } from "./workspace-code-fixture.js";

function payload(outcome: Awaited<ReturnType<typeof callTool>>): Record<string, unknown> {
  return outcome.content as Record<string, unknown>;
}

test("code intel diagnostics reports structured type errors", async () => {
  const { session, cleanup } = fixture();
  try {
    const result = payload(await callTool(session, "workspace_code_intel", { operation: "diagnostics", path: "src/main.ts" }));
    const list = result.diagnostics as Array<Record<string, unknown>>;
    assert.equal(list.length, 1, JSON.stringify(result));
    assert.deepEqual({ file: list[0].file, line: list[0].line, code: list[0].code, severity: list[0].severity }, { file: "src/main.ts", line: 2, code: "TS2322", severity: "error" });
    assert.match(String(list[0].message), /not assignable/u);
    const clean = payload(await callTool(session, "workspace_code_intel", { operation: "diagnostics", paths: ["src/util.ts", "src/other.ts"] }));
    assert.equal(clean.error_count, 0);
  } finally { cleanup(); }
});

test("code intel definition, references and hover cross files", async () => {
  const { session, cleanup } = fixture();
  try {
    const def = payload(await callTool(session, "workspace_code_intel", { operation: "definition", path: "src/main.ts", line: 3, symbol: "greet" }));
    const locations = def.locations as Array<Record<string, unknown>>;
    assert.equal(locations[0].file, "src/util.ts");
    assert.equal(locations[0].line, 1);
    const refs = payload(await callTool(session, "workspace_code_intel", { operation: "references", path: "src/util.ts", symbol: "greet" }));
    const files = new Set((refs.references as Array<{ file: string }>).map((r) => r.file));
    assert.deepEqual([...files].sort(), ["src/main.ts", "src/other.ts", "src/util.ts"]);
    const hover = payload(await callTool(session, "workspace_code_intel", { operation: "hover", path: "src/util.ts", line: 1, symbol: "greet" }));
    assert.match(String(hover.signature), /function greet\(name: string\): string/u);
  } finally { cleanup(); }
});

test("a package root limits reference indexing without reusing the broader project cache", async () => {
  const { session, cleanup } = fixture({ ...FIXTURE_FILES, "another/consumer.ts": "import { greet } from '../src/util';\ngreet('outside package');\n" });
  try {
    const args = { operation: "references", path: "src/util.ts", symbol: "greet" };
    const list = async (project_root?: string) => {
      const result = payload(await callTool(session, "workspace_code_intel", { ...args, ...(project_root ? { project_root } : {}) }));
      return (result.references as Array<{ file: string }>).map(reference => reference.file);
    };
    assert.ok((await list()).includes("another/consumer.ts"));
    const scoped = await list("src");
    assert.ok(scoped.includes("src/main.ts"));
    assert.ok(!scoped.includes("another/consumer.ts"));
    assert.ok((await list()).includes("another/consumer.ts"));
  } finally { cleanup(); }
});

test("code intel picks up edits through the mtime cache", async () => {
  const { root, session, cleanup } = fixture();
  try {
    await callTool(session, "workspace_code_intel", { operation: "diagnostics", path: "src/main.ts" });
    fs.writeFileSync(path.join(root, "src/main.ts"), "export const ok: number = 1;\n");
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(root, "src/main.ts"), later, later);
    const result = payload(await callTool(session, "workspace_code_intel", { operation: "diagnostics", path: "src/main.ts" }));
    assert.equal(result.error_count, 0);
  } finally { cleanup(); }
});

test("code intel reports unsupported languages", async () => {
  const { session, cleanup } = fixture();
  try {
    const result = payload(await callTool(session, "workspace_code_intel", { operation: "diagnostics", path: "tools/helper.py" }));
    assert.equal(result.code, "unsupported_language");
    assert.match(String(result.message), /workspace_run_command/u);
  } finally { cleanup(); }
});

test("code intel and repo map enforce Workspace path scope", async () => {
  const { root, session, cleanup } = fixture({ ...FIXTURE_FILES, "secrets/key.ts": "export const k = 1;\n" });
  try {
    const traversal = await callTool(session, "workspace_code_intel", { operation: "diagnostics", path: "../outside.ts" });
    assert.equal(payload(traversal).code, "workspace_path_invalid");
    const sensitive = await callTool(session, "workspace_code_intel", { operation: "diagnostics", path: "secrets/key.ts" });
    assert.equal(payload(sensitive).code, "workspace_path_sensitive");
    const scopes = [normalizeWorkspacePathScope({ deny_globs: ["secret/**"] }, { read: true, write: false })];
    const normalizePath = (value: unknown) => String(value);
    assert.throws(() => runCodeIntel({ root, scopes, args: { operation: "diagnostics", path: "secret/private.ts" }, normalizePath }), { code: "workspace_file_not_found" });
    const map = buildRepoMap({ root, scopes, args: {}, normalizePath });
    assert.doesNotMatch(String(map.map), /private\.ts|hidden|secrets/u);
    assert.match(String(map.map), /src\/util\.ts/u);
  } finally { cleanup(); }
});

test("typescript unavailable: code intel reports a structured error and repo map falls back to regex", async () => {
  const { root, session, cleanup } = fixture();
  setTypeScriptLoaderForTests(() => null);
  try {
    const result = payload(await callTool(session, "workspace_code_intel", { operation: "diagnostics", path: "src/main.ts" }));
    assert.equal(result.code, "workspace_code_intel_unavailable", JSON.stringify(result));
    assert.match(String(result.message ?? result.error), /workspace_run_command/u);
    const map = buildRepoMap({ root, scopes: [normalizeWorkspacePathScope({}, { read: true, write: false })], args: {}, normalizePath: (v) => String(v) });
    assert.match(String(map.map), /src\/util\.ts/u);
    assert.match(String(map.map), /function greet/u);
    assert.match(String(map.map), /interface Config/u);
  } finally { setTypeScriptLoaderForTests(null); cleanup(); }
});

test("no value import of typescript is evaluated at load time", () => {
  const dir = path.join(import.meta.dirname, "..", "src");
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
    const text = fs.readFileSync(path.join(dir, name), "utf8");
    assert.doesNotMatch(text, /^import\s+(?!type\b)[^;]*from\s+["']typescript["']/mu, name);
  }
});

test("type-resolution reads under node_modules honor deny globs and realpath containment", async () => {
  const files = {
    ...FIXTURE_FILES,
    "src/main.ts": "import { dep } from \"deppkg\";\nexport const v: number = dep;\n",
    "node_modules/deppkg/package.json": JSON.stringify({ name: "deppkg", version: "1.0.0", types: "index.d.ts" }),
    "node_modules/deppkg/index.d.ts": "export declare const dep: number;\n",
  };
  const { root, cleanup } = fixture(files);
  try {
    const normalizePath = (value: unknown) => String(value);
    const read: string[] = [];
    const original = fs.readFileSync;
    (fs as { readFileSync: unknown }).readFileSync = ((p: unknown, ...rest: unknown[]) => {
      if (String(p).includes("deppkg")) read.push(String(p));
      return (original as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readFileSync;
    try {
      const denied = [normalizeWorkspacePathScope({ deny_globs: ["node_modules/deppkg/**"] }, { read: true, write: false })];
      const result = runCodeIntel({ root, scopes: denied, args: { operation: "diagnostics", path: "src/main.ts" }, normalizePath });
      assert.equal(result.ok, true);
      assert.deepEqual(read, [], "denied package must not be read");
    } finally { (fs as { readFileSync: unknown }).readFileSync = original; }
  } finally { cleanup(); }
});
