import { applyHistoricalDagRepairBatch, scanHistoricalDagRepairBatch } from "../src/historical-dag-repair-batch.js";
import fs from "node:fs";
const args = process.argv.slice(2);
const flags = new Set(["--limit", "--workspace", "--dag", "--plan"]);
const seen = new Set<string>();
for (let index = 0; index < args.length; index += 1) {
  const flag = args[index]!;
  if (seen.has(flag) || (flag !== "--apply" && !flags.has(flag))) throw new Error(`Unknown or repeated option: ${flag}`);
  seen.add(flag);
  if (flag !== "--apply" && (!args[++index] || args[index]!.startsWith("--"))) throw new Error(`Missing value for ${flag}`);
}
const value = (flag: string) => { const index = args.indexOf(flag); return index < 0 ? null : args[index + 1] || null; };
const limit = Number(value("--limit") || "100");
if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("--limit must be an integer from 1 to 500.");
const input = { workspaceId: value("--workspace") || undefined, dagId: value("--dag") || undefined, limit };
const planPath = value("--plan");
if (args.includes("--apply") && !planPath) throw new Error("--apply requires a dry-run --plan JSON file.");
const plan = planPath ? JSON.parse(fs.readFileSync(planPath, "utf8")) : undefined;
const output = args.includes("--apply") ? { mode: "apply", items: applyHistoricalDagRepairBatch({ ...input, plan, actor: "cli:repair-historical-dag-batch" }) } : { mode: "dry-run", ...scanHistoricalDagRepairBatch(input) };
process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
if (args.includes("--apply") && output.items.some((item) => item.outcome === "failed")) process.exitCode = 1;
