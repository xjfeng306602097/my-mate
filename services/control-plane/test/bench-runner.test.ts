import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadLocalSuite } from "../scripts/bench/local-suite.js";
import { percentile, summarize } from "../scripts/bench/report.js";
import { runSuite } from "../scripts/bench/suite.js";
import { importSweBenchLite, loadTasksFile, validateTask } from "../scripts/bench/tasks.js";
import { expandTestCommand } from "../scripts/bench/prepare.js";
import { runTask } from "../scripts/bench/runner.js";
import { ensureFixtureConnection } from "../scripts/bench/suite.js";
import { createFixtureFetch, FIXTURE_CONNECTION_ID, FIXTURE_MODEL } from "../scripts/bench/fixture-provider.js";
import { resetTestRoot } from "./helpers.js";
import type { PricingCatalog } from "../src/evaluation/pricing/catalog.js";
import type { BenchTaskResult } from "../scripts/bench/types.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";

const SWE_SAMPLE = [
  JSON.stringify({ instance_id: "astropy__astropy-12907", repo: "astropy/astropy", base_commit: "d16bfe05a744909de4b27f5875fe0d4ed41ce607",
    problem_statement: "Modeling's `separability_matrix` does not compute separability correctly for nested CompoundModels",
    FAIL_TO_PASS: "[\"astropy/modeling/tests/test_separable.py::test_separable[compound_model6-result6]\"]",
    PASS_TO_PASS: "[\"astropy/modeling/tests/test_separable.py::test_coord_matrix\"]" }),
  JSON.stringify({ instance_id: "django__django-11099", repo: "django/django", base_commit: "d26b2424437dabeeca94d7900b37d2df4410da0c",
    problem_statement: "UsernameValidator allows trailing newline in usernames",
    FAIL_TO_PASS: ["test_ascii_validator (auth_tests.test_validators.UsernameValidatorsTests)"], PASS_TO_PASS: "[]" }),
].join("\n");

test("SWE-bench Lite importer decodes JSON-encoded fields and maps test commands", () => {
  const tasks = importSweBenchLite(SWE_SAMPLE, {
    "astropy/astropy": ["python", "-m", "pytest", "{tests}"],
    "django/django": ["python", "tests/runtests.py", "{tests}"],
  });
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0]!.instance_id, "astropy__astropy-12907");
  assert.equal(tasks[0]!.repo, "https://github.com/astropy/astropy.git");
  assert.equal(tasks[0]!.base_commit, "d16bfe05a744909de4b27f5875fe0d4ed41ce607");
  assert.deepEqual(tasks[0]!.fail_to_pass, ["astropy/modeling/tests/test_separable.py::test_separable[compound_model6-result6]"]);
  assert.deepEqual(tasks[0]!.pass_to_pass, ["astropy/modeling/tests/test_separable.py::test_coord_matrix"]);
  assert.deepEqual(tasks[1]!.fail_to_pass, ["test_ascii_validator (auth_tests.test_validators.UsernameValidatorsTests)"]);
  assert.deepEqual(tasks[1]!.pass_to_pass, []);
  assert.deepEqual(tasks[1]!.test_command, ["python", "tests/runtests.py", "{tests}"]);
  assert.throws(() => importSweBenchLite(SWE_SAMPLE, {}), /no test_command mapping/u);
  assert.deepEqual(importSweBenchLite(SWE_SAMPLE, { "*": ["pytest"] }).map(task => task.test_command), [["pytest"], ["pytest"]]);
});

test("task validation, JSONL loading and command expansion", () => {
  assert.throws(() => validateTask({ instance_id: "x", problem_statement: "p", repo: "u", test_command: ["t"], fail_to_pass: ["a"] }), /base_commit/u);
  assert.throws(() => validateTask({ instance_id: "x", problem_statement: "p", repo_path: ".", test_command: ["t"], fail_to_pass: [] }), /fail_to_pass/u);
  assert.deepEqual(expandTestCommand(["node", "--test", "{tests}"], ["a", "b"]), ["node", "--test", "a", "b"]);
  assert.deepEqual(expandTestCommand(["pytest", "-q"], ["a"]), ["pytest", "-q", "a"]);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bench-tasks-")), "t.jsonl");
  const task = { instance_id: "t1", repo_path: ".", problem_statement: "p", test_command: ["t"], fail_to_pass: ["a"] };
  fs.writeFileSync(file, `${JSON.stringify(task)}\n${JSON.stringify({ ...task, instance_id: "t2" })}\n`);
  assert.deepEqual(loadTasksFile(file).map(t => t.instance_id), ["t1", "t2"]);
});

test("summary computes resolve rate, cache ratio and percentiles", () => {
  assert.equal(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 0.9), 90);
  const base = { instance_id: "a", resolved: true, fail_to_pass_passed: true, pass_to_pass_passed: true, tool_rounds: 2, tool_calls_by_name: {},
    execution_completed: true, completion_status: "satisfied" as const, delivery_succeeded: true, usage_status: "reported" as const, usage_rounds: 2, trace_id: null, session_id: null,
    input_tokens: 100, output_tokens: 10, cache_read_tokens: 50, wall_time_ms: 1000, agent_time_ms: 900, changed_files: [],
    error_class: "none" as const, error_message: null, provider_connection_id: "c", model: "m", mode: "fixture" as const, started_at: "" };
  const summary = summarize({ runId: "r", mode: "fixture", startedAt: "s", results: [base, { ...base, resolved: false, error_class: "test_failed", wall_time_ms: 3000, cache_read_tokens: 0 }] });
  assert.equal(summary.resolve_rate, 0.5);
  assert.equal(summary.cache_hit_ratio, 0.25);
  assert.equal(summary.wall_time_ms_p90, 3000);
  assert.deepEqual(summary.error_classes, { test_failed: 1 });
  assert.throws(() => summarize({ runId: "mixed", mode: "fixture", startedAt: "", results: [base, { ...base, model: "another-model" }] }), /same Provider and model/);
});

test("observed cost and tokens include failed attempts, currencies remain separate, and missing costs stay unknown", () => {
  const catalog: PricingCatalog = { catalog_id: "test", catalog_version: "v1", entries: [] };
  const base = { instance_id: "a", resolved: true, fail_to_pass_passed: true, pass_to_pass_passed: true,
    tool_rounds: 1, tool_calls_by_name: {}, execution_completed: true, completion_status: "satisfied" as const,
    delivery_succeeded: true, usage_status: "reported" as const, usage_rounds: 1, trace_id: null, session_id: null,
    input_tokens: 100, output_tokens: 10, cache_read_tokens: 0, wall_time_ms: 1, agent_time_ms: 1, changed_files: [],
    error_class: "none" as const, error_message: null, provider_connection_id: "c", model: "m", mode: "fixture" as const, started_at: "" };
  const cost = (currency: string, amount: string) => ({ source: "estimated" as const, status: "complete" as const, catalog,
    rounds: [{ provider: "p", connection_id: "c", model: "m", estimated_cost: { currency, amount_decimal: amount, catalog_id: "test", catalog_version: "v1" } }] });
  const summarizeResults = (results: BenchTaskResult[]) => summarize({ runId: "cost", mode: "fixture", startedAt: "", results });
  const delivered = { ...base, cost: cost("USD", "0.1") };
  const failed = { ...base, delivery_succeeded: false, input_tokens: 300, cost: cost("USD", "0.2") };
  const foreign = { ...base, delivery_succeeded: false, cost: cost("CNY", "2") };
  const result = summarizeResults([delivered, failed, foreign]);
  assert.equal(result.mean_input_tokens_per_delivery, 100);
  assert.equal(result.observed_input_tokens_per_verified_delivery, 500);
  assert.deepEqual(result.observed_total_costs_by_currency, [{ currency: "CNY", amount_decimal: "2" }, { currency: "USD", amount_decimal: "0.3" }]);
  assert.deepEqual(result.observed_cost_per_verified_delivery_by_currency, result.observed_total_costs_by_currency);
  assert.equal(result.cost_completeness, "complete");
  assert.equal(result.cost_complete_tasks, 3);
  const partial = summarizeResults([delivered, { ...base, input_tokens: null, output_tokens: null, usage_status: "unavailable" }]);
  assert.equal(partial.cost_completeness, "partial");
  assert.equal(partial.cost_unavailable_tasks, 1);
  assert.equal(summarizeResults([{ ...failed, delivery_succeeded: false }]).observed_cost_per_verified_delivery_by_currency, null);
  assert.equal(summarizeResults([base]).observed_total_costs_by_currency, null);
  const thirds = summarizeResults([delivered, { ...base, cost: cost("USD", "0") }, { ...base, cost: cost("USD", "0") }]);
  assert.deepEqual(thirds.observed_cost_per_verified_delivery_by_currency, [{ currency: "USD", amount_decimal: "0.033333333333" }]);
});

test("suite freezes prices and records estimated cost for actual completed model rounds", async () => {
  resetTestRoot();
  const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bench-pricing-"));
  const catalog: PricingCatalog = { catalog_id: "bench-test", catalog_version: "v1", entries: [{
    provider: "openai-compatible", model: FIXTURE_MODEL, currency: "USD", input_per_million_tokens: "1", output_per_million_tokens: "2",
  }] };
  try {
    const suite = await runSuite(loadLocalSuite().slice(0, 2), { runId: "prices", outputRoot, fixtureAgent: "reference", pricingCatalog: catalog,
      log: () => { catalog.entries[0]!.input_per_million_tokens = "999"; } });
    for (const result of suite.results) {
      assert.equal(result.cost?.status, "complete");
      assert.equal(result.input_tokens, 2400, "OpenAI input already includes cache reads");
      assert.equal(result.cost?.catalog.entries[0]?.input_per_million_tokens, "1");
      assert.deepEqual(result.cost?.rounds.map(round => round.estimated_cost?.amount_decimal), ["0.00128", "0.00128"]);
      assert.ok(result.cost?.rounds.every(round => round.provider === "openai-compatible" && round.connection_id === FIXTURE_CONNECTION_ID && round.model === FIXTURE_MODEL));
    }
    const task = loadLocalSuite()[0]!;
    const missingCache = await runTask(task, { mode: "fixture", connectionId: FIXTURE_CONNECTION_ID, model: FIXTURE_MODEL,
      fetchImpl: createFixtureFetch(task, "reference"), pricingCatalog: { ...catalog, entries: [{ ...catalog.entries[0]!, cache_write_per_million_tokens: "1" }] } });
    assert.equal(missingCache.cost?.status, "unavailable", "cache-write pricing requires reported cache-write usage");
    assert.ok(missingCache.cost?.rounds.every(round => round.estimated_cost === null));
  } finally { fs.rmSync(outputRoot, { recursive: true, force: true }); }
});

test("Anthropic benchmark usage includes cache input once and preserves unknown totals", async () => {
  const task = loadLocalSuite()[0]!;
  const model = "bench-anthropic-model";
  for (const example of [
    { usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 200 }, input: 2400, amount: "0.00052", ratio: 0.75 },
    { usage: { input_tokens: 1000, cache_read_input_tokens: 100, cache_creation_input_tokens: 50 }, input: 2300, amount: "0.0011525", ratio: 0.087 },
    { usage: { input_tokens: 100 }, input: null, amount: null, ratio: null },
    { usage: { input_tokens: 100, cache_read_input_tokens: 100 }, input: null, amount: null, ratio: null },
  ]) {
    resetTestRoot();
    const connection = upsertProviderConnection({
      connection_id: "bench-anthropic", name: "Bench Anthropic", agent_runtime: "glm", provider: "anthropic-compatible",
      protocol: "anthropic-messages", base_url: "https://bench-anthropic.invalid", models: [model], default_model: model,
      credential_source: "managed", api_key: "bench-anthropic-secret", status: "active", metadata: {},
    });
    recordProviderConnectionVerification(connection.connection_id, {
      status: "verified", tested_at: new Date().toISOString(), detail: "bench fixture", duration_ms: 1, model,
    });
    let calls = 0;
    const result = await runTask(task, {
      mode: "fixture", connectionId: connection.connection_id, model,
      pricingCatalog: { catalog_id: "anthropic-test", catalog_version: "v1", entries: [{
        provider: connection.provider, model, currency: "USD", input_per_million_tokens: "1", output_per_million_tokens: "2",
        cache_read_per_million_tokens: "0.1", cache_write_per_million_tokens: "1.25",
      }] },
      fetchImpl: async () => {
        const apply = calls++ === 0;
        return Response.json({ model, stop_reason: apply ? "tool_use" : "end_turn", usage: { ...example.usage, output_tokens: 40 },
          content: apply ? [{ type: "tool_use", id: "anthropic-apply", name: "workspace_apply_operations",
            input: { idempotency_key: `bench-${task.instance_id}`, operations: task.reference_operations } }]
            : [{ type: "text", text: "Applied the fix." }],
        });
      },
    });
    assert.equal(result.delivery_succeeded, true, result.error_message || result.error_class);
    assert.equal(calls, 2);
    assert.equal(result.input_tokens, example.input);
    assert.equal(result.output_tokens, 80);
    assert.equal(result.usage_status, example.input === null ? "partial" : "reported");
    assert.equal(result.cost?.status, example.amount === null ? "unavailable" : "complete");
    assert.deepEqual(result.cost?.rounds.map(round => round.estimated_cost?.amount_decimal ?? null), [example.amount, example.amount]);
    assert.equal(summarize({ runId: "anthropic", mode: "fixture", startedAt: "", results: [result] }).cache_hit_ratio, example.ratio);
  }
});

test("fallback benchmark prices each actual model and keeps failed requests unmetered", async () => {
  resetTestRoot();
  const task = loadLocalSuite()[0]!;
  for (const [id, model] of [["bench-primary", "price-primary"], ["bench-secondary", "price-secondary"]]) {
    const connection = upsertProviderConnection({ connection_id: id!, name: id!, agent_runtime: "codex",
      provider: "openai-compatible", protocol: "openai-compatible", base_url: "https://bench-fallback.invalid",
      models: [model!], default_model: model!, credential_source: "managed", api_key: "bench-test-secret",
      status: "active", metadata: {} });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(),
      detail: "bench fixture", duration_ms: 1, model: model! });
  }
  const fixture = createFixtureFetch(task, "reference");
  const requested: string[] = [];
  const result = await runTask(task, {
    mode: "fixture", connectionId: "bench-primary", model: "price-primary",
    modelRoutingPolicy: { routing_mode: "preferred", routing_preference: "balanced",
      fallback_models: ["price-secondary"], allow_model_escalation: true },
    pricingCatalog: { catalog_id: "fallback-test", catalog_version: "v1", entries: [
      { provider: "openai-compatible", model: "price-primary", currency: "USD", input_per_million_tokens: "1", output_per_million_tokens: "2" },
      { provider: "openai-compatible", model: "price-secondary", currency: "USD", input_per_million_tokens: "10", output_per_million_tokens: "20" },
    ] },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ role: string }> };
      requested.push(body.model);
      if (body.model === "price-primary") {
        return new Response("overloaded", { status: 503 });
      }
      const response = await fixture(url, init);
      const value = await response.json() as Record<string, unknown>;
      return Response.json({ ...value, model: body.model });
    },
  });
  assert.equal(result.delivery_succeeded, true, result.error_message || result.error_class);
  assert.ok(requested.includes("price-primary") && requested.includes("price-secondary"));
  assert.deepEqual(result.cost?.rounds.map(round => [round.connection_id, round.model, round.estimated_cost?.amount_decimal]),
    [["bench-secondary", "price-secondary", "0.0128"], ["bench-secondary", "price-secondary", "0.0128"]]);
  assert.equal(result.cost?.status, "partial", "the failed primary request has no reported charge");
  const summary = summarize({ runId: "fallback", mode: "fixture", startedAt: "", results: [result] });
  assert.equal(summary.cost_completeness, "partial");
  assert.deepEqual(summary.observed_cost_per_verified_delivery_by_currency, [{ currency: "USD", amount_decimal: "0.0256" }]);
});

test("local suite: reference fixes resolve every task, a no-op agent resolves none", async () => {
  resetTestRoot();
  const tasks = loadLocalSuite();
  assert.equal(tasks.length, 5);
  const outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bench-out-"));
  try {
    const reference = await runSuite(tasks, { runId: "ref", outputRoot, fixtureAgent: "reference" });
    for (const result of reference.results) {
      assert.equal(result.resolved, true, `${result.instance_id}: ${result.error_class} ${result.error_message}`);
      assert.equal(result.error_class, "none");
      assert.equal(result.tool_rounds, 1);
      assert.deepEqual(result.tool_calls_by_name, { workspace_apply_operations: 1 });
      assert.ok(result.changed_files.length >= 1);
      assert.ok(result.input_tokens !== null && result.input_tokens > 0 && result.cache_read_tokens !== null && result.cache_read_tokens > 0);
      assert.equal(result.delivery_succeeded, true);
      assert.equal(result.cost?.status, "unavailable", "no configured prices must not become a zero-cost bill");
      assert.ok(result.cost?.rounds.every(round => round.estimated_cost === null));
    }
    assert.equal(reference.summary.resolve_rate, 1);
    assert.equal(reference.summary.delivery_success_rate, 1);
    assert.equal(reference.summary.false_completion_count, 0);
    assert.equal(reference.summary.timing_observed_tasks, 5);
    assert.ok(reference.results.every(result => result.lifecycle_timing!.provider_calls > 0));
    assert.ok(reference.summary.wall_time_ms_p95 >= reference.summary.wall_time_ms_p50);
    assert.ok(reference.summary.agent_time_ms_p95 >= reference.summary.agent_time_ms_p50);
    const lines = fs.readFileSync(path.join(reference.outputDir, "results.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 5);
    assert.equal(JSON.parse(fs.readFileSync(path.join(reference.outputDir, "summary.json"), "utf8")).resolved_count, 5);

    const noop = await runSuite(tasks, { runId: "noop", outputRoot, fixtureAgent: "noop" });
    for (const result of noop.results) {
      assert.equal(result.resolved, false, result.instance_id);
      assert.equal(result.fail_to_pass_passed, false);
      assert.equal(result.error_class, "no_change");
    }
    assert.equal(noop.summary.resolve_rate, 0);
    assert.equal(noop.summary.false_completion_count, 5, "a satisfied narrative must not count as a verified delivery");
    assert.equal(noop.summary.mean_input_tokens_per_delivery, null);
  } finally {
    fs.rmSync(outputRoot, { recursive: true, force: true });
  }
});

test("interrupted delivery keeps patch success separate and retains completed-round usage", async () => {
  resetTestRoot();
  ensureFixtureConnection();
  const task = loadLocalSuite()[0]!;
  const fixture = createFixtureFetch(task, "reference");
  const result = await runTask(task, { mode: "fixture", connectionId: FIXTURE_CONNECTION_ID, model: FIXTURE_MODEL,
    pricingCatalog: { catalog_id: "interrupted", catalog_version: "v1", entries: [{ provider: "openai-compatible", model: FIXTURE_MODEL,
      currency: "USD", input_per_million_tokens: "1", output_per_million_tokens: "2" }] },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.messages.some((message: { role: string }) => message.role === "tool")) throw Object.assign(new Error("Injected provider interruption after the patch"), { code: "fixture_interrupted" });
      return fixture(url, init);
    },
  });
  assert.equal(result.resolved, true);
  assert.equal(result.execution_completed, false);
  assert.equal(result.delivery_succeeded, false);
  assert.equal(result.usage_status, "partial");
  assert.equal(result.input_tokens, 1200);
  assert.equal(result.output_tokens, 40);
  assert.equal(result.usage_rounds, 1);
  assert.equal(result.error_class, "provider_error");
  assert.equal(result.cost?.status, "partial");
  assert.equal(result.cost?.rounds[0]?.estimated_cost?.amount_decimal, "0.00128");
  assert.match(result.trace_id || "", /^[a-f0-9]{32}$/);
  const summary = summarize({ runId: "interrupted", mode: "fixture", startedAt: "", results: [result] });
  assert.equal(summary.resolve_rate, 1);
  assert.equal(summary.delivery_success_rate, 0);
  assert.equal(summary.mean_input_tokens, null);
  assert.equal(summary.usage_partial_tasks, 1);
  assert.equal(summary.cache_hit_ratio, null);
  assert.equal(summary.cost_completeness, "partial");
  assert.equal(summary.observed_cost_per_verified_delivery_by_currency, null);
});

test("a failure before independent verification is unknown, not a measured false completion", async () => {
  resetTestRoot(); ensureFixtureConnection();
  const result = await runTask({ ...loadLocalSuite()[0]!, setup_command: [process.execPath, "-e", "process.exit(1)"] },
    { mode: "fixture", connectionId: FIXTURE_CONNECTION_ID, model: FIXTURE_MODEL });
  assert.equal(result.verification_completed, undefined);
  assert.equal(summarize({ runId: "setup-failed", mode: "fixture", startedAt: "", results: [result] }).false_completion_count, 0);
});
