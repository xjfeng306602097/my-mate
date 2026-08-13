# Presentation Artifact

Use for PPTX, PowerPoint, slides, decks, layouts, speaker notes, and presentation templates.

## Required workflow

1. Establish the audience, communication job, exact slide count, narrative arc, and visual direction.
2. Build one audience-facing message per slide. Keep titles concise and visible body copy low-density.
3. Represent the deck as a structured `presentation_create` specification. Never hand-write OOXML, ZIP entries, base64, or a substitute Markdown file, and never use `workspace_run_command` to generate PPTX.
4. Vary adjacent slide silhouettes with the supported layouts: `title`, `section`, `metrics`, `chart`, `comparison`, `timeline`, `quote`, `content`, and `closing`.
5. For a research deck, use `quality_profile: "editorial-research"`. Put data in editable native charts, set `minimum_chart_count` to the user's requested minimum, and include at least one source string on every slide.
6. Put externally sourced claims and assets in each slide's `sources`. The Worker writes these to a `[Sources]` block in speaker notes.
7. Use at least 50pt-equivalent hierarchy for the deck title, 35pt-equivalent hierarchy for slide titles, and legible body copy. Shorten text instead of shrinking it.
8. Call `presentation_create` exactly once with a stable idempotency key after the full specification is ready. Its result is the authoritative artifact and validation record.
9. Do not claim completion unless the tool returns `ok: true`, a real `artifact_id`, a `.pptx` `download_url`, and validation showing every slide rendered and checked.

## Slide specification notes

- `metrics`: provide 3-4 `{ value, label, detail }` entries.
- `chart`: provide `chart.type`, `categories`, and one or more `{ name, values }` series. Supported types are `bar`, `column`, `line`, `pie`, and `doughnut`.
- `comparison`: provide `left_title`, `left_bullets`, `right_title`, and `right_bullets`.
- `timeline`: provide 3-5 `{ label, title, detail }` steps.
- Every slide must include `sources`, even when the source is explicitly described as user-provided content.

The Presentation Worker creates editable PowerPoint objects, renders all slides through LibreOffice, rejects blank slides, checks slide/render count parity, verifies `[Sources]` notes, and enforces the requested native-chart minimum.
