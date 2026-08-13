# Document Artifact

Use for DOCX, Word documents, reports, and structured long-form documents.

## Required workflow

1. Establish the audience, document purpose, required sections, and approximate length.
2. Draft the complete document as Markdown source: one `#` title, `##`/`###` heading hierarchy, an executive summary after the title, body sections, and an appendix for supporting detail.
3. Represent the document as a `document_create` call. Never hand-write OOXML, ZIP entries, or base64, never emit a substitute Markdown file as the deliverable, and never use `workspace_run_command` to generate DOCX.
4. Keep the Markdown source clean: headings, paragraphs, `-`/`1.` lists, and fenced code blocks render natively; inline images, raw HTML, and base64 do not.
5. For long documents, split the narrative into clear `##` sections instead of deep nesting; keep each section self-contained so the Worker-rendered heading hierarchy stays navigable.
6. Call `document_create` exactly once with a stable idempotency key after the full Markdown source is ready. Its result is the authoritative artifact and validation record.
7. Do not claim completion unless the tool returns `ok: true`, a real `artifact_id`, a `.docx` `download_url`, and validation evidence.

## Markdown source notes

- `content_markdown` is passed to the Artifact Worker verbatim; the Worker maps `#`-`######` to Word heading levels, list markers to Word list styles, and fenced code blocks to monospace paragraphs.
- Put the document title in both `title` and the leading `#` heading.
- Use `\f` on its own line for an explicit page break.
- Verify completeness, language consistency, and download evidence before reporting success.
