import path from "node:path";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../../src/provider-connection-store.js";
import { createFixtureFetch, FIXTURE_CONNECTION_ID, FIXTURE_MODEL, type FixtureAgent } from "./fixture-provider.js";
import { summarize, writeRunOutput } from "./report.js";
import { runTask, type RunContext } from "./runner.js";
import type { BenchSummary, BenchTask, BenchTaskResult } from "./types.js";
import { loadPricingCatalog, type PricingCatalog } from "../../src/evaluation/pricing/catalog.js";

export interface SuiteOptions {
  runId: string;
  outputRoot: string;
  /** Fixture mode: scripted provider. Omit for live mode (connectionId required). */
  fixtureAgent?: FixtureAgent;
  connectionId?: string;
  model?: string;
  maxToolRounds?: number;
  scenario?: string | null;
  log?: (line: string) => void;
  pricingCatalog?: PricingCatalog;
  memoryRecall?: boolean;
  streamOutput?: boolean;
  modelRoutingPolicy?: RunContext["modelRoutingPolicy"];
  fetchImpl?: typeof fetch;
}

export function ensureFixtureConnection(): void {
  process.env.MY_MATE_PROVIDER_SECRET_KEY ||= "bench-fixture-secret-key-with-at-least-32-characters";
  const connection = upsertProviderConnection({
    connection_id: FIXTURE_CONNECTION_ID, name: "Bench fixture", agent_runtime: "codex", provider: "openai-compatible",
    protocol: "openai-compatible", base_url: "https://bench-fixture.invalid", models: [FIXTURE_MODEL], default_model: FIXTURE_MODEL,
    credential_source: "managed", credential_env: "OPENAI_API_KEY", api_key: "bench-fixture-secret", status: "active", metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "bench fixture", duration_ms: 1, model: FIXTURE_MODEL,
  });
}

export async function runSuite(tasks: BenchTask[], options: SuiteOptions): Promise<{ results: BenchTaskResult[]; summary: BenchSummary; outputDir: string }> {
  const fixture = options.fixtureAgent !== undefined;
  if (fixture) ensureFixtureConnection();
  const connectionId = fixture ? FIXTURE_CONNECTION_ID : options.connectionId;
  if (!connectionId) throw new Error("live mode requires a provider connection id");
  const model = fixture ? FIXTURE_MODEL : options.model || "";
  const startedAt = new Date().toISOString();
  const results: BenchTaskResult[] = [];
  const pricingCatalog = structuredClone(options.pricingCatalog ?? loadPricingCatalog());
  for (const task of tasks) {
    const ctx: RunContext = {
      mode: fixture ? "fixture" : "live", connectionId, model, maxToolRounds: options.maxToolRounds, pricingCatalog, memoryRecall: options.memoryRecall,
      modelRoutingPolicy: options.modelRoutingPolicy,
      fetchImpl: fixture ? createFixtureFetch(task, options.fixtureAgent!) : options.fetchImpl,
      streamOutput: options.streamOutput,
    };
    const result = await runTask(task, ctx);
    results.push(result);
    const err = result.error_class !== "none" ? ` [${result.error_class}]` : "";
    options.log?.(`${result.delivery_succeeded ? "DELIVERED" : result.resolved ? "PATCH_ONLY" : "FAILED"} ${task.instance_id} rounds=${result.tool_rounds} tokens=${result.input_tokens ?? "unknown"}/${result.output_tokens ?? "unknown"} usage=${result.usage_status} ${result.wall_time_ms}ms${err}`);
  }
  const summary = summarize({ runId: options.runId, mode: fixture ? "fixture" : "live", scenario: options.scenario, results, startedAt });
  const outputDir = path.join(options.outputRoot, options.runId);
  writeRunOutput(outputDir, results, summary);
  return { results, summary, outputDir };
}
