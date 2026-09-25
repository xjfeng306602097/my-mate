import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const repoRoot = path.resolve(".");
const appPath = path.join(repoRoot, "services/control-plane/src/app.ts");
const routesDir = path.join(repoRoot, "services/control-plane/src/routes");
const specPath = path.join(repoRoot, "openapi/control-plane.openapi.yaml");
function sourceFiles() {
  return [appPath, ...fs.readdirSync(routesDir)
    .filter((file) => file.endsWith(".ts"))
    .map((file) => path.join(routesDir, file))];
}

function normalizePath(value) {
  return value
    .replace(/:[A-Za-z][A-Za-z0-9_]*(?:\([^)]*\))?/gu, ":param")
    .replace(/\([^)]*\)/gu, ":param")
    .replace(/\{[^}]+\}/gu, ":param")
    .replace(/\$\{[^}]+\}/gu, ":param");
}

function parseExpressRoutes() {
  const routePattern = /app\.(get|post|put|patch|delete|options|head|trace)\(\s*(["'`])([^"'`]+)\2/gu;
  const routes = [];
  for (const file of sourceFiles()) {
    const source = fs.readFileSync(file, "utf8");
    for (const match of source.matchAll(routePattern)) {
      routes.push({
        method: match[1].toUpperCase(),
        path: match[3],
        file: path.relative(repoRoot, file),
      });
    }
    // A small number of legacy handlers register a pair of routes through a
    // template expression (for example `${enabled ? "enable" : "disable"}`).
    // Expand those literals so the inventory remains bidirectional.
    const skillHostToggle = /app\.post\(`(\/api\/skill-host\/packages\/:skillId)\/\$\{enabled \? "enable" : "disable"\}`/u.exec(source);
    if (skillHostToggle) {
      for (const action of ["enable", "disable"]) {
        routes.push({ method: "POST", path: `${skillHostToggle[1]}/${action}`, file: path.relative(repoRoot, file) });
      }
    }
    // Expand governance decision handlers registered through a template
    // expression (`${decision}`) so the inventory sees the concrete routes
    // represented by the OpenAPI contract.
    const governanceDecision = /app\.post\(`(\/api\/governance\/changes\/:changeId)\/\$\{decision\}`/u.exec(source);
    if (governanceDecision) {
      // The generic literal parser captures the prefix ending in `/$` before
      // the interpolation. Remove that placeholder once concrete decisions
      // have been expanded below.
      for (let index = routes.length - 1; index >= 0; index -= 1) {
        if (routes[index].path.startsWith(`${governanceDecision[1]}/$`)) routes.splice(index, 1);
      }
      for (const decision of ["approve", "reject"]) {
        routes.push({ method: "POST", path: `${governanceDecision[1]}/${decision}`, file: path.relative(repoRoot, file) });
      }
    }
  }
  return routes;
}

function parseOpenApiRoutes() {
  const lines = fs.readFileSync(specPath, "utf8").split(/\r?\n/u);
  const pathPattern = /^  (\/[^:]+):\s*$/u;
  const methodPattern = /^    (get|post|put|patch|delete|options|head|trace):\s*$/u;
  const operations = [];
  let currentPath = null;
  for (const line of lines) {
    const pathMatch = line.match(pathPattern);
    if (pathMatch) {
      currentPath = pathMatch[1];
      continue;
    }
    const methodMatch = line.match(methodPattern);
    if (methodMatch && currentPath) operations.push({ method: methodMatch[1].toUpperCase(), path: currentPath });
  }
  return operations;
}

const expressRoutes = parseExpressRoutes();
const openApiRoutes = parseOpenApiRoutes();
const expressKeys = new Set(expressRoutes.map((route) => `${route.method} ${normalizePath(route.path)}`));
const openApiKeys = new Set(openApiRoutes.map((route) => `${route.method} ${normalizePath(route.path)}`));
const expressOnly = [...expressKeys].filter((key) => !openApiKeys.has(key)).sort();
const openApiOnly = [...openApiKeys].filter((key) => !expressKeys.has(key)).sort();
const digest = (values) => crypto.createHash("sha256").update(values.join("\n")).digest("hex");

const report = {
  express_route_count: expressRoutes.length,
  express_route_unique_count: expressKeys.size,
  openapi_operation_count: openApiRoutes.length,
  openapi_operation_unique_count: openApiKeys.size,
  express_only: expressOnly,
  openapi_only: openApiOnly,
  express_only_sha256: digest(expressOnly),
  openapi_only_sha256: digest(openApiOnly),
};

const baselineArgIndex = process.argv.indexOf("--baseline");
const hasBaseline = baselineArgIndex >= 0;
if (baselineArgIndex >= 0) {
  const baselinePath = path.resolve(process.argv[baselineArgIndex + 1] || "");
  const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  const mismatches = [
    "express_route_unique_count",
    "openapi_operation_unique_count",
    "express_only_sha256",
    "openapi_only_sha256",
  ].filter((key) => report[key] !== baseline[key]);
  if (mismatches.length) {
    console.error(`OpenAPI route inventory baseline drifted (${mismatches.join(", ")}).`);
    console.error(`Update ${path.relative(repoRoot, baselinePath)} only after reviewing the route diff.`);
    process.exitCode = 1;
  }
}

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`OpenAPI route inventory: ${expressKeys.size} Express routes, ${openApiKeys.size} OpenAPI operations.`);
  if (expressOnly.length) {
    console.error(`Express routes missing from OpenAPI (${expressOnly.length}):`);
    for (const key of expressOnly) console.error(`- ${key}`);
  }
  if (openApiOnly.length) {
    console.error(`OpenAPI operations missing from Express inventory (${openApiOnly.length}):`);
    for (const key of openApiOnly) console.error(`- ${key}`);
  }
}

if (!hasBaseline && (expressOnly.length || openApiOnly.length)) process.exitCode = 1;
