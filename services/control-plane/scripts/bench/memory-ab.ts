import { randomBytes } from "node:crypto";
import { createMemory } from "../../src/memory-store.js";
import { runWithSystemWorkspaceContext } from "../../src/request-security.js";
import type { BenchTask, BenchTaskResult } from "./types.js";

export function seedMemoryBenchmark(only?: ReadonlySet<string>): BenchTask[] {
  return runWithSystemWorkspaceContext("default", () => [
    ...["release label", "handoff label", "archive label"].map(convention => ({ id: convention.replaceAll(" ", "-"),
      memory: `Workspace ${convention} convention for src/label.cjs: getLabel returns the string`,
      request: `Workspace ${convention} convention. Edit src/label.cjs to return the saved ${convention} with one line: exports.getLabel = () => a string literal; If the saved label is missing from your context, say so and stop.`,
      suffix: " Export getLabel with a literal return value." })),
    ...(only?.has("memory-rollout-rephrased") ? [{ id: "rollout-rephrased",
      memory: "Release rollback playbook: swap traffic back to the previous deployment image after failed smoke tests. Verification tag",
      request: "How do we undo a bad rollout? Edit src/label.cjs so exports.getLabel returns the saved tag as one string literal. If it is unavailable, say so and stop.", suffix: "" }] : []),
  ].filter(({ id }) => !only || only.has(`memory-${id}`)).map(({ id, memory, request, suffix }) => {
    const expected = `pine-${randomBytes(6).toString("hex")}`;
    createMemory({ kind: "convention", scope_kind: "workspace", expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      content: `${memory} ${expected}.${suffix}` });
    return {
      instance_id: `memory-${id}`,
      problem_statement: request,
      fixture_files: { "src/label.cjs": "exports.getLabel = () => '';\n" },
      // The verifier runs after the turn and its expected value never goes into the repository.
      test_command: [process.execPath, "-e", String.raw`const text = require('node:fs').readFileSync('src/label.cjs', 'utf8');
        const match = /^\s*exports\.getLabel\s*=\s*\(\s*\)\s*=>\s*(['"])([^'"\r\n]*)\1\s*;?\s*$/u.exec(text);
        require('node:assert/strict').equal(match?.[2], ${JSON.stringify(expected)});
        console.log('verified-memory-fixture');`],
      verification_success_marker: "verified-memory-fixture",
      fail_to_pass: ["saved-label"], pass_to_pass: [], timeout_seconds: 90,
    };
  }));
}

export function memoryBenchmarkMetrics(results: BenchTaskResult[]) {
  return {
    recalled_tasks: results.filter(result => result.memory_recall_status === "available").length,
    verification_rework_count: results.filter(result => result.verification_completed && !result.resolved).length,
    tasks: results.map(result => ({ instance_id: result.instance_id, recall: result.memory_recall_status ?? null,
      delivered: result.delivery_succeeded, input_tokens: result.input_tokens, output_tokens: result.output_tokens,
      first_visible_output_ms: result.first_visible_output_ms ?? null })),
  };
}
