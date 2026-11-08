import assert from "node:assert/strict";
import test from "node:test";
import { artifactPreviewLanguage, compactArtifactDiffLines, emptyArtifactPreview, renderArtifactText } from "../src/artifact-preview-model.js";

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
