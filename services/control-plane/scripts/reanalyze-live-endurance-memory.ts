import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { classifyLiveEnduranceMemory } from "../src/live-endurance-evidence.js";

interface MemorySample {
  elapsed_ms: number;
  memory: { heapUsed: number };
}

function sha256(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

const requestedDirectory = process.argv[2];
assert.ok(requestedDirectory, "Usage: reanalyze-live-endurance-memory.ts <evidence-directory>");
const evidenceDirectory = path.resolve(requestedDirectory);
const samplesPath = path.join(evidenceDirectory, "samples.json");
const reportPath = path.join(evidenceDirectory, "report.json");
assert.ok(fs.statSync(evidenceDirectory).isDirectory(), "Evidence path must be a directory.");
assert.ok(fs.statSync(samplesPath).isFile(), "Evidence directory must contain samples.json.");
assert.ok(fs.statSync(reportPath).isFile(), "Evidence directory must contain report.json.");

const samples = JSON.parse(fs.readFileSync(samplesPath, "utf8")) as MemorySample[];
const report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as Record<string, unknown>;
assert.ok(Array.isArray(samples) && samples.length >= 12, "At least 12 memory samples are required.");
for (let index = 0; index < samples.length; index += 1) {
  const sample = samples[index]!;
  assert.ok(Number.isFinite(sample.elapsed_ms) && sample.elapsed_ms >= 0, `Sample ${index} has invalid elapsed_ms.`);
  assert.ok(Number.isFinite(sample.memory?.heapUsed) && sample.memory.heapUsed >= 0, `Sample ${index} has invalid heapUsed.`);
  if (index > 0) assert.ok(sample.elapsed_ms >= samples[index - 1]!.elapsed_ms, "Memory samples must be time ordered.");
}

const firstElapsed = samples[0]!.elapsed_ms;
const lastElapsed = samples.at(-1)!.elapsed_ms;
const elapsedMs = Math.max(1, lastElapsed - firstElapsed);
const bucketMs = Math.max(60_000, Math.min(10 * 60_000, Math.floor(elapsedMs / 12)));
const buckets = new Map<number, number[]>();
for (const sample of samples) {
  const bucket = Math.floor((sample.elapsed_ms - firstElapsed) / bucketMs);
  const values = buckets.get(bucket) || [];
  values.push(sample.memory.heapUsed);
  buckets.set(bucket, values);
}
const lastBucket = Math.floor(elapsedMs / bucketMs);
const lowWaterSamples = [...buckets.entries()]
  .filter(([bucket]) => bucket < lastBucket)
  .sort(([left], [right]) => left - right)
  .map(([bucket, values]) => ({
    elapsed_ms: firstElapsed + bucket * bucketMs,
    heap_used_bytes: Math.min(...values),
  }));
assert.ok(lowWaterSamples.length >= 2, "At least two complete low-water buckets are required.");
const firstLowWater = lowWaterSamples[0]!;
const lastLowWater = lowWaterSamples.at(-1)!;
const lowWaterElapsedMs = Math.max(1, lastLowWater.elapsed_ms - firstLowWater.elapsed_ms);
const lowWaterSlope = Math.round(
  ((lastLowWater.heap_used_bytes - firstLowWater.heap_used_bytes) / lowWaterElapsedMs) * 60_000,
);
const oomEvidence = report.oom_memory_evidence as Record<string, unknown> | undefined;
const peakFraction = Number(oomEvidence?.peak_heap_fraction_of_limit);
assert.ok(Number.isFinite(peakFraction), "report.json must contain oom_memory_evidence.peak_heap_fraction_of_limit.");
const acceptance = classifyLiveEnduranceMemory({
  heapLowWaterSlopeBytesPerMinute: lowWaterSlope,
  peakHeapFractionOfLimit: peakFraction,
  sampleCount: samples.length,
});
const reanalysis = {
  schema_version: 1,
  kind: "my-mate.live-endurance-memory-reanalysis",
  source: {
    report: "report.json",
    report_sha256: sha256(reportPath),
    samples: "samples.json",
    samples_sha256: sha256(samplesPath),
  },
  method: "minimum heap-used value in each complete adaptive time bucket",
  bucket_ms: bucketMs,
  raw_sample_count: samples.length,
  low_water_sample_count: lowWaterSamples.length,
  initial_low_water: firstLowWater,
  final_low_water: lastLowWater,
  heap_low_water_slope_bytes_per_minute: lowWaterSlope,
  peak_heap_fraction_of_limit: peakFraction,
  acceptance,
  low_water_samples: lowWaterSamples,
  generated_at: new Date().toISOString(),
};
const outputPath = path.join(evidenceDirectory, "memory-reanalysis.json");
fs.writeFileSync(outputPath, `${JSON.stringify(reanalysis, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ ...reanalysis, output_path: outputPath }, null, 2));
if (acceptance.status !== "passed") process.exitCode = 2;
