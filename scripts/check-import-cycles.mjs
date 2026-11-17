#!/usr/bin/env node
// Ratchet: fails on NEW runtime import cycles in services/control-plane/src.
// Type-only imports/exports are ignored. Known cycles live in a baseline file.
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(root, "services", "control-plane", "src");
const baselinePath = path.join(root, "scripts", "import-cycles-baseline.json");

function listTs(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listTs(p));
    else if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const SPEC = /\b(import|export)\s+(type\s+)?([^;'"]*?)\sfrom\s*["'](\.[^"']+)["']|\bimport\s*["'](\.[^"']+)["']/g;

export function runtimeEdges(file, source) {
  const edges = new Set();
  for (const m of stripComments(source).matchAll(SPEC)) {
    if (m[2]) continue;
    const clause = m[3];
    if (clause && /^\{[^}]*\}$/.test(clause.trim())) {
      const names = clause.trim().slice(1, -1).split(",").map((n) => n.trim()).filter(Boolean);
      if (names.length && names.every((n) => n.startsWith("type "))) continue;
    }
    edges.add(path.resolve(path.dirname(file), (m[4] || m[5]).replace(/\.js$/, ".ts")));
  }
  return edges;
}

export function findCycles(graph) {
  // Tarjan SCC; every SCC with >1 node (or a self loop) is a cycle group.
  let index = 0;
  const idx = new Map(), low = new Map(), stack = [], on = new Set(), sccs = [];
  function visit(v) {
    idx.set(v, index); low.set(v, index); index++;
    stack.push(v); on.add(v);
    for (const w of graph.get(v) || []) {
      if (!graph.has(w)) continue;
      if (!idx.has(w)) { visit(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (on.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)));
    }
    if (low.get(v) === idx.get(v)) {
      const comp = [];
      let w;
      do { w = stack.pop(); on.delete(w); comp.push(w); } while (w !== v);
      if (comp.length > 1 || graph.get(v).has(v)) sccs.push(comp);
    }
  }
  for (const v of graph.keys()) if (!idx.has(v)) visit(v);
  return sccs;
}

function main() {
  const files = listTs(srcDir);
  const graph = new Map(files.map((f) => [f, runtimeEdges(f, readFileSync(f, "utf8"))]));
  const rel = (f) => path.relative(srcDir, f).split(path.sep).join("/");
  const groups = findCycles(graph).map((c) => c.map(rel).sort());
  const keys = groups.map((g) => g.join(" | ")).sort();
  if (process.argv.includes("--update-baseline")) {
    writeFileSync(baselinePath, `${JSON.stringify({ cycles: keys }, null, 2)}\n`);
    console.log(`Wrote ${keys.length} cycle group(s) to baseline.`);
    return;
  }
  const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")).cycles : [];
  // A group is known when its members are a subset of one baseline group.
  const known = baseline.map((k) => new Set(k.split(" | ")));
  const fresh = groups.filter((g) => !known.some((k) => g.every((f) => k.has(f))));
  if (fresh.length) {
    console.error("New runtime import cycles (type-only imports do not count):");
    for (const g of fresh) console.error(`  - ${g.join("\n    ")}`);
    process.exit(1);
  }
  console.log(`Import cycle check passed (${keys.length} baselined group(s), 0 new).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
