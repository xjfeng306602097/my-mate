const STATUS_TONES = new Map([
  ["completed", "success"],
  ["verified", "success"],
  ["running", "info"],
  ["waiting_human", "warn"],
  ["waiting_approval", "warn"],
  ["blocked", "warn"],
  ["queued", "neutral"],
  ["pending", "neutral"],
  ["not_applicable", "muted"],
  ["skipped", "muted"],
  ["failed", "danger"],
  ["cancelled", "danger"],
  ["rejected", "danger"],
]);

export function agentRunGridStatusTone(status) {
  return STATUS_TONES.get(String(status || "").toLowerCase()) || "neutral";
}

export function agentRunGridCellSummary(cell = {}) {
  if (cell.applicable === false) return "This step was not part of this run.";
  const parts = [];
  const instances = Number(cell.instance_count || 0);
  const attempts = Number(cell.attempt_count || 0);
  if (instances > 1) parts.push(`${instances} parallel items`);
  if (attempts > 1) parts.push(`${attempts} attempts`);
  if (Number(cell.artifact_count || 0) > 0) parts.push(`${cell.artifact_count} output${Number(cell.artifact_count) === 1 ? "" : "s"}`);
  if (cell.verification_status && cell.verification_status !== "not_available") {
    parts.push(String(cell.verification_status).replaceAll("_", " "));
  }
  return parts.join(" / ") || "No execution detail yet.";
}

const RESULT_TEXT_KEYS = ["summary", "message", "result", "output", "description", "objective", "text", "content"];

function normalizeResultText(value) {
  return String(value || "").replace(/\s+/gu, " ").trim();
}

function findPreferredResultText(value, depth = 0) {
  if (depth > 3 || value == null) return "";
  if (Array.isArray(value)) {
    for (const item of value) {
      const candidate = findPreferredResultText(item, depth + 1);
      if (candidate) return candidate;
    }
    return "";
  }
  if (typeof value !== "object") return "";
  for (const key of RESULT_TEXT_KEYS) {
    if (!(key in value)) continue;
    const directValue = value[key];
    if (typeof directValue === "string") {
      const text = normalizeResultText(directValue);
      if (text && !text.startsWith("{") && !text.startsWith("[")) return text;
    }
    const candidate = findPreferredResultText(directValue, depth + 1);
    if (candidate) return candidate;
  }
  for (const child of Object.values(value)) {
    const candidate = findPreferredResultText(child, depth + 1);
    if (candidate) return candidate;
  }
  return "";
}

export function agentRunGridResultPreview(result = {}, maxLength = 320) {
  const raw = String(result?.summary || "").trim();
  if (!raw) return { preview: "", full: "", structured: false, truncated: false };

  let readable = normalizeResultText(raw);
  let structured = false;
  if (raw.startsWith("{") || raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      structured = true;
      readable = findPreferredResultText(parsed) || "Structured result recorded. Open the technical result for details.";
    } catch {
      // Keep malformed provider output readable as plain text.
    }
  }

  const limit = Math.max(80, Number(maxLength) || 320);
  const preview = readable.length > limit
    ? `${readable.slice(0, limit - 3).trimEnd()}...`
    : readable;
  return {
    preview,
    full: raw,
    structured,
    truncated: preview !== raw,
  };
}

export function normalizeAgentRunGrid(grid) {
  const runs = Array.isArray(grid?.runs) ? grid.runs : [];
  const rows = Array.isArray(grid?.rows) ? grid.rows : [];
  return {
    workflow: grid?.workflow || { key: "", family_id: null, template_id: null, name: "Workflow runs" },
    selectedDagId: String(grid?.selected_dag_id || ""),
    runCount: Number(grid?.run_count || runs.length),
    totalRunCount: Number(grid?.total_run_count || runs.length),
    runs,
    rows: rows.map((row) => ({
      ...row,
      cells: runs.map((run, index) => row?.cells?.[index] || {
        dag_id: run.dag_id,
        applicable: false,
        status: "not_applicable",
        attempts: [],
        instance_count: 0,
        attempt_count: 0,
        artifact_count: 0,
        verification_status: "not_available",
      }),
    })),
  };
}
