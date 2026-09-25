import fs from "node:fs";
import path from "node:path";

const specPath = path.resolve("openapi/control-plane.openapi.yaml");
const lines = fs.readFileSync(specPath, "utf8").split(/\r?\n/u);
const methodPattern = /^    (get|post|put|patch|delete|options|head|trace):\s*$/u;
const pathPattern = /^  (\/[^:]+):\s*$/u;
const operationIdPattern = /^      operationId:\s*(\S+)\s*$/u;

const operations = [];
let currentPath = null;
let currentMethod = null;
let currentOperationIds = [];

function flush() {
  if (!currentPath || !currentMethod) return;
  operations.push({
    path: currentPath,
    method: currentMethod,
    operationIds: currentOperationIds,
  });
  currentMethod = null;
  currentOperationIds = [];
}

for (const [index, line] of lines.entries()) {
  const pathMatch = line.match(pathPattern);
  if (pathMatch) {
    flush();
    currentPath = pathMatch[1];
    continue;
  }

  const methodMatch = line.match(methodPattern);
  if (methodMatch) {
    flush();
    currentMethod = methodMatch[1];
    continue;
  }

  if (currentMethod) {
    const operationIdMatch = line.match(operationIdPattern);
    if (operationIdMatch) {
      currentOperationIds.push({ value: operationIdMatch[1], line: index + 1 });
    }
  }
}
flush();

const problems = [];
const seen = new Map();
for (const operation of operations) {
  const key = `${operation.method.toUpperCase()} ${operation.path}`;
  if (operation.operationIds.length !== 1) {
    problems.push(`${key} must declare exactly one operationId (found ${operation.operationIds.length})`);
    continue;
  }
  const operationId = operation.operationIds[0];
  const previous = seen.get(operationId.value);
  if (previous) {
    problems.push(`duplicate operationId ${operationId.value} at ${previous} and ${key}`);
  } else {
    seen.set(operationId.value, `${key} (line ${operationId.line})`);
  }
}

if (problems.length) {
  console.error(`OpenAPI operationId check failed for ${problems.length} issue(s):`);
  for (const problem of problems) console.error(`- ${problem}`);
  process.exitCode = 1;
} else {
  console.log(`OpenAPI operationId check passed: ${operations.length} operations, ${seen.size} unique ids.`);
}
