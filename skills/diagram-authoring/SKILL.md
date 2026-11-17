# Diagram Authoring

Use this skill to author architecture diagrams, flowcharts, sequence diagrams, ER diagrams, and mind maps as deliverable files.

## Format selection

1. Confirm the audience and purpose of the diagram before choosing a format: who reads it, where it will live (docs, review, presentation), and how often it will change.
2. Prefer Mermaid (`.mmd`) by default: it is text, versionable, and diff-friendly. Use the right diagram type (`flowchart`, `sequenceDiagram`, `erDiagram`, `mindmap`, `architecture`).
3. Produce SVG only when precise visual control is required (layout, branding, pixel-exact placement) and Mermaid cannot express it.
4. Keep node labels short; split diagrams that exceed roughly twenty nodes into layered views.

## Workflow

1. Gather the structure to be drawn from the conversation or Workspace files; do not invent components or relationships.
2. Draft the diagram source, then verify it: balanced brackets and quotes, declared participants before use, valid arrows per diagram type, no duplicate node ids with conflicting labels.
3. Deliver the file(s) through the governed artifact path; do not claim a file exists before it is written.
4. State how the user can render and verify the result (Mermaid preview, CLI renderer, or opening the SVG), and note any rendering risk (e.g. very long labels, unsupported features in older renderers).

## Output Contract

- `files`: delivered `.mmd` and/or `.svg` file names.
- `diagram_type`: the chosen type and why.
- `render_notes`: how to render/verify and any caveats.
