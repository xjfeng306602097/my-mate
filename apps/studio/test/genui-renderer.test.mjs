import assert from "node:assert/strict";
import test from "node:test";

import { appendStructuredGenui, renderStructuredGenui } from "../src/genui-renderer.js";

class Element {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.attributes = {};
    this.textContent = "";
    this.className = "";
  }
  append(...items) { this.children.push(...items); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
}

const documentRef = { createElement: (tagName) => new Element(tagName) };

function walk(element) {
  return [element, ...element.children.flatMap(walk)];
}

test("renderer builds a read-only DOM tree using textContent", () => {
  const payload = {
    version: 1,
    components: [
      { type: "callout", title: "Notice", body: "<img src=x onerror=alert(1)>", tone: "warning" },
      { type: "keyvalue", items: [{ key: "Docs", value: "Read", href: "https://example.test/docs" }] },
      { type: "mermaid", code: "graph TD; A-->B" },
    ],
  };
  const result = renderStructuredGenui(payload, documentRef);
  assert.equal(result.ok, true);
  assert.equal(result.element.className, "genui-root");
  const nodes = walk(result.element);
  assert.ok(nodes.some((node) => node.textContent === "<img src=x onerror=alert(1)>"));
  assert.ok(nodes.every((node) => !("innerHTML" in node)));
  const link = nodes.find((node) => node.tagName === "a");
  assert.equal(link.href, "https://example.test/docs");
  assert.equal(link.rel, "noopener noreferrer");
});

test("renderer supports every v1 read-only component", () => {
  const result = renderStructuredGenui({
    version: 1,
    components: [
      { type: "stat", label: "Count", value: "1" },
      { type: "table", columns: ["A"], rows: [["B"]] },
      { type: "chart", kind: "bar", series: [{ name: "S", color: "teal", points: [{ label: "P", value: 2 }] }] },
      { type: "callout", body: "Message" },
      { type: "keyvalue", items: [{ key: "K", value: "V" }] },
      { type: "timeline", items: [{ title: "Step" }] },
      { type: "mermaid", code: "graph TD; A-->B" },
      { type: "diff", before: "old", after: "new" },
      { type: "code", code: "const ok = true;" },
    ],
  }, documentRef);
  assert.equal(result.ok, true);
  assert.deepEqual(result.element.children.map((node) => node.attributes["data-genui-type"]), [
    "stat", "table", "chart", "callout", "keyvalue", "timeline", "mermaid", "diff", "code",
  ]);
});

test("renderer never throws for illegal input and emits the stable fallback", () => {
  const result = renderStructuredGenui({ version: 1, components: [{ type: "button", label: "Do it" }] }, documentRef);
  assert.equal(result.ok, false);
  assert.equal(result.element.attributes["data-genui-fallback"], "true");
  assert.equal(result.element.textContent, "Structured content unavailable.");
});

test("append API gives Markdown integration one safe DOM entry point", () => {
  const container = new Element("div");
  const result = appendStructuredGenui(container, JSON.stringify({ version: 1, components: [{ type: "code", language: "js", code: "const x = 1;" }] }), documentRef);
  assert.equal(result.ok, true);
  assert.equal(container.children.length, 1);
  assert.equal(walk(container).find((node) => node.tagName === "code").textContent, "const x = 1;");
});
