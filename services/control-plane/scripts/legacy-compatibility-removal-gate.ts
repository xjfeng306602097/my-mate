import fs from "node:fs";
import process from "node:process";
import { evaluateLegacyCompatibilityRemovalGate, type LegacyCompatibilityGateEvidence } from "../src/legacy-compatibility-removal-gate.js";

function argumentValue(name: string): string | null {
  const prefix = `--${name}=`;
  const argument = process.argv.find((value) => value.startsWith(prefix));
  return argument ? argument.slice(prefix.length) : null;
}

const workspaceId = argumentValue("workspace") || "default";
const evidencePath = argumentValue("evidence");
let evidence: LegacyCompatibilityGateEvidence = {};
if (evidencePath) {
  const parsed: unknown = JSON.parse(fs.readFileSync(evidencePath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--evidence must contain a JSON object");
  }
  evidence = parsed as LegacyCompatibilityGateEvidence;
}

const gate = evaluateLegacyCompatibilityRemovalGate(workspaceId, new Date(), evidence);
const result = {
  schema_version: 1,
  kind: "my-mate.legacy-compatibility-removal-gate",
  generated_at: new Date().toISOString(),
  workspace_id: workspaceId,
  gate,
  production_observation_required: true,
  production_observation_complete: gate.production_observation.complete,
};
console.log(JSON.stringify(result, null, 2));
process.exitCode = gate.ready ? 0 : 2;
