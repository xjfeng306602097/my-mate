import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { ARTIFACT_WORKER_IMAGE, RUNTIME_DOCKER_BIN } from "../src/config.js";
import { checkArtifactWorkerAvailability, runArtifactWorker } from "../src/artifact-worker-runner.js";

const sessionId = process.argv[2];
assert.match(sessionId || "", /^sess_[A-Za-z0-9_]+$/, "Pass the session ID to recover its spreadsheet data.");
const repoRoot = process.cwd();
const databasePath = path.join(repoRoot, "services/control-plane/data/_storage/control-plane.sqlite3");
const db = new DatabaseSync(databasePath, { readOnly: true });
let source;
try {
  source = db.prepare("SELECT json_text FROM json_records WHERE parent_path = ? ORDER BY name")
    .all(`conversation-actions/${sessionId}`)
    .map((row) => JSON.parse(String(row.json_text)))
    .find((action) => action.tool_name === "spreadsheet_create" && Array.isArray(action.arguments?.sheet?.rows));
} finally {
  db.close();
}
assert.ok(source, "No persisted spreadsheet specification exists for this session.");
const { sheet, title } = source.arguments;
assert.ok(Array.isArray(sheet.columns) && sheet.columns.length && sheet.rows.length);
assert.ok(sheet.rows.every((row: unknown) => Array.isArray(row) && row.length === sheet.columns.length));
await checkArtifactWorkerAvailability();
const outputRoot = path.join(repoRoot, "output/artifact-recovery", sessionId, new Date().toISOString().replace(/[:.]/g, "-"));
fs.mkdirSync(outputRoot, { recursive: true });
const baseName = path.basename(String(source.arguments.output_name), ".xlsx");
assert.ok(baseName && !/[<>:"/\\|?*]/u.test(baseName));
const markdown = [
  `# ${title}`,
  ...sheet.rows.map((row: unknown[], index: number) => [
    `## ${index + 1}. ${row[1] || row[0]}`,
    ...sheet.columns.map((column: unknown, columnIndex: number) => `${column}: ${row[columnIndex] ?? ""}`),
  ].join("\n")),
].join("\n\n");
fs.writeFileSync(path.join(outputRoot, "expected.json"), JSON.stringify({ sheet, baseName }));
const results = [];
for (const extension of ["xlsx", "docx"] as const) {
  const result = await runArtifactWorker({
    outputName: `${baseName}.${extension}`,
    title,
    content: extension === "xlsx" ? JSON.stringify(sheet) : markdown,
  });
  assert.ok(result.previewPdf?.length, `${extension} has no rendered preview`);
  for (const row of sheet.rows) {
    for (const cell of row) {
      assert.ok(result.extractedText.includes(String(cell)), `${extension} lost a source cell`);
    }
  }
  fs.writeFileSync(path.join(outputRoot, result.outputName), result.content);
  fs.writeFileSync(path.join(outputRoot, `${extension}-preview.pdf`), result.previewPdf);
  results.push({ name: result.outputName, sha256: result.sha256, bytes: result.content.length, validation: result.validation });
}
const python = `
import json, re
from pathlib import Path
import fitz
from openpyxl import load_workbook
from docx import Document
root = Path('/output')
expected = json.loads((root / 'expected.json').read_text())
base = expected['baseName']
sheet = expected['sheet']
workbook = load_workbook(root / (base + '.xlsx'), read_only=True, data_only=False)
assert list(workbook.active.values) == [tuple(sheet['columns'])] + [tuple(row) for row in sheet['rows']]
workbook.close()
document = Document(root / (base + '.docx'))
text = '\\n'.join(p.text for p in document.paragraphs)
assert all(str(cell) in text for row in sheet['rows'] for cell in row)
renders = {}
for extension in ['xlsx', 'docx']:
    pdf = fitz.open(root / (extension + '-preview.pdf'))
    assert len(pdf) > 0
    pages = []
    for index, page in enumerate(pdf):
        pix = page.get_pixmap(matrix=fitz.Matrix(1, 1), colorspace=fitz.csGRAY, alpha=False)
        ink = sum(value < 245 for value in pix.samples)
        assert ink > 128, (extension, index, 'blank page')
        pix.save(root / (extension + '-page-' + str(index + 1) + '.png'))
        pages.append({'page': index + 1, 'ink_pixels': ink, 'width': pix.width, 'height': pix.height})
    # LibreOffice can emit quotation glyphs in separate font spans. Compare
    # their visual reading order instead of the PDF's drawing-command order.
    rendered_pages = []
    for page in pdf:
        chars = [char for block in page.get_text('rawdict')['blocks']
                 for line in block.get('lines', []) for span in line['spans'] for char in span['chars']]
        chars.sort(key=lambda char: (round(char['origin'][1]), char['origin'][0]))
        rendered_pages.append(''.join(char['c'] for char in chars))
    rendered_text = '\\n'.join(rendered_pages)
    compact_text = re.sub(r'\\s+', '', rendered_text)
    assert all(re.sub(r'\\s+', '', str(cell)) in compact_text for row in sheet['rows'] for cell in row), (extension, 'render lost cell content')
    renders[extension] = pages
    pdf.close()
print(json.dumps({'cell_readback': True, 'document_readback': True, 'renders': renders}))
`;
const { stdout } = await promisify(execFile)(RUNTIME_DOCKER_BIN, [
  "run", "--pull", "never", "--rm", "--read-only", "--network", "none", "--cap-drop", "ALL",
  "--security-opt", "no-new-privileges", "--entrypoint", "python",
  "--mount", `type=bind,source=${outputRoot},target=/output`, ARTIFACT_WORKER_IMAGE, "-c", python,
], { windowsHide: true, timeout: 120_000, maxBuffer: 1024 * 1024 });
const evidence = { ok: true, session_id: sessionId, source_action_id: source.action_id, image: ARTIFACT_WORKER_IMAGE, output_root: outputRoot, results, verification: JSON.parse(stdout) };
fs.writeFileSync(path.join(outputRoot, "evidence.json"), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify(evidence, null, 2));
