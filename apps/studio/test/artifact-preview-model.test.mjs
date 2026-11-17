import assert from "node:assert/strict";
import test from "node:test";
import { artifactPreviewLanguage, compactArtifactDiffLines, emptyArtifactPreview, renderArtifactText, renderArtifactTable } from "../src/artifact-preview-model.js";

test("workbook preview shows separate named worksheets and bounds large row rendering", () => {
  const html = renderArtifactTable({ sheets: [
    { sheetName: "Summary", columns: ["Metric"], rows: [["Revenue"]] },
    { sheetName: "Fees", columns: ["ID"], rows: Array.from({ length: 201 }, (_, index) => [`F${index}`]) },
  ] }, value => String(value).replaceAll("<", "&lt;"));
  assert.match(html, /<summary>Summary/);
  assert.match(html, /<summary>Fees/);
  assert.match(html, /F199/); assert.doesNotMatch(html, /F200/);
  assert.match(html, /Showing 200 of 201/); assert.doesNotMatch(html, /iframe/);
});

test("artifact diff preserves changes and bounded context without mutating the source", () => {
  const lines = Array.from({ length: 20 }, (_, index) => ({ type: index === 10 ? "added" : "context", text: String(index) }));
  const snapshot = JSON.stringify(lines);
  const compacted = compactArtifactDiffLines(lines, 1);
  assert.deepEqual(compacted.map((line) => line.text), ["Unchanged lines", "9", "10", "11", "Unchanged lines"]);
  assert.equal(JSON.stringify(lines), snapshot);
  assert.deepEqual(compactArtifactDiffLines(null), []);
});

test("artifact text highlighting keeps an escaped fallback and the original language aliases", () => {
  const escapeHtml = (value) => String(value).replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const highlighter = { getLanguage: () => true, highlight: () => { throw new Error("invalid grammar"); } };
  assert.equal(artifactPreviewLanguage({ name: "report.MD" }), "markdown");
  assert.equal(artifactPreviewLanguage({ name: "tool.ps1" }), "powershell");
  const html = renderArtifactText("<script>unsafe</script>", { name: "report.md" }, { escapeHtml, highlighter });
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.equal(emptyArtifactPreview().open, false);
  assert.notEqual(emptyArtifactPreview(), emptyArtifactPreview());
});
