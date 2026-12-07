import assert from "node:assert/strict";
import { test } from "node:test";
import { renderResearchCoverage } from "../src/research-evidence-view.js";

const escapeHtml = value => String(value).replace(/</g, "&lt;");

test("plan and output coverage distinguish required values from optional gaps", () => {
  const base = { id: "cedar", scope: "Package <Cedar>", metric: "Median response time", required: true, period: "2025" };
  const open = { ...base, id: "latest", period: "latest", required: false };
  const nodes = [{ output_contract: { research_requirements: [base, open] }, metadata: { research_findings: [
    { ...base, status: "verified", value: "80", unit: "ms", observed_at: "2025", source_url: "https://publisher.example/report" },
    { ...open, status: "source_unavailable", reason: "Archive timed out.", source_url: "javascript:alert(1)" },
  ] } }];
  const plan = renderResearchCoverage(nodes, escapeHtml, true);
  assert.match(plan, /2 evidence items · 1 required/);
  assert.match(plan, /If available/);
  assert.doesNotMatch(plan, /Archive timed out/);
  const output = renderResearchCoverage(nodes, escapeHtml);
  assert.match(output, /1\/1 required source matches · 1 open/);
  assert.match(output, /Archive timed out/);
  assert.match(output, /Package &lt;Cedar>/);
  assert.match(output, /https:\/\/publisher\.example\/report/);
  assert.doesNotMatch(output, /javascript:/);
  assert.equal(renderResearchCoverage([{}], escapeHtml), "");
});
