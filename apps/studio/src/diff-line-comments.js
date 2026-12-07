const DEFAULT_MAX_SNIPPET_LINES = 30;

function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function parseOptionalLineNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function resolveLineMeta(line) {
  if (!line || typeof line !== "object") return null;
  const kind = String(line.kind || "context");
  if (kind === "skip") return null;
  const oldLine = parseOptionalLineNumber(line.old_line);
  const newLine = parseOptionalLineNumber(line.new_line);
  if (kind === "deleted") {
    return { kind, side: "old", lineNumber: oldLine ?? newLine };
  }
  if (kind === "added") {
    return { kind, side: "new", lineNumber: newLine ?? oldLine };
  }
  return { kind, side: "context", lineNumber: newLine ?? oldLine };
}

function formatLineRangeLabel(startLine, endLine) {
  const start = parseOptionalLineNumber(startLine);
  const end = parseOptionalLineNumber(endLine);
  if (start !== null && end !== null) {
    return start === end ? `L${start}` : `L${start}-L${end}`;
  }
  if (start !== null) return `L${start}`;
  if (end !== null) return `L${end}`;
  return "";
}

/**
 * Creates a fresh diff line-level comment state.
 * @returns {{ active: null | { filePath: string, startIndex: number, endIndex: number, side: string, startLine: number | null, endLine: number | null, draft: string }, submitted: Array<object> }}
 */
export function createDiffCommentState() {
  return {
    active: null,
    submitted: [],
  };
}

/**
 * Selects a single diff line or extends a contiguous range within the same file when `shiftKey` is held.
 * Ignores `kind === "skip"` lines and invalid indices.
 */
export function selectDiffCommentLine(state, selection = {}) {
  const current = state && typeof state === "object" ? state : createDiffCommentState();
  const submitted = Array.isArray(current.submitted) ? current.submitted : [];
  const filePath = String(selection.filePath || "").trim();
  const index = Number(selection.index);
  const meta = resolveLineMeta(selection.line);

  if (!filePath || !Number.isInteger(index) || index < 0 || !meta) {
    return current;
  }

  const shiftKey = Boolean(selection.shiftKey);
  const active = current.active;

  if (shiftKey && active && active.filePath === filePath) {
    let startIndex = active.startIndex;
    let endIndex = active.endIndex;
    let startLine = active.startLine;
    let endLine = active.endLine;

    if (index < active.startIndex) {
      startIndex = index;
      endIndex = active.endIndex;
      startLine = meta.lineNumber;
      endLine = active.endLine ?? meta.lineNumber;
    } else if (index > active.endIndex) {
      startIndex = active.startIndex;
      endIndex = index;
      startLine = active.startLine ?? meta.lineNumber;
      endLine = meta.lineNumber;
    } else {
      startIndex = active.startIndex;
      endIndex = index;
      startLine = active.startLine ?? meta.lineNumber;
      endLine = meta.lineNumber ?? active.endLine;
    }

    const side = active.side === meta.side ? active.side : "context";
    return {
      active: {
        filePath,
        startIndex,
        endIndex,
        side,
        startLine,
        endLine,
        draft: String(active.draft || ""),
      },
      submitted,
    };
  }

  return {
    active: {
      filePath,
      startIndex: index,
      endIndex: index,
      side: meta.side,
      startLine: meta.lineNumber,
      endLine: meta.lineNumber,
      draft: "",
    },
    submitted,
  };
}

/**
 * Updates the draft comment text on the currently active line selection.
 */
export function updateDiffCommentDraft(state, text) {
  if (!state?.active) return state || createDiffCommentState();
  return {
    active: {
      ...state.active,
      draft: String(text ?? ""),
    },
    submitted: Array.isArray(state.submitted) ? state.submitted : [],
  };
}

/**
 * Clears the currently active inline diff comment without losing submitted comments.
 */
export function cancelDiffComment(state) {
  return {
    active: null,
    submitted: Array.isArray(state?.submitted) ? state.submitted : [],
  };
}

/**
 * Extracts a bounded diff excerpt (default max 30 lines) with `+`/`-`/` ` markers and line numbers.
 */
export function extractDiffSnippet(diffLines, startIndex, endIndex, maxLines = DEFAULT_MAX_SNIPPET_LINES) {
  if (!Array.isArray(diffLines) || diffLines.length === 0) return "";
  const rawStart = Number(startIndex);
  const rawEnd = Number(endIndex);
  if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) return "";

  const from = Math.max(0, Math.min(Math.trunc(rawStart), Math.trunc(rawEnd)));
  const to = Math.min(diffLines.length - 1, Math.max(Math.trunc(rawStart), Math.trunc(rawEnd)));
  if (from > to) return "";

  const limit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : DEFAULT_MAX_SNIPPET_LINES;
  const selected = diffLines.slice(from, to + 1);
  const truncated = selected.length > limit;
  const visible = truncated ? selected.slice(0, Math.max(1, limit - 1)) : selected;

  const formatted = visible.map((line) => {
    const kind = String(line?.kind || "context");
    const text = String(line?.text ?? "");
    if (kind === "skip") {
      return `  ... ${text}`.trimEnd();
    }
    const marker = kind === "added" ? "+" : kind === "deleted" ? "-" : " ";
    const lineNo = kind === "deleted"
      ? parseOptionalLineNumber(line?.old_line)
      : kind === "added"
        ? parseOptionalLineNumber(line?.new_line)
        : (parseOptionalLineNumber(line?.new_line) ?? parseOptionalLineNumber(line?.old_line));
    const prefix = lineNo !== null ? `L${lineNo}: ` : "";
    return `${marker} ${prefix}${text}`.trimEnd();
  });

  if (truncated) {
    const omitted = selected.length - visible.length;
    formatted.push(`  ... (${omitted} more line${omitted === 1 ? "" : "s"} omitted)`);
  }

  return formatted.join("\n");
}

/**
 * Formats a structured Markdown review prompt ready to inject into the Task chat composer.
 */
export function formatDiffReviewFeedback({ filePath, startLine, endLine, snippet, comment } = {}) {
  const safeFile = String(filePath || "workspace file").trim() || "workspace file";
  const rangeLabel = formatLineRangeLabel(startLine, endLine);
  const header = `Review feedback on \`${safeFile}\`${rangeLabel ? ` (${rangeLabel})` : ""}:`;
  const cleanSnippet = String(snippet || "").replace(/\r\n/g, "\n").trimEnd();
  const cleanComment = String(comment || "").trim();

  const sections = [header];
  if (cleanSnippet) {
    sections.push(`\`\`\`diff\n${cleanSnippet}\n\`\`\``);
  }
  if (cleanComment) {
    sections.push(cleanComment);
  }
  return sections.length === 1
    ? sections[0]
    : cleanSnippet && cleanComment
      ? `${sections[0]}\n${sections[1]}\n\n${sections[2]}`
      : sections.join("\n\n");
}

/**
 * Commits the active comment into `submitted` and produces formatted Markdown feedback.
 */
export function submitDiffComment(state, diffLines = []) {
  const current = state && typeof state === "object" ? state : createDiffCommentState();
  const active = current.active;
  if (!active) return { state: current, feedback: null, entry: null };

  const trimmedDraft = String(active.draft || "").trim();
  if (!trimmedDraft) return { state: current, feedback: null, entry: null };

  const snippet = extractDiffSnippet(diffLines, active.startIndex, active.endIndex);
  const feedback = formatDiffReviewFeedback({
    filePath: active.filePath,
    startLine: active.startLine,
    endLine: active.endLine,
    snippet,
    comment: trimmedDraft,
  });
  const entry = {
    filePath: active.filePath,
    startIndex: active.startIndex,
    endIndex: active.endIndex,
    side: active.side,
    startLine: active.startLine,
    endLine: active.endLine,
    comment: trimmedDraft,
    snippet,
    feedback,
    submittedAt: new Date().toISOString(),
  };

  return {
    state: {
      active: null,
      submitted: [...(Array.isArray(current.submitted) ? current.submitted : []), entry],
    },
    feedback,
    entry,
  };
}

/**
 * Renders the compact inline diff review comment composer placed beneath the selected diff range.
 */
export function renderInlineDiffCommentBox(activeComment, escapeHtml = defaultEscapeHtml) {
  if (!activeComment) return "";
  const escape = typeof escapeHtml === "function" ? escapeHtml : defaultEscapeHtml;
  const rangeLabel = formatLineRangeLabel(activeComment.startLine, activeComment.endLine);
  const locationText = rangeLabel
    ? `${activeComment.filePath} (${rangeLabel})`
    : activeComment.filePath || "Selected lines";

  return `
    <div class="workspace-diff-comment-box" role="region" aria-label="Inline diff review comment" data-diff-comment-file="${escape(activeComment.filePath || "")}" data-diff-comment-start="${escape(activeComment.startIndex)}" data-diff-comment-end="${escape(activeComment.endIndex)}">
      <div class="workspace-diff-comment-box-header">
        <strong>Comment on <code>${escape(locationText)}</code></strong>
        <small>Shift+click another line to extend range</small>
      </div>
      <textarea class="workspace-diff-comment-input" data-diff-comment-draft rows="3" placeholder="Describe the change you want on these lines..." aria-label="Diff review comment">${escape(activeComment.draft || "")}</textarea>
      <div class="workspace-diff-comment-box-actions">
        <button type="button" class="secondary" data-action="cancel-diff-line-comment">Cancel</button>
        <button type="button" class="primary" data-action="submit-diff-line-comment">Send to chat</button>
      </div>
    </div>
  `;
}

function readDiffLinesFromContainer(container, filePath) {
  if (!container || typeof container.querySelectorAll !== "function") return [];
  const rows = [...container.querySelectorAll("[data-diff-line-index]")];
  const indexed = [];
  for (const row of rows) {
    const rowFile = row.getAttribute?.("data-diff-file") ?? row.dataset?.diffFile ?? "";
    if (filePath && rowFile && rowFile !== filePath) continue;
    const index = Number(row.getAttribute?.("data-diff-line-index") ?? row.dataset?.diffLineIndex);
    if (!Number.isInteger(index) || index < 0) continue;
    const kind = row.getAttribute?.("data-diff-kind") ?? row.dataset?.diffKind ?? "context";
    const oldLine = parseOptionalLineNumber(row.getAttribute?.("data-diff-old-line") ?? row.dataset?.diffOldLine);
    const newLine = parseOptionalLineNumber(row.getAttribute?.("data-diff-new-line") ?? row.dataset?.diffNewLine);
    const codeEl = typeof row.querySelector === "function" ? row.querySelector("code") : null;
    const text = codeEl?.textContent ?? "";
    indexed[index] = { kind, old_line: oldLine, new_line: newLine, text };
  }
  return indexed;
}

/**
 * Installs delegated DOM event listeners on a diff container for selecting lines,
 * editing inline review comments, and submitting structured feedback to chat.
 */
export function installDiffLineCommentHandlers({
  container,
  getDiffLines,
  getState,
  setState,
  onChange,
  onSubmitFeedback,
} = {}) {
  if (!container || typeof container.addEventListener !== "function") {
    return {
      getState: () => createDiffCommentState(),
      setState: () => {},
      cancel: () => {},
      destroy: () => {},
    };
  }

  let internalState = createDiffCommentState();
  const readState = typeof getState === "function" ? getState : () => internalState;
  const writeState = (next) => {
    internalState = next;
    if (typeof setState === "function") setState(next);
    if (typeof onChange === "function") onChange(next);
  };

  const resolveLines = (filePath) => {
    if (typeof getDiffLines === "function") {
      const lines = getDiffLines(filePath);
      if (Array.isArray(lines)) return lines;
    }
    return readDiffLinesFromContainer(container, filePath);
  };

  const handleSubmit = () => {
    const draftEl = typeof container.querySelector === "function"
      ? container.querySelector("[data-diff-comment-draft]")
      : null;
    let current = readState();
    if (draftEl && typeof draftEl.value === "string") {
      current = updateDiffCommentDraft(current, draftEl.value);
    }
    if (!current.active) return;
    const lines = resolveLines(current.active.filePath);
    const result = submitDiffComment(current, lines);
    if (!result.feedback) {
      draftEl?.focus?.();
      return;
    }
    writeState(result.state);
    if (typeof onSubmitFeedback === "function") {
      onSubmitFeedback(result.feedback, result.entry);
    }
  };

  const handleClick = (event) => {
    const target = event?.target;
    if (!target || typeof target.closest !== "function") return;

    const selectButton = target.closest('[data-action="select-diff-line"]');
    if (selectButton) {
      const row = selectButton.closest("[data-diff-line-index]") || selectButton;
      const index = Number(row.getAttribute?.("data-diff-line-index") ?? row.dataset?.diffLineIndex);
      const filePath = row.getAttribute?.("data-diff-file") ?? row.dataset?.diffFile ?? "";
      const kind = row.getAttribute?.("data-diff-kind") ?? row.dataset?.diffKind ?? "context";
      const oldLine = parseOptionalLineNumber(row.getAttribute?.("data-diff-old-line") ?? row.dataset?.diffOldLine);
      const newLine = parseOptionalLineNumber(row.getAttribute?.("data-diff-new-line") ?? row.dataset?.diffNewLine);
      const next = selectDiffCommentLine(readState(), {
        filePath,
        index,
        line: { kind, old_line: oldLine, new_line: newLine },
        shiftKey: Boolean(event.shiftKey),
      });
      writeState(next);
      return;
    }

    if (target.closest('[data-action="cancel-diff-line-comment"]')) {
      writeState(cancelDiffComment(readState()));
      return;
    }

    if (target.closest('[data-action="submit-diff-line-comment"]')) {
      handleSubmit();
    }
  };

  const handleInput = (event) => {
    const target = event?.target;
    if (!target || typeof target.matches !== "function") return;
    if (!target.matches("[data-diff-comment-draft]")) return;
    const next = updateDiffCommentDraft(readState(), target.value);
    internalState = next;
    if (typeof setState === "function") setState(next);
  };

  const handleKeydown = (event) => {
    const target = event?.target;
    if (!target || typeof target.matches !== "function") return;
    if (!target.matches("[data-diff-comment-draft]")) return;
    if (event.key === "Escape") {
      event.preventDefault?.();
      writeState(cancelDiffComment(readState()));
    } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault?.();
      handleSubmit();
    }
  };

  container.addEventListener("click", handleClick);
  container.addEventListener("input", handleInput);
  container.addEventListener("keydown", handleKeydown);

  return {
    getState: readState,
    setState: writeState,
    cancel: () => writeState(cancelDiffComment(readState())),
    destroy: () => {
      container.removeEventListener("click", handleClick);
      container.removeEventListener("input", handleInput);
      container.removeEventListener("keydown", handleKeydown);
    },
  };
}
