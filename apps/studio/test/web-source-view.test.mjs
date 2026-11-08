import assert from "node:assert/strict";
import test from "node:test";
import { renderWebCitationPanel } from "../src/web-source-view.js";
import { createAppRenderHarness } from "./helpers/app-render-harness.mjs";

const { fns: { escapeHtml } } = createAppRenderHarness({ functions: ["escapeHtml"] });

test("Sources stays hidden for messages without citations or warnings", () => {
  for (const message of [undefined, {}, { content: { text: "Done." } }]) {
    assert.equal(renderWebCitationPanel(message, escapeHtml), "");
  }
});

test("Sources stays hidden for empty citation checks even when the session has sources", () => {
  for (const availableSources of [0, 8]) {
    assert.equal(renderWebCitationPanel({ content: {
      citations: [],
      citation_check: {
        cited: 0,
        unknown_labels: [],
        unregistered_urls: [],
        usable_sources_available: availableSources,
      },
    } }, escapeHtml), "");
  }
  assert.equal(renderWebCitationPanel({ content: { citation_check: {} } }, escapeHtml), "");
});

test("Sources renders actual citation links without requiring a citation check", () => {
  const html = renderWebCitationPanel({ content: { citations: [{
    label: "S1",
    title: "Research & <report>",
    url: "https://source.example/report?first=1&second=2",
  }] } }, escapeHtml);
  assert.match(html, /<summary>Sources · 1<\/summary>/u);
  assert.match(html, /href="https:\/\/source\.example\/report\?first=1&amp;second=2"/u);
  assert.match(html, /<b>S1<\/b>/u);
  assert.match(html, /Research &amp; &lt;report&gt;/u);
});

test("Sources preserves unknown citation warnings without any citation links", () => {
  const html = renderWebCitationPanel({ content: {
    citations: [],
    citation_check: { unknown_labels: ["S3"], unregistered_urls: [] },
  } }, escapeHtml);
  assert.match(html, /<summary>Sources · Unknown S3<\/summary>/u);
  assert.match(html, /class="conversation-web-citation-warning">Unknown S3<\/span>/u);
});

test("Sources preserves unregistered URL warnings without any citation links", () => {
  for (const count of [1, 2]) {
    const html = renderWebCitationPanel({ content: {
      citations: [],
      citation_check: { unknown_labels: [], unregistered_urls: Array(count).fill("https://source.example/report") },
    } }, escapeHtml);
    assert.ok(html.includes(`${count} unregistered URL${count === 1 ? "" : "s"}</span>`));
  }
});
