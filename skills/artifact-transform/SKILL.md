# Artifact Transform

Use when converting, translating, reformatting, or indexing an existing generated artifact or attachment.

## Required workflow

1. Resolve the exact target from explicit name, recent artifact lineage, language, and type. Stop for user choice if multiple candidates remain plausible.
2. Decide whether this request is a conversion or a rebuild:
   - Pure format change with the same content (for example DOCX to PDF): this is a conversion. When the user names a source file and a target format, the host routes the request through the governed Artifact Worker's LibreOffice conversion path, which converts the real source bytes — no tool call from this skill is needed.
   - Material content change (new sections, rewritten narrative, restructured data): this is a rebuild. Activate the matching artifact skill and regenerate through its create tool (`document_create`, `spreadsheet_create`, `pdf_create`, `presentation_create`) using the source content as input.
3. For translation and reformatting, apply the transformation to the entire file, preserving unrelated content, Markdown structure, tables, lists, links, and code blocks.
4. The host generates a version linked to the source artifact; report Preview, Download, and Show Diff evidence only after persistence.
5. Never emit base64 or claim a converted file exists before the host persists it.
