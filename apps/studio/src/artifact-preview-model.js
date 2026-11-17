export function emptyArtifactPreview() {
  return { open: false, loading: false, compareLoading: false, error: null, tab: "preview", artifactId: "", detail: null, compare: null };
}

export function compactArtifactDiffLines(lines, contextSize = 3) {
  const values = Array.isArray(lines) ? lines : [];
  const visible = new Set();
  values.forEach((line, index) => {
    if (line.type === "context") return;
    for (let offset = -contextSize; offset <= contextSize; offset += 1) {
      if (index + offset >= 0 && index + offset < values.length) visible.add(index + offset);
    }
  });
  if (!visible.size && values.length) {
    for (let index = 0; index < Math.min(values.length, contextSize * 2 + 1); index += 1) visible.add(index);
  }
  const compacted = [];
  let previousIndex = -2;
  for (const index of [...visible].sort((left, right) => left - right)) {
    if (index > previousIndex + 1) compacted.push({ type: "skip", text: "Unchanged lines", old_line: null, new_line: null });
    compacted.push(values[index]);
    previousIndex = index;
  }
  if (previousIndex >= 0 && previousIndex < values.length - 1) {
    compacted.push({ type: "skip", text: "Unchanged lines", old_line: null, new_line: null });
  }
  return compacted;
}

export function artifactPreviewLanguage(artifact) {
  const extension = String(artifact?.name || "").split(".").pop()?.toLowerCase() || "";
  const aliases = {
    py: "python", pyi: "python", java: "java", properties: "properties", xml: "xml",
    js: "javascript", mjs: "javascript", cjs: "javascript", ts: "typescript", tsx: "typescript",
    jsx: "javascript", json: "json", jsonl: "json", yaml: "yaml", yml: "yaml", toml: "ini",
    html: "html", htm: "html", css: "css", scss: "scss", sql: "sql", sh: "shell",
    bash: "shell", zsh: "shell", ps1: "powershell", c: "c", h: "c", cpp: "cpp", cc: "cpp",
    hpp: "cpp", cs: "csharp", go: "go", rs: "rust", rb: "ruby", php: "php", gradle: "gradle",
    md: "markdown", markdown: "markdown",
  };
  return aliases[extension] || "text";
}

export function renderArtifactTable(tablePreview, escapeHtml) {
  if (Array.isArray(tablePreview?.sheets)) return tablePreview.sheets.map(sheet =>
    `<details class="artifact-sheet-preview" open><summary>${escapeHtml(sheet.sheetName || "Worksheet")}</summary>${renderArtifactTable(sheet, escapeHtml)}</details>`).join("");
  const columns = Array.isArray(tablePreview?.columns) ? tablePreview.columns : [];
  const rows = Array.isArray(tablePreview?.rows) ? tablePreview.rows : [];
  if (!columns.length) return '<div class="artifact-preview-status"><strong>No spreadsheet rows are available.</strong></div>';
  return `
    <div class="artifact-table-preview">
      <table>
        <thead><tr>${columns.map((column) => `<th>${escapeHtml(String(column ?? ""))}</th>`).join("")}</tr></thead>
        <tbody>${rows.slice(0, 200).map((row) => `<tr>${columns.map((_, index) => `<td>${escapeHtml(String(Array.isArray(row) ? row[index] ?? "" : ""))}</td>`).join("")}</tr>`).join("")}</tbody>
      </table>
      ${rows.length > 200 ? `<p>Showing 200 of ${rows.length} rows. Download the workbook for all rows.</p>` : ""}
    </div>
  `;
}

export function renderArtifactText(content, artifact, { escapeHtml, highlighter }) {
  const source = String(content || "");
  const language = artifactPreviewLanguage(artifact);
  let highlighted;
  try {
    highlighted = language !== "text" && highlighter.getLanguage(language)
      ? highlighter.highlight(source, { language, ignoreIllegals: true })
      : { value: escapeHtml(source), language: "text" };
  } catch {
    highlighted = { value: escapeHtml(source), language: "text" };
  }
  return `<section class="artifact-code-block artifact-standalone-code"><div class="artifact-code-toolbar"><span class="artifact-code-language">${escapeHtml(highlighted.language || language)}</span></div><pre class="artifact-text-preview"><code class="hljs">${highlighted.value}</code></pre></section>`;
}
