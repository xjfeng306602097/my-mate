# Spreadsheet Artifact

Use for real spreadsheet deliverables. Clarify ambiguous columns only when the missing choice changes correctness.

## Required workflow

1. Establish the decision the workbook supports, then design the columns before writing any rows.
2. Represent the workbook as a `spreadsheet_create` call with one `sheet` object: `{ "columns": ["..."], "rows": [[...], ...] }`. Never hand-write OOXML, ZIP entries, or base64, and never use `workspace_run_command` to generate XLSX.
3. Call `spreadsheet_create` exactly once with a stable idempotency key after the full sheet is ready. Its result is the authoritative artifact and validation record.
4. Do not claim completion unless the tool returns `ok: true`, a real `artifact_id`, a `.xlsx` `download_url`, and validation evidence.

## Column and row contract

- `columns`: 1-64 non-empty header strings. Make each header self-explanatory (include units, e.g. `Revenue (CNY)`); the Worker freezes the header row and enables auto-filter.
- `rows`: an array of row arrays, each aligned positionally with `columns`. Use only string, number, boolean, or null cell values; keep one consistent type per column.
- No merged cells, no formulas, no multi-row headers: the contract is a flat typed table. Put derived values in as computed literals.
- `title` becomes the sheet name (truncated to 31 characters); the contract supports a single sheet, so choose the most decision-relevant table rather than splitting data.
- For large datasets, aggregate or keep the most decision-relevant rows (the schema allows up to 20000 rows); preserve source facts and never invent values to fill gaps — use null.
- Verify row counts, column alignment, and required fields before finishing.
