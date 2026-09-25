// Structured GenUI v1 is intentionally a small, read-only protocol.  It is
// data, not a HTML/CSS/JavaScript escape hatch.

export const GENUI_VERSION = 1;

export const GENUI_COMPONENT_TYPES = Object.freeze([
  "stat", "table", "chart", "callout", "keyvalue", "timeline", "mermaid", "diff", "code",
]);

export const GENUI_LIMITS = Object.freeze({
  maxComponents: 24,
  // A fully populated 50 × 12 table needs roughly 650 JSON nodes itself.
  maxNodes: 1_024,
  maxDepth: 8,
  maxStringLength: 4_000,
  maxTotalStringLength: 32_000,
  maxTableRows: 50,
  maxTableColumns: 12,
  maxChartSeries: 8,
  maxChartPoints: 100,
  maxKeyValueItems: 40,
  maxTimelineItems: 40,
});

export const GENUI_TONES = Object.freeze(["neutral", "info", "success", "warning", "danger"]);
export const GENUI_CHART_KINDS = Object.freeze(["bar", "line"]);
export const GENUI_SAFE_COLORS = Object.freeze([
  "blue", "teal", "green", "amber", "red", "purple", "gray",
]);

export const GENUI_PROTOCOL_EXAMPLE = Object.freeze({
  version: GENUI_VERSION,
  components: [{ type: "stat", label: "Open items", value: "12", tone: "info" }],
});
