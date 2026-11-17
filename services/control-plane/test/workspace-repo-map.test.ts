import assert from "node:assert/strict";
import test from "node:test";
import { extractSymbols } from "../src/workspace-repo-symbols.js";
import { callTool, fixture, FIXTURE_FILES } from "./workspace-code-fixture.js";

function payload(outcome: Awaited<ReturnType<typeof callTool>>): Record<string, unknown> {
  return outcome.content as Record<string, unknown>;
}

test("repo map ranks referenced files first and skips node_modules", async () => {
  const { session, cleanup } = fixture();
  try {
    const result = payload(await callTool(session, "workspace_repo_map", {}));
    const map = String(result.map);
    assert.ok(map.indexOf("src/util.ts:") >= 0 && map.indexOf("src/util.ts:") < map.indexOf("src/other.ts:"), map);
    assert.match(map, /function greet\(1\)/u);
    assert.match(map, /interface Config\(4\)/u);
    assert.match(map, /tools\/helper\.py:\n  class Helper\(1\)\n  function compute_total\(5\)/u);
    assert.doesNotMatch(map, /node_modules/u);
    assert.equal(result.truncated, false);
  } finally { cleanup(); }
});

test("repo map honors focus, subtree path and token budget", async () => {
  const files: Record<string, string> = { ...FIXTURE_FILES };
  for (let i = 0; i < 60; i += 1) files[`pkg/mod${i}.ts`] = `export function handler${i}() {}\nexport const value${i} = ${i};\n`;
  const { session, cleanup } = fixture(files);
  try {
    const focused = payload(await callTool(session, "workspace_repo_map", { focus: ["helper.py"], max_tokens: 200 }));
    assert.ok(String(focused.map).startsWith("tools/helper.py:"), String(focused.map));
    assert.equal(focused.truncated, true);
    assert.ok(Number(focused.estimated_tokens) <= 200);
    const termFocused = payload(await callTool(session, "workspace_repo_map", { focus: ["handler42"], max_tokens: 200 }));
    assert.ok(String(termFocused.map).startsWith("pkg/mod42.ts:"), JSON.stringify(termFocused));
    const subtree = payload(await callTool(session, "workspace_repo_map", { path: "tools" }));
    assert.doesNotMatch(String(subtree.map), /src\/|pkg\//u);
    const capped = payload(await callTool(session, "workspace_repo_map", { max_tokens: 8000 }));
    assert.ok(Number(capped.estimated_tokens) <= 8000);
  } finally { cleanup(); }
});

test("symbol extraction covers the supported languages conservatively", () => {
  const names = (file: string, text: string) => extractSymbols(file, text).map((s) => `${s.kind}:${s.name}`);
  assert.deepEqual(names("a.go", "type Server struct{}\nfunc (s *Server) Start() {}\nfunc helper() {}\n"), ["type:Server", "function:Start", "function:helper"]);
  assert.deepEqual(names("a.rs", "pub struct A;\nimpl A {\n    pub fn run(&self) {}\n}\nfn private() {}\n"), ["struct:A", "function:run", "function:private"]);
  assert.deepEqual(names("A.java", "public class A {\n    public static void main(String[] args) {\n    }\n}\n"), ["class:A", "method:main"]);
  assert.deepEqual(names("A.cs", "public class A {\n    public async Task Run() {\n    }\n}\n"), ["class:A", "method:Run"]);
  assert.deepEqual(names("a.kt", "data class P(val x: Int)\nsuspend fun load() {}\n"), ["class:P", "function:load"]);
  assert.deepEqual(names("a.ts", "export const f = () => 1;\nclass K { m() {} }\n").sort(), ["class:K", "function:f", "method:K.m"]);
});
