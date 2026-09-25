import assert from "node:assert/strict";
import test from "node:test";

import { GENUI_LIMITS } from "../src/genui-spec.js";
import { guardGenuiSpec, isSafeGenuiLink, validateGenuiSpec } from "../src/genui-guard.js";

const valid = () => ({
  version: 1,
  components: [{ type: "stat", label: "Open", value: "12", tone: "info" }],
});

test("GenUI guard accepts the v1 read-only protocol", () => {
  const result = guardGenuiSpec(valid());
  assert.equal(result.ok, true);
  assert.equal(result.spec.components[0].type, "stat");
});

test("GenUI guard deterministically rejects HTML, handlers, action controls, and unknown fields", () => {
  for (const component of [
    { type: "html", html: "<script>alert(1)</script>" },
    { type: "stat", label: "x", value: "y", onClick: "steal()" },
    { type: "button", label: "Send", action: "delete" },
    { type: "password", label: "Secret", value: "x" },
    { type: "callout", body: "hi", style: "color:red" },
  ]) {
    const result = guardGenuiSpec({ version: 1, components: [component] });
    assert.equal(result.ok, false);
    assert.equal(result.fallbackText, "Structured content unavailable.");
  }
});

test("GenUI guard enforces bounded tables and charts", () => {
  const tooWideTable = { version: 1, components: [{ type: "table", columns: Array.from({ length: GENUI_LIMITS.maxTableColumns + 1 }, () => "x"), rows: [] }] };
  const tooManyPoints = { version: 1, components: [{ type: "chart", series: [{ name: "x", points: Array.from({ length: GENUI_LIMITS.maxChartPoints + 1 }, (_, index) => ({ label: String(index), value: index })) }] }] };
  assert.equal(validateGenuiSpec(tooWideTable).ok, false);
  assert.equal(validateGenuiSpec(tooManyPoints).ok, false);
});

test("GenUI links only allow explicit safe absolute schemes", () => {
  assert.equal(isSafeGenuiLink("https://example.test/path"), true);
  assert.equal(isSafeGenuiLink("mailto:person@example.test"), true);
  assert.equal(isSafeGenuiLink("javascript:alert(1)"), false);
  assert.equal(isSafeGenuiLink("data:text/html,boom"), false);
  assert.equal(isSafeGenuiLink("/relative"), false);
});

test("GenUI parsing and dangerous keys fail closed", () => {
  assert.equal(guardGenuiSpec("{not-json").ok, false);
  assert.equal(guardGenuiSpec({ version: 1, components: [{ type: "stat", label: "x", value: "y", constructor: "bad" }] }).ok, false);
});
