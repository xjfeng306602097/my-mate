import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const studioRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Provider Connection test renders compact per-stage timings", async () => {
  const source = await readFile(path.join(studioRoot, "src", "app.js"), "utf8");
  const styles = await readFile(path.join(studioRoot, "src", "styles.css"), "utf8");
  const timingStart = source.indexOf("function renderProviderProbeTimings(");
  const timingRenderer = source.slice(timingStart, source.indexOf("\nfunction ", timingStart + 1));
  const modalStart = source.indexOf("function renderProviderConnectionModal(");
  const modalRenderer = source.slice(modalStart, source.indexOf("\nfunction ", modalStart + 1));

  assert.ok(timingStart >= 0);
  assert.match(timingRenderer, /model_catalog_ms/u);
  assert.match(timingRenderer, /tool_call_ms/u);
  assert.match(timingRenderer, /tool_continuation_ms/u);
  assert.match(timingRenderer, /formatDashboardDuration/u);
  assert.match(modalRenderer, /renderProviderProbeTimings\(verification\)/u);
  assert.match(modalRenderer, /optimized two-stage Provider probe/u);
  assert.match(styles, /\.provider-test-timings\s*\{/u);
  assert.match(styles, /min-height:\s*22px/u);
});
