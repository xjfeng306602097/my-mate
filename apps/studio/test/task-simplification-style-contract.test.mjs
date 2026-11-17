import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

test("Task activity stays an on-demand drawer and does not duplicate the conversation", () => {
  assert.match(styles, /\.task-workspace-rail\s*\{[\s\S]*?position:\s*absolute;[\s\S]*?inset:\s*8px 8px 8px auto;/u);
  assert.match(styles, /\.task-conversation-center \.task-activity-panel\s*\{\s*display:\s*none;\s*\}/u);
  assert.match(styles, /@media \(max-width:\s*700px\)\s*\{[\s\S]*?\.task-workspace-rail\s*\{[\s\S]*?inset:\s*0;[\s\S]*?width:\s*100%;/u);
});

test("conversation execution is a compact, scrollable summary", () => {
  assert.match(styles, /\.conversation-execution-cards\s*\{[\s\S]*?border-width:\s*1px 0;[\s\S]*?background:\s*transparent;/u);
  assert.match(styles, /\.conversation-execution-card-list\s*\{[\s\S]*?grid-auto-flow:\s*column;[\s\S]*?overflow-x:\s*auto;/u);
  assert.match(styles, /\.conversation-execution-card-copy small,\s*\.conversation-execution-card-open\s*\{\s*display:\s*none;\s*\}/u);
});

test("composer lays out Model and DAG execution as flat controls", () => {
  assert.match(styles, /\.task-chat-context-controls\s*\{[\s\S]*?display:\s*flex;[\s\S]*?gap:\s*6px;/u);
  assert.match(styles, /\.task-chat-model-label\s*\{[\s\S]*?font-weight:\s*700;/u);
  assert.match(styles, /\.task-execution-options-label\s*\{[\s\S]*?font-weight:\s*700;/u);
  assert.doesNotMatch(styles, /\.task-composer-settings/u);
});

test("retired Processes view has no dedicated styling contract", () => {
  assert.doesNotMatch(styles, /data-workspace-view\s*=\s*["']processes["']/u);
  assert.doesNotMatch(styles, /\.task-workbench-processes\s*\{/u);
});
