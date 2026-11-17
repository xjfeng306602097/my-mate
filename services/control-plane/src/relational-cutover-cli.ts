import path from "node:path";
import { DATA_DIR } from "./config.js";
import { getRelationalCutoverStatus, rollbackRelationalCutoverToJson, runRelationalCutover, type RelationalCutoverDomain } from "./relational-cutover.js";
import { getDefaultRelationalRuntimeCapabilities } from "./relational-runtime-capabilities.js";

const domains = new Set<RelationalCutoverDomain>(["conversation", "workflow-runtime", "registry", "memory", "artifact-governance"]);
const args = process.argv.slice(2);
const command = args[0] || "status";
const option = (name: string): string | null => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] || null : null; };
const selected = (option("--domains") || "").split(",").filter(Boolean) as RelationalCutoverDomain[];
if (selected.some((domain) => !domains.has(domain))) throw new Error(`Unknown --domains value; expected: ${[...domains].join(", ")}`);
const databasePath = path.resolve(option("--database") || process.env.MY_MATE_SQLITE_PATH || path.join(DATA_DIR, "_storage", "control-plane.sqlite3"));
const dataDir = option("--data-dir") || DATA_DIR;

if (command === "status") {
  console.log(JSON.stringify(getRelationalCutoverStatus(databasePath), null, 2));
} else if (command === "shadow" || command === "dry-run" || command === "primary") {
  console.log(JSON.stringify(runRelationalCutover({ databasePath, dataDir, domains: selected.length ? selected : undefined, dryRun: command === "dry-run", targetPhase: command === "primary" ? "relational_primary" : "shadow", updatedBy: option("--updated-by") || "relational-cutover-cli", runtimeCapabilities: command === "primary" ? getDefaultRelationalRuntimeCapabilities() : undefined }), null, 2));
} else if (command === "relational-only") {
  if (selected.length !== 1 || selected[0] !== "conversation") throw new Error("relational-only requires exactly --domains conversation.");
  console.log(JSON.stringify(runRelationalCutover({ databasePath, dataDir, domains: selected, targetPhase: "relational_only", updatedBy: option("--updated-by") || "relational-cutover-cli", runtimeCapabilities: getDefaultRelationalRuntimeCapabilities() }), null, 2));
} else if (command === "rollback-to-json") {
  if (!selected.length) throw new Error("rollback-to-json requires --domains.");
  rollbackRelationalCutoverToJson({ databasePath, domains: selected, updatedBy: option("--updated-by") || "relational-cutover-cli" });
  console.log(JSON.stringify(getRelationalCutoverStatus(databasePath), null, 2));
} else {
  throw new Error("Usage: relational-cutover-cli <status|dry-run|shadow|primary|relational-only|rollback-to-json> [--domains conversation,memory] [--database path] [--data-dir path]");
}
