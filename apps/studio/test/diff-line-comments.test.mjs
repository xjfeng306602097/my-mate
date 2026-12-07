import assert from "node:assert/strict";
import test from "node:test";

import {
  cancelDiffComment,
  createDiffCommentState,
  extractDiffSnippet,
  formatDiffReviewFeedback,
  installDiffLineCommentHandlers,
  renderInlineDiffCommentBox,
  selectDiffCommentLine,
  submitDiffComment,
  updateDiffCommentDraft,
} from "../src/diff-line-comments.js";
import { createWorkspaceReviewView } from "../src/workspace-review-view.js";

const sampleLines = [
  { kind: "context", old_line: 40, new_line: 40, text: "export function compute(x) {" },
  { kind: "deleted", old_line: 41, new_line: null, text: "  return x + 1;" },
  { kind: "added", old_line: null, new_line: 41, text: "  if (!Number.isFinite(x)) throw new Error('invalid');" },
  { kind: "added", old_line: null, new_line: 42, text: "  return x * 2;" },
  { kind: "skip", old_line: null, new_line: null, text: "10 unchanged lines" },
  { kind: "context", old_line: 53, new_line: 54, text: "}" },
];

test("single-click selects a diff line, ignores skip lines, and Shift+click extends ranges in both directions", () => {
  let state = createDiffCommentState();
  assert.deepEqual(state, { active: null, submitted: [] });

  // Skip lines are ignored
  assert.equal(
    selectDiffCommentLine(state, { filePath: "src/foo.ts", index: 4, line: sampleLines[4], shiftKey: false }),
    state,
  );

  // Single click on added line index 2 (new_line 41)
  state = selectDiffCommentLine(state, { filePath: "src/foo.ts", index: 2, line: sampleLines[2], shiftKey: false });
  assert.deepEqual(state.active, {
    filePath: "src/foo.ts",
    startIndex: 2,
    endIndex: 2,
    side: "new",
    startLine: 41,
    endLine: 41,
    draft: "",
  });

  // Preserve draft while extending downward with Shift+click
  state = updateDiffCommentDraft(state, "Check overflow here");
  state = selectDiffCommentLine(state, { filePath: "src/foo.ts", index: 3, line: sampleLines[3], shiftKey: true });
  assert.equal(state.active.startIndex, 2);
  assert.equal(state.active.endIndex, 3);
  assert.equal(state.active.startLine, 41);
  assert.equal(state.active.endLine, 42);
  assert.equal(state.active.draft, "Check overflow here");

  // Extend upward with Shift+click swaps start/end automatically
  state = selectDiffCommentLine(state, { filePath: "src/foo.ts", index: 0, line: sampleLines[0], shiftKey: true });
  assert.equal(state.active.startIndex, 0);
  assert.equal(state.active.endIndex, 3);
  assert.equal(state.active.startLine, 40);
  assert.equal(state.active.endLine, 42);
  assert.equal(state.active.draft, "Check overflow here");

  // Shift+click in a different file starts a fresh selection in that file
  state = selectDiffCommentLine(state, {
    filePath: "src/bar.ts",
    index: 1,
    line: { kind: "deleted", old_line: 12, new_line: null, text: "old" },
    shiftKey: true,
  });
  assert.equal(state.active.filePath, "src/bar.ts");
  assert.equal(state.active.startIndex, 1);
  assert.equal(state.active.endIndex, 1);
  assert.equal(state.active.side, "old");
  assert.equal(state.active.startLine, 12);
  assert.equal(state.active.draft, "");

  // Cancel clears active without losing submitted items
  const cancelled = cancelDiffComment({ ...state, submitted: [{ filePath: "a.ts" }] });
  assert.equal(cancelled.active, null);
  assert.equal(cancelled.submitted.length, 1);
});

test("extractDiffSnippet formats markers with line numbers and bounds excerpts to 30 lines", () => {
  const snippet = extractDiffSnippet(sampleLines, 0, 3);
  assert.equal(
    snippet,
    [
      "  L40: export function compute(x) {",
      "- L41:   return x + 1;",
      "+ L41:   if (!Number.isFinite(x)) throw new Error('invalid');",
      "+ L42:   return x * 2;",
    ].join("\n"),
  );

  // Handles reversed indices
  assert.equal(extractDiffSnippet(sampleLines, 3, 2), [
    "+ L41:   if (!Number.isFinite(x)) throw new Error('invalid');",
    "+ L42:   return x * 2;",
  ].join("\n"));

  // Caps at 30 lines max
  const manyLines = Array.from({ length: 45 }, (_, idx) => ({
    kind: "added",
    old_line: null,
    new_line: idx + 1,
    text: `const line${idx + 1} = ${idx + 1};`,
  }));
  const bounded = extractDiffSnippet(manyLines, 0, 44);
  const rows = bounded.split("\n");
  assert.equal(rows.length, 30);
  assert.match(rows.at(-1), /16 more lines omitted/);
});

test("formatDiffReviewFeedback produces structured Markdown feedback for single and multi-line selections", () => {
  const multi = formatDiffReviewFeedback({
    filePath: "src/foo.ts",
    startLine: 42,
    endLine: 46,
    snippet: "+ L42: return x * 2;",
    comment: "Please preserve the old behavior when x === 0.",
  });
  assert.equal(
    multi,
    "Review feedback on `src/foo.ts` (L42-L46):\n```diff\n+ L42: return x * 2;\n```\n\nPlease preserve the old behavior when x === 0.",
  );

  const single = formatDiffReviewFeedback({
    filePath: "src/foo.ts",
    startLine: 42,
    endLine: 42,
    snippet: "+ L42: return x * 2;",
    comment: "Add unit test.",
  });
  assert.match(single, /^Review feedback on `src\/foo\.ts` \(L42\):/);
});

test("renderInlineDiffCommentBox escapes untrusted content and exposes expected actions", () => {
  const html = renderInlineDiffCommentBox({
    filePath: "src/<script>alert(1)</script>.ts",
    startIndex: 1,
    endIndex: 2,
    startLine: 10,
    endLine: 12,
    draft: "</textarea><img src=x onerror=alert(1)>",
  });
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<img "));
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /data-action="submit-diff-line-comment"/);
  assert.match(html, /data-action="cancel-diff-line-comment"/);
  assert.match(html, /L10-L12/);
});

test("renderWorkspaceDiff stays backwards compatible and renders line triggers, selection highlights, and inline comment box", () => {
  const view = createWorkspaceReviewView();
  const change = {
    relative_path: "src/foo.ts",
    kind: "modified",
    diff: { status: "available", lines: sampleLines },
  };

  // Backwards-compatible call with omitted commentState
  const plainHtml = view.renderWorkspaceDiff(change);
  assert.match(plainHtml, /data-diff-line-index="0"/);
  assert.match(plainHtml, /data-diff-file="src\/foo\.ts"/);
  assert.match(plainHtml, /data-diff-old-line="41"/);
  assert.match(plainHtml, /data-diff-new-line="42"/);
  assert.match(plainHtml, /data-diff-kind="added"/);
  assert.match(plainHtml, /data-action="select-diff-line"/);
  assert.ok(!plainHtml.includes("workspace-diff-comment-box"));
  assert.ok(!plainHtml.includes("is-comment-selected"));

  // Skip line must not contain a comment trigger button
  const skipLineMatch = plainHtml.match(/<div class="workspace-diff-line is-skip"[\s\S]*?<\/div>/);
  assert.ok(skipLineMatch);
  assert.ok(!skipLineMatch[0].includes('data-action="select-diff-line"'));

  // Active comment on lines [1..3] highlights those lines and renders comment box right after index 3
  let commentState = createDiffCommentState();
  commentState = selectDiffCommentLine(commentState, { filePath: "src/foo.ts", index: 1, line: sampleLines[1] });
  commentState = selectDiffCommentLine(commentState, { filePath: "src/foo.ts", index: 3, line: sampleLines[3], shiftKey: true });
  commentState = updateDiffCommentDraft(commentState, "Rename compute to doubleValue");

  const activeHtml = view.renderWorkspaceDiff(change, null, commentState);
  assert.equal((activeHtml.match(/is-comment-selected/g) || []).length, 3);
  assert.match(activeHtml, /workspace-diff-comment-box/);
  assert.match(activeHtml, /Rename compute to doubleValue/);
  const endRowPos = activeHtml.indexOf('data-diff-line-index="3"');
  const boxPos = activeHtml.indexOf("workspace-diff-comment-box");
  const nextRowPos = activeHtml.indexOf('data-diff-line-index="4"');
  assert.ok(endRowPos < boxPos && boxPos < nextRowPos, "comment box should render directly beneath endIndex");

  // Active comment for a different file does not render on this file
  const otherFileState = selectDiffCommentLine(createDiffCommentState(), {
    filePath: "src/other.ts",
    index: 0,
    line: sampleLines[0],
  });
  const otherHtml = view.renderWorkspaceDiff(change, null, otherFileState);
  assert.ok(!otherHtml.includes("workspace-diff-comment-box"));
  assert.ok(!otherHtml.includes("is-comment-selected"));
});

test("installDiffLineCommentHandlers wires click, shift-click, draft input, cancel, and submit feedback", () => {
  const listeners = new Map();
  let textareaValue = "";
  const container = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    querySelector(selector) {
      if (selector === "[data-diff-comment-draft]") {
        return { value: textareaValue, focus() {} };
      }
      return null;
    },
  };

  const makeRowTarget = (attrs, action) => {
    const row = {
      getAttribute: (name) => attrs[name] ?? null,
      closest: (sel) => (sel === "[data-diff-line-index]" ? row : null),
    };
    const btn = {
      closest: (sel) => {
        if (sel === `[data-action="${action}"]`) return btn;
        if (sel === "[data-diff-line-index]") return row;
        return null;
      },
    };
    return btn;
  };

  const submittedFeedback = [];
  const changes = [];
  const controller = installDiffLineCommentHandlers({
    container,
    getDiffLines: () => sampleLines,
    onChange: (next) => changes.push(next),
    onSubmitFeedback: (feedback, entry) => submittedFeedback.push({ feedback, entry }),
  });

  // Click line index 2
  listeners.get("click")({
    shiftKey: false,
    target: makeRowTarget({
      "data-diff-line-index": "2",
      "data-diff-file": "src/foo.ts",
      "data-diff-kind": "added",
      "data-diff-old-line": "",
      "data-diff-new-line": "41",
    }, "select-diff-line"),
  });
  assert.equal(controller.getState().active.startIndex, 2);

  // Shift+click line index 3
  listeners.get("click")({
    shiftKey: true,
    target: makeRowTarget({
      "data-diff-line-index": "3",
      "data-diff-file": "src/foo.ts",
      "data-diff-kind": "added",
      "data-diff-old-line": "",
      "data-diff-new-line": "42",
    }, "select-diff-line"),
  });
  assert.equal(controller.getState().active.endIndex, 3);

  // Type draft
  textareaValue = "Guard against NaN inputs too.";
  listeners.get("input")({
    target: {
      value: textareaValue,
      matches: (sel) => sel === "[data-diff-comment-draft]",
    },
  });
  assert.equal(controller.getState().active.draft, textareaValue);

  // Submit
  listeners.get("click")({
    target: { closest: (sel) => (sel === '[data-action="submit-diff-line-comment"]' ? {} : null) },
  });
  assert.equal(submittedFeedback.length, 1);
  assert.match(submittedFeedback[0].feedback, /Review feedback on `src\/foo\.ts` \(L41-L42\):/);
  assert.match(submittedFeedback[0].feedback, /Guard against NaN inputs too\./);
  assert.equal(controller.getState().active, null);
  assert.equal(controller.getState().submitted.length, 1);

  // Verify submitDiffComment helper rejects blank draft
  const withBlank = selectDiffCommentLine(createDiffCommentState(), {
    filePath: "src/foo.ts",
    index: 0,
    line: sampleLines[0],
  });
  assert.equal(submitDiffComment(withBlank, sampleLines).feedback, null);

  controller.destroy();
  assert.equal(listeners.size, 0);
});
