# Code Artifact

Use when the requested deliverable is source code or configuration.

1. Inspect relevant Workspace conventions before authoring. Use `workspace_git` (log, blame, status) to understand history and the user's own uncommitted changes.
   In an unfamiliar repository start with `workspace_repo_map` for orientation; use `workspace_code_intel` (diagnostics, definition, references, hover) for precise TS/JS navigation and to check type errors before and after edits.
2. Preserve language syntax, encoding, package paths, and existing style.
3. Use `workspace_search` to locate code, then `workspace_read_text` with `start_line`/`line_count` to read only the relevant range. Keep the returned `sha256` as `expected_sha256` for the edit.
4. Persist repository changes with `workspace_apply_operations` and stable idempotency keys. Never use an artifact script or direct host write for repository edits.
5. Before resuming, call `workspace_status` and skip every succeeded ledger entry.
6. Avoid secrets and machine-specific paths.
7. Run the narrowest relevant build or test with `workspace_run_command` and fix the structured `diagnostics` it reports, then review your edits with `workspace_diff` and inspect `workspace_status` before reporting completion.
8. The source Workspace remains unchanged until the user reviews and applies the final Change Set.
