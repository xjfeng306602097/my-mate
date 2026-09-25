import {
  GENUI_CHART_KINDS,
  GENUI_COMPONENT_TYPES,
  GENUI_LIMITS,
  GENUI_SAFE_COLORS,
  GENUI_TONES,
  GENUI_VERSION,
} from "./genui-spec.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const ROOT_KEYS = new Set(["version", "components"]);
const COMMON_TONES = new Set(GENUI_TONES);
const COLORS = new Set(GENUI_SAFE_COLORS);
const TYPES = new Set(GENUI_COMPONENT_TYPES);

export const GENUI_FALLBACK_TEXT = "Structured content unavailable.";

function issue(errors, path, message) {
  errors.push({ path, message });
}

function isPlainRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function onlyKeys(value, allowed, path, errors) {
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key) || !allowed.has(key)) issue(errors, `${path}.${key}`, "unknown or forbidden field");
  }
}

function boundedString(value, path, errors, state, { required = false } = {}) {
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string") {
    issue(errors, path, "must be a string");
    return undefined;
  }
  if (value.length > GENUI_LIMITS.maxStringLength) issue(errors, path, "string exceeds maximum length");
  state.totalStringLength += value.length;
  if (state.totalStringLength > GENUI_LIMITS.maxTotalStringLength) issue(errors, path, "total string budget exceeded");
  return value;
}

function enumValue(value, values, path, errors, fallback) {
  if (value === undefined) return fallback;
  if (!values.has(value)) issue(errors, path, "has an unsupported value");
  return value;
}

function safeHref(value, path, errors, state) {
  const href = boundedString(value, path, errors, state);
  if (href === undefined) return href;
  try {
    const url = new URL(href);
    if (url.protocol !== "https:" && url.protocol !== "http:" && url.protocol !== "mailto:") {
      issue(errors, path, "uses an unsafe link scheme");
    }
  } catch {
    issue(errors, path, "must be an absolute safe URL");
  }
  return href;
}

function record(value, path, errors) {
  if (!isPlainRecord(value)) {
    issue(errors, path, "must be an object");
    return false;
  }
  return true;
}

function validateStat(component, path, errors, state) {
  onlyKeys(component, new Set(["type", "label", "value", "detail", "tone"]), path, errors);
  boundedString(component.label, `${path}.label`, errors, state, { required: true });
  boundedString(component.value, `${path}.value`, errors, state, { required: true });
  boundedString(component.detail, `${path}.detail`, errors, state);
  enumValue(component.tone, COMMON_TONES, `${path}.tone`, errors, "neutral");
}

function validateTable(component, path, errors, state) {
  onlyKeys(component, new Set(["type", "title", "caption", "columns", "rows"]), path, errors);
  boundedString(component.title, `${path}.title`, errors, state);
  boundedString(component.caption, `${path}.caption`, errors, state);
  if (!Array.isArray(component.columns) || component.columns.length < 1 || component.columns.length > GENUI_LIMITS.maxTableColumns) {
    issue(errors, `${path}.columns`, "must contain 1 to maximum table columns strings");
  } else component.columns.forEach((cell, index) => boundedString(cell, `${path}.columns[${index}]`, errors, state, { required: true }));
  if (!Array.isArray(component.rows) || component.rows.length > GENUI_LIMITS.maxTableRows) {
    issue(errors, `${path}.rows`, "exceeds maximum table rows");
  } else component.rows.forEach((row, rowIndex) => {
    if (!Array.isArray(row) || row.length !== component.columns?.length) issue(errors, `${path}.rows[${rowIndex}]`, "must match the column count");
    else row.forEach((cell, cellIndex) => boundedString(cell, `${path}.rows[${rowIndex}][${cellIndex}]`, errors, state, { required: true }));
  });
}

function validateChart(component, path, errors, state) {
  onlyKeys(component, new Set(["type", "title", "kind", "series"]), path, errors);
  boundedString(component.title, `${path}.title`, errors, state);
  enumValue(component.kind, new Set(GENUI_CHART_KINDS), `${path}.kind`, errors, "bar");
  if (!Array.isArray(component.series) || component.series.length < 1 || component.series.length > GENUI_LIMITS.maxChartSeries) {
    issue(errors, `${path}.series`, "must contain 1 to maximum chart series");
    return;
  }
  component.series.forEach((series, seriesIndex) => {
    const seriesPath = `${path}.series[${seriesIndex}]`;
    if (!record(series, seriesPath, errors)) return;
    onlyKeys(series, new Set(["name", "color", "points"]), seriesPath, errors);
    boundedString(series.name, `${seriesPath}.name`, errors, state, { required: true });
    enumValue(series.color, COLORS, `${seriesPath}.color`, errors, "blue");
    if (!Array.isArray(series.points) || series.points.length < 1 || series.points.length > GENUI_LIMITS.maxChartPoints) {
      issue(errors, `${seriesPath}.points`, "must contain 1 to maximum chart points");
      return;
    }
    series.points.forEach((point, pointIndex) => {
      const pointPath = `${seriesPath}.points[${pointIndex}]`;
      if (!record(point, pointPath, errors)) return;
      onlyKeys(point, new Set(["label", "value"]), pointPath, errors);
      boundedString(point.label, `${pointPath}.label`, errors, state, { required: true });
      if (typeof point.value !== "number" || !Number.isFinite(point.value)) issue(errors, `${pointPath}.value`, "must be a finite number");
    });
  });
}

function validateCallout(component, path, errors, state) {
  onlyKeys(component, new Set(["type", "title", "body", "tone"]), path, errors);
  boundedString(component.title, `${path}.title`, errors, state);
  boundedString(component.body, `${path}.body`, errors, state, { required: true });
  enumValue(component.tone, COMMON_TONES, `${path}.tone`, errors, "info");
}

function validateKeyValue(component, path, errors, state) {
  onlyKeys(component, new Set(["type", "title", "items"]), path, errors);
  boundedString(component.title, `${path}.title`, errors, state);
  if (!Array.isArray(component.items) || component.items.length < 1 || component.items.length > GENUI_LIMITS.maxKeyValueItems) {
    issue(errors, `${path}.items`, "must contain 1 to maximum key/value items");
    return;
  }
  component.items.forEach((item, index) => {
    const itemPath = `${path}.items[${index}]`;
    if (!record(item, itemPath, errors)) return;
    onlyKeys(item, new Set(["key", "value", "href"]), itemPath, errors);
    boundedString(item.key, `${itemPath}.key`, errors, state, { required: true });
    boundedString(item.value, `${itemPath}.value`, errors, state, { required: true });
    safeHref(item.href, `${itemPath}.href`, errors, state);
  });
}

function validateTimeline(component, path, errors, state) {
  onlyKeys(component, new Set(["type", "title", "items"]), path, errors);
  boundedString(component.title, `${path}.title`, errors, state);
  if (!Array.isArray(component.items) || component.items.length < 1 || component.items.length > GENUI_LIMITS.maxTimelineItems) {
    issue(errors, `${path}.items`, "must contain 1 to maximum timeline items");
    return;
  }
  component.items.forEach((item, index) => {
    const itemPath = `${path}.items[${index}]`;
    if (!record(item, itemPath, errors)) return;
    onlyKeys(item, new Set(["title", "body", "time", "tone"]), itemPath, errors);
    boundedString(item.title, `${itemPath}.title`, errors, state, { required: true });
    boundedString(item.body, `${itemPath}.body`, errors, state);
    boundedString(item.time, `${itemPath}.time`, errors, state);
    enumValue(item.tone, COMMON_TONES, `${itemPath}.tone`, errors, "neutral");
  });
}

function validateTextBlock(component, path, errors, state, type) {
  const keys = type === "diff" ? new Set(["type", "title", "before", "after", "language"]) : new Set(["type", "title", "code", "language"]);
  onlyKeys(component, keys, path, errors);
  boundedString(component.title, `${path}.title`, errors, state);
  boundedString(component.language, `${path}.language`, errors, state);
  if (type === "diff") {
    boundedString(component.before, `${path}.before`, errors, state, { required: true });
    boundedString(component.after, `${path}.after`, errors, state, { required: true });
  } else boundedString(component.code, `${path}.code`, errors, state, { required: true });
}

function validateComponent(component, index, errors, state) {
  const path = `components[${index}]`;
  state.nodes += 1;
  if (state.nodes > GENUI_LIMITS.maxNodes) issue(errors, path, "node budget exceeded");
  if (!record(component, path, errors)) return;
  if (!TYPES.has(component.type)) {
    issue(errors, `${path}.type`, "is not an allowed read-only component");
    return;
  }
  switch (component.type) {
    case "stat": return validateStat(component, path, errors, state);
    case "table": return validateTable(component, path, errors, state);
    case "chart": return validateChart(component, path, errors, state);
    case "callout": return validateCallout(component, path, errors, state);
    case "keyvalue": return validateKeyValue(component, path, errors, state);
    case "timeline": return validateTimeline(component, path, errors, state);
    case "mermaid": return validateTextBlock(component, path, errors, state, "mermaid");
    case "diff": return validateTextBlock(component, path, errors, state, "diff");
    case "code": return validateTextBlock(component, path, errors, state, "code");
  }
}

function checkDepth(value, depth, path, errors, state) {
  state.nodes += 1;
  if (state.nodes > GENUI_LIMITS.maxNodes) issue(errors, path, "node budget exceeded");
  if (depth > GENUI_LIMITS.maxDepth) issue(errors, path, "maximum nesting depth exceeded");
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) issue(errors, `${path}.${key}`, "forbidden field");
      checkDepth(child, depth + 1, `${path}.${key}`, errors, state);
    }
  }
}

export function validateGenuiSpec(spec) {
  const errors = [];
  const state = { nodes: 0, totalStringLength: 0 };
  if (!record(spec, "spec", errors)) return { ok: false, errors };
  checkDepth(spec, 0, "spec", errors, state);
  onlyKeys(spec, ROOT_KEYS, "spec", errors);
  if (spec.version !== GENUI_VERSION) issue(errors, "spec.version", `must equal ${GENUI_VERSION}`);
  if (!Array.isArray(spec.components) || spec.components.length < 1 || spec.components.length > GENUI_LIMITS.maxComponents) {
    issue(errors, "spec.components", "must contain 1 to maximum components");
  } else spec.components.forEach((component, index) => validateComponent(component, index, errors, state));
  return { ok: errors.length === 0, errors };
}

export function parseGenuiSpec(input) {
  if (typeof input === "string") {
    try {
      return { value: JSON.parse(input), error: null };
    } catch {
      return { value: null, error: "invalid JSON" };
    }
  }
  return { value: input, error: null };
}

export function guardGenuiSpec(input) {
  const parsed = parseGenuiSpec(input);
  if (parsed.error) return { ok: false, spec: null, errors: [{ path: "spec", message: parsed.error }], fallbackText: GENUI_FALLBACK_TEXT };
  const result = validateGenuiSpec(parsed.value);
  return { ...result, spec: result.ok ? parsed.value : null, fallbackText: GENUI_FALLBACK_TEXT };
}

export function isSafeGenuiLink(href) {
  const state = { totalStringLength: 0 };
  const errors = [];
  safeHref(href, "href", errors, state);
  return errors.length === 0;
}
