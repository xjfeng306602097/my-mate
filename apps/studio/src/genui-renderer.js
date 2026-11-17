import { guardGenuiSpec } from "./genui-guard.js";

function appendText(documentRef, parent, tag, value, className) {
  if (value === undefined || value === null || value === "") return null;
  const element = documentRef.createElement(tag);
  if (className) element.className = className;
  element.textContent = String(value);
  parent.append(element);
  return element;
}

function componentShell(documentRef, type, title, tone) {
  const element = documentRef.createElement("section");
  element.className = `genui genui-${type}`;
  element.setAttribute("data-genui-type", type);
  if (tone) element.setAttribute("data-tone", tone);
  appendText(documentRef, element, "h4", title, "genui-title");
  return element;
}

function renderStat(documentRef, component) {
  const element = componentShell(documentRef, "stat", component.label, component.tone || "neutral");
  appendText(documentRef, element, "output", component.value, "genui-stat-value");
  appendText(documentRef, element, "p", component.detail, "genui-detail");
  return element;
}

function renderTable(documentRef, component) {
  const element = componentShell(documentRef, "table", component.title);
  const table = documentRef.createElement("table");
  if (component.caption) appendText(documentRef, table, "caption", component.caption);
  const head = documentRef.createElement("thead");
  const headerRow = documentRef.createElement("tr");
  component.columns.forEach((column) => appendText(documentRef, headerRow, "th", column));
  head.append(headerRow);
  const body = documentRef.createElement("tbody");
  component.rows.forEach((row) => {
    const tableRow = documentRef.createElement("tr");
    row.forEach((cell) => appendText(documentRef, tableRow, "td", cell));
    body.append(tableRow);
  });
  table.append(head, body);
  element.append(table);
  return element;
}

function renderChart(documentRef, component) {
  const element = componentShell(documentRef, "chart", component.title);
  element.setAttribute("data-chart-kind", component.kind || "bar");
  const values = component.series.flatMap((series) => series.points.map((point) => Math.abs(point.value)));
  const maximum = Math.max(...values, 1);
  component.series.forEach((series) => {
    const group = documentRef.createElement("div");
    group.className = "genui-chart-series";
    group.setAttribute("data-color", series.color || "blue");
    appendText(documentRef, group, "h5", series.name);
    series.points.forEach((point) => {
      const row = documentRef.createElement("div");
      row.className = "genui-chart-point";
      appendText(documentRef, row, "span", point.label, "genui-chart-label");
      const meter = documentRef.createElement("meter");
      meter.min = 0;
      meter.max = maximum;
      meter.value = Math.abs(point.value);
      meter.setAttribute("aria-label", `${point.label}: ${point.value}`);
      row.append(meter);
      appendText(documentRef, row, "output", String(point.value), "genui-chart-value");
      group.append(row);
    });
    element.append(group);
  });
  return element;
}

function renderCallout(documentRef, component) {
  const element = componentShell(documentRef, "callout", component.title, component.tone || "info");
  appendText(documentRef, element, "p", component.body, "genui-callout-body");
  return element;
}

function renderKeyValue(documentRef, component) {
  const element = componentShell(documentRef, "keyvalue", component.title);
  const list = documentRef.createElement("dl");
  component.items.forEach((item) => {
    appendText(documentRef, list, "dt", item.key);
    const value = documentRef.createElement("dd");
    if (item.href) {
      const link = documentRef.createElement("a");
      link.href = item.href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = item.value;
      value.append(link);
    } else value.textContent = item.value;
    list.append(value);
  });
  element.append(list);
  return element;
}

function renderTimeline(documentRef, component) {
  const element = componentShell(documentRef, "timeline", component.title);
  const list = documentRef.createElement("ol");
  component.items.forEach((item) => {
    const row = documentRef.createElement("li");
    row.setAttribute("data-tone", item.tone || "neutral");
    appendText(documentRef, row, "strong", item.title);
    appendText(documentRef, row, "time", item.time);
    appendText(documentRef, row, "p", item.body);
    list.append(row);
  });
  element.append(list);
  return element;
}

function renderTextBlock(documentRef, component) {
  const element = componentShell(documentRef, component.type, component.title);
  const pre = documentRef.createElement("pre");
  const code = documentRef.createElement("code");
  if (component.language) code.setAttribute("data-language", component.language);
  code.textContent = component.type === "diff" ? `--- before\n${component.before}\n+++ after\n${component.after}` : component.code;
  pre.append(code);
  element.append(pre);
  return element;
}

function fallbackElement(documentRef) {
  const element = documentRef.createElement("div");
  element.className = "genui genui-fallback";
  element.setAttribute("data-genui-fallback", "true");
  element.textContent = "Structured content unavailable.";
  return element;
}

function renderComponent(documentRef, component) {
  switch (component.type) {
    case "stat": return renderStat(documentRef, component);
    case "table": return renderTable(documentRef, component);
    case "chart": return renderChart(documentRef, component);
    case "callout": return renderCallout(documentRef, component);
    case "keyvalue": return renderKeyValue(documentRef, component);
    case "timeline": return renderTimeline(documentRef, component);
    case "mermaid":
    case "diff":
    case "code": return renderTextBlock(documentRef, component);
    default: return fallbackElement(documentRef);
  }
}

// This API is deliberately standalone so app.js can call it after extracting a
// structured message block, without changing the existing Markdown renderer.
export function renderStructuredGenui(input, documentRef = globalThis.document) {
  const guarded = guardGenuiSpec(input);
  if (!documentRef || typeof documentRef.createElement !== "function") return { ...guarded, element: null };
  if (!guarded.ok) return { ...guarded, element: fallbackElement(documentRef) };
  try {
    const root = documentRef.createElement("div");
    root.className = "genui-root";
    root.setAttribute("data-genui-version", String(guarded.spec.version));
    guarded.spec.components.forEach((component) => root.append(renderComponent(documentRef, component)));
    return { ...guarded, element: root };
  } catch {
    return { ok: false, spec: null, errors: [{ path: "render", message: "render failed" }], fallbackText: guarded.fallbackText, element: fallbackElement(documentRef) };
  }
}

export function appendStructuredGenui(container, input, documentRef = globalThis.document) {
  const result = renderStructuredGenui(input, documentRef);
  if (container && result.element && typeof container.append === "function") container.append(result.element);
  return result;
}
