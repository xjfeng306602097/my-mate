import fs from "node:fs";
import path from "node:path";

const roots = ["packages", "services", "apps"];
const requiredReadmeHeading = /(?:^|\n)#{1,3}\s+Known Limitations and Deferred Work\s*(?:\n|$)/u;
const graphPath = path.resolve("docs/architecture/module-dependency-graph.json");

function moduleRecords() {
  const records = [];
  for (const root of roots) {
    const rootPath = path.resolve(root);
    if (!fs.existsSync(rootPath)) continue;
    for (const entry of fs.readdirSync(rootPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const relativePath = `${root}/${entry.name}`;
      const directory = path.join(rootPath, entry.name);
      const packagePath = path.join(directory, "package.json");
      if (!fs.existsSync(packagePath)) continue;
      const manifest = JSON.parse(fs.readFileSync(packagePath, "utf8"));
      records.push({
        path: relativePath,
        name: typeof manifest.name === "string" ? manifest.name : null,
        manifest,
        readmePath: path.join(directory, "README.md"),
      });
    }
  }
  return records.sort((left, right) => left.path.localeCompare(right.path));
}

const records = moduleRecords();
const byName = new Map(records.filter((record) => record.name).map((record) => [record.name, record]));
const problems = [];
const graph = records.map((record) => {
  const dependencies = {
    ...(record.manifest.dependencies || {}),
    ...(record.manifest.devDependencies || {}),
    ...(record.manifest.optionalDependencies || {}),
    ...(record.manifest.peerDependencies || {}),
  };
  const internal = Object.keys(dependencies).filter((name) => name.startsWith("@my-mate/"));
  for (const dependency of internal) {
    if (!byName.has(dependency)) problems.push(`${record.path}: internal dependency ${dependency} is not a discovered module`);
  }
  if (!fs.existsSync(record.readmePath)) {
    problems.push(`${record.path}: README.md is required for module documentation`);
  } else if (!requiredReadmeHeading.test(fs.readFileSync(record.readmePath, "utf8"))) {
    problems.push(`${record.path}: README.md must contain "Known Limitations and Deferred Work"`);
  }
  return { path: record.path, name: record.name, internal_dependencies: internal.sort() };
});

const report = { schema_version: 1, roots, modules: graph, problems };
const expectedGraph = { schema_version: 1, roots, modules: graph };
if (fs.existsSync(graphPath)) {
  try {
    const committedGraph = JSON.parse(fs.readFileSync(graphPath, "utf8"));
    if (JSON.stringify(committedGraph) !== JSON.stringify(expectedGraph)) {
      problems.push("docs/architecture/module-dependency-graph.json is stale; regenerate it with node scripts/check-module-freshness.mjs --write");
    }
  } catch (error) {
    problems.push(`docs/architecture/module-dependency-graph.json is invalid: ${error.message}`);
  }
} else {
  problems.push("docs/architecture/module-dependency-graph.json is missing; generate it with node scripts/check-module-freshness.mjs --write");
}
if (process.argv.includes("--write")) {
  fs.mkdirSync(path.dirname(graphPath), { recursive: true });
  fs.writeFileSync(graphPath, `${JSON.stringify(expectedGraph, null, 2)}\n`, "utf8");
  report.problems = problems.filter((problem) => !problem.startsWith("docs/architecture/module-dependency-graph.json"));
}
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (report.problems.length) {
  console.error(`Module freshness check failed with ${report.problems.length} issue(s):`);
  for (const problem of report.problems) console.error(`- ${problem}`);
  process.exitCode = 1;
}
