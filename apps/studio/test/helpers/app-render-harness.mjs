import * as workflowGateView from "../../src/workflow-gate-view.js";
import { steeringTarget, queueControlError, queueAfterSyncError, updateConversationSendButtons, createQueuedConversationMessage } from "../../src/conversation-queue-client.js";
import { renderScheduledTaskControl } from "../../src/schedule-manager-view.js";
import * as taskStatusVocabulary from "../../src/task-status-vocabulary.js";
import { conversationHandoff } from "../../src/conversation-handoff-model.js";
import * as taskIntelligence from "../../src/task-intelligence-model.js";
import { deriveTaskGuidance } from "../../src/task-guidance-model.js";
// Component-level render harness for apps/studio/src/app.js.
//
// app.js is a browser-only module (top-level DOM listeners, remote /node_modules
// imports), so it cannot be imported by node:test directly, and the project does
// not carry jsdom. The renderers we need to cover are pure HTML-string builders
// that close over module-scope `state` plus imported model helpers. This harness
// therefore:
//   1. indexes top-level `function` declarations in app.js with a small
//      tokenizer (string/template/comment aware),
//   2. extracts the transitive closure of the requested render functions,
//   3. evaluates them inside a vm context whose global is a Proxy that serves
//      the mocked `state`, real model-module imports, and stubs for heavy
//      browser-only collaborators.
//
// The result is the real render code executed against fixture state — no DOM,
// no new dependencies, and no edits to src/app.js.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import * as taskResultsView from "../../src/task-results-view.js";
import * as workflowReworkView from "../../src/workflow-rework-view.js";
import * as workflowSaveModel from "../../src/workflow-save-model.js";
import * as executionDeliverablesModel from "../../src/execution-deliverables-model.js";
import { renderResearchCoverage } from "../../src/research-evidence-view.js";
import { reconcileDelegatedTaskInventory } from "../../src/task-workspace-model.js";
import * as proposalModelChoiceModel from "../../src/proposal-model-choice-model.js";
import * as memoryWorkspaceView from "../../src/memory-workspace-view.js";
import * as memoryWorkspaceActions from "../../src/memory-workspace-actions.js";
import { renderAgentDefinitionEditor as renderAgentDefinitionEditorView } from "../../src/agent-editor-view.js";
import * as memorySettingsActions from "../../src/memory-settings-actions.js";
import { renderConversationWorkflowLinks, renderConversationWorkflowPicker, renderSessionWorkflowHistory } from "../../src/session-workflow-history.js";
import * as studioCodingToolbar from "../../src/studio-coding-toolbar.js";
import { renderImChannelsSettingsCard } from "../../src/im-settings-panel.js";
import { renderComputerUseSettingsCard } from "../../src/computer-use-settings-card.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const studioRoot = path.resolve(here, "..", "..");
const appJsPath = path.join(studioRoot, "src", "app.js");

export function readAppSource() {
  return readFileSync(appJsPath, "utf8");
}

export function readSource(relativePath) {
  return readFileSync(path.join(studioRoot, relativePath), "utf8");
}

// Finds the `{` that opens the function body, skipping the parameter list
// (default values may themselves contain braces, strings, and templates).
function findBodyBrace(source, startIndex) {
  // startIndex sits just after the parameter list's opening "(".
  let parens = 1;
  const stack = [{ mode: "code" }];
  let index = startIndex;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    const frame = stack[stack.length - 1];
    if (frame.mode === "line") {
      if (char === "\n") stack.pop();
      index += 1;
      continue;
    }
    if (frame.mode === "block") {
      if (char === "*" && next === "/") {
        stack.pop();
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    if (frame.mode === "sq" || frame.mode === "dq") {
      if (char === "\\") {
        index += 2;
        continue;
      }
      if ((frame.mode === "sq" && char === "'") || (frame.mode === "dq" && char === '"')) stack.pop();
      index += 1;
      continue;
    }
    if (frame.mode === "tpl") {
      if (char === "\\") {
        index += 2;
        continue;
      }
      if (char === "`") {
        stack.pop();
        index += 1;
        continue;
      }
      if (char === "$" && next === "{") {
        stack.push({ mode: "code" });
        parens += 1; // treat the expression brace like a paren we must close
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    if (char === "/" && next === "/") {
      stack.push({ mode: "line" });
      index += 2;
      continue;
    }
    if (char === "/" && next === "*") {
      stack.push({ mode: "block" });
      index += 2;
      continue;
    }
    if (char === "'") {
      stack.push({ mode: "sq" });
      index += 1;
      continue;
    }
    if (char === '"') {
      stack.push({ mode: "dq" });
      index += 1;
      continue;
    }
    if (char === "`") {
      stack.push({ mode: "tpl" });
      index += 1;
      continue;
    }
    if (char === "(" || char === "[") {
      parens += 1;
      index += 1;
      continue;
    }
    if (char === ")" || char === "]") {
      parens -= 1;
      index += 1;
      continue;
    }
    if (char === "{") {
      if (parens === 0 && stack.length === 1) return index;
      if (stack.length > 1 && frame.mode === "code") {
        // Closing a template ${ ... } expression inside the parameter list.
        stack.pop();
        parens -= 1;
        index += 1;
        continue;
      }
      parens += 1;
      index += 1;
      continue;
    }
    if (char === "}") {
      if (stack.length > 1 && frame.mode === "code") {
        stack.pop();
        parens -= 1;
        index += 1;
        continue;
      }
      parens -= 1;
      index += 1;
      continue;
    }
    index += 1;
  }
  throw new Error(`Could not locate a function body brace from index ${startIndex}.`);
}

// Finds the index just past the `}` that closes the `{` at openIndex.
// Skips line/block comments, single/double quoted strings, and template
// literals including nested ${ ... } expressions.
function findMatchingBrace(source, openIndex) {
  let depth = 0;
  const stack = [{ mode: "code", base: 0 }];
  let index = openIndex;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    const frame = stack[stack.length - 1];
    if (frame.mode === "line") {
      if (char === "\n") stack.pop();
      index += 1;
      continue;
    }
    if (frame.mode === "block") {
      if (char === "*" && next === "/") {
        stack.pop();
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    if (frame.mode === "sq" || frame.mode === "dq") {
      if (char === "\\") {
        index += 2;
        continue;
      }
      if ((frame.mode === "sq" && char === "'") || (frame.mode === "dq" && char === '"')) stack.pop();
      index += 1;
      continue;
    }
    if (frame.mode === "tpl") {
      if (char === "\\") {
        index += 2;
        continue;
      }
      if (char === "`") {
        stack.pop();
        index += 1;
        continue;
      }
      if (char === "$" && next === "{") {
        depth += 1;
        stack.push({ mode: "code", base: depth });
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    // code mode
    if (char === "/" && next === "/") {
      stack.push({ mode: "line" });
      index += 2;
      continue;
    }
    if (char === "/" && next === "*") {
      stack.push({ mode: "block" });
      index += 2;
      continue;
    }
    if (char === "'") {
      stack.push({ mode: "sq" });
      index += 1;
      continue;
    }
    if (char === '"') {
      stack.push({ mode: "dq" });
      index += 1;
      continue;
    }
    if (char === "`") {
      stack.push({ mode: "tpl" });
      index += 1;
      continue;
    }
    if (char === "{") {
      depth += 1;
      index += 1;
      continue;
    }
    if (char === "}") {
      if (stack.length > 1 && frame.mode === "code" && depth === frame.base) {
        // Closing a template ${ ... } expression: return to template mode.
        stack.pop();
        depth -= 1;
        index += 1;
        continue;
      }
      depth -= 1;
      index += 1;
      if (depth === 0 && stack.length === 1) return index;
      continue;
    }
    index += 1;
  }
  throw new Error(`Unbalanced braces scanning app.js from index ${openIndex}.`);
}

let cachedIndex = null;

// Map of name -> { name, start, end, source } for every top-level function
// declaration in app.js (declarations are formatted at column 0).
export function indexAppFunctions(source = readAppSource()) {
  // Browser workspace functions moved out of the shell; execute the same
  // function bodies with the existing browser and state fixture globals.
  source += "\n" + readSource("src/browser-workspace.js")
    .replace(/^export function createBrowserWorkspace[^\n]+\n/m, "")
    .replace(/^ {2}/gm, "");
  if (cachedIndex && source === cachedIndex.source) return cachedIndex.map;
  const map = new Map();
  const pattern = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm;
  let match;
  while ((match = pattern.exec(source))) {
    const name = match[1];
    if (!map.has(name)) {
      const brace = findBodyBrace(source, pattern.lastIndex);
      const end = findMatchingBrace(source, brace);
      map.set(name, { name, start: match.index, end, source: source.slice(match.index, end).replace(/^export\s+/, "") });
      // Skip the body so nested/template `function` text is never indexed.
      pattern.lastIndex = end;
    }
  }
  cachedIndex = { source, map };
  return map;
}

function referencedFunctions(body, index) {
  const found = new Set();
  for (const name of index.keys()) {
    // Callback dependencies passed to a view are references without a call.
    if (new RegExp(`\\b${name}\\b`).test(body)) found.add(name);
  }
  return found;
}

// Evaluates the transitive closure of the requested app.js functions.
//
// options.functions  — render functions to extract and return.
// options.exclude    — names NOT extracted even when referenced; they resolve
//                      from `globals` instead (use for heavy stubbed branches).
// options.globals    — model imports, browser stubs, and module consts.
// options.state      — the mocked module-scope `state` object.
export function createAppRenderHarness({ functions, exclude = [], globals = {}, state }) {
  globals = { renderScheduledTaskControl, scheduleActions: { sync() {}, reset() {} }, ...globals };
  const index = indexAppFunctions();
  const excluded = new Set(exclude);
  const wanted = [];
  const seen = new Set();
  const queue = [...functions];
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name) || excluded.has(name)) continue;
    seen.add(name);
    const entry = index.get(name);
    if (!entry) {
      throw new Error(`app.js top-level function not found: ${name} (is it imported? pass it via globals instead)`);
    }
    wanted.push(name);
    for (const dependency of referencedFunctions(entry.source, index)) {
      if (!seen.has(dependency) && !excluded.has(dependency)) queue.push(dependency);
    }
  }

  const code = wanted.map((name) => index.get(name).source).join("\n\n");
  const hostGlobal = globalThis;
  const target = { state, steeringTarget, queueControlError, queueAfterSyncError, updateConversationSendButtons, createQueuedConversationMessage, renderResearchCoverage, conversationHandoff, deriveTaskGuidance, ...taskIntelligence, ...taskStatusVocabulary, ...workflowGateView, ...taskResultsView, ...workflowReworkView, ...workflowSaveModel, ...executionDeliverablesModel, ...proposalModelChoiceModel, ...memoryWorkspaceView, ...memorySettingsActions,
    ...memoryWorkspaceActions, renderAgentDefinitionEditorView, reconcileDelegatedTaskInventory, renderConversationWorkflowLinks, renderConversationWorkflowPicker, renderSessionWorkflowHistory, ...studioCodingToolbar, renderImChannelsSettingsCard, renderComputerUseSettingsCard, codingToolbarState: studioCodingToolbar.createCodingToolbarState(), workspaceTerminalPanel: null, ...globals };
  const sandbox = new Proxy(target, {
    has: () => true,
    get(current, key) {
      if (key in current) return current[key];
      if (typeof key === "string" && key in hostGlobal) return hostGlobal[key];
      return undefined;
    },
    set(current, key, value) {
      current[key] = value;
      return true;
    },
  });
  vm.createContext(sandbox);
  let exported;
  try {
    exported = vm.runInContext(`${code}\n;({ ${wanted.join(", ")} });`, sandbox, { filename: "app-render-harness.js" });
  } catch (error) {
    throw new Error(`Failed to evaluate extracted app.js functions: ${error.message}`);
  }
  return { fns: exported, state, sandbox, extracted: wanted };
}

// Baseline mock of the module-scope `state` object the renderers read.
// Only the surfaces touched by the covered renderers are modelled.
export function createStudioState(overrides = {}) {
  const base = {
    ui: {
      conversationTurnExpanded: {},
      conversationStepExpanded: {},
      conversationActionExpanded: {},
      conversationActionDetailsExpanded: {},
      agentActivityExpanded: {},
      taskGuideGroupsExpanded: {},
      taskProgressExpanded: false,
      taskProgressTouched: false,
      taskContextExpanded: false,
      taskRailCollapsed: true,
      taskRailVisibilityTouched: false,
    },
    planner: {
      activeProposal: null,
      dagDraft: null,
      candidatePlan: null,
      intent: "",
    },
    templates: [],
    product: { autonomyMode: "assisted" },
    workspaceDetail: null,
    agentInspection: {
      sessionId: "",
      dagId: "",
      nodeId: "",
      tab: "conversation",
      status: "idle",
      error: "",
      requestId: 0,
      streamStatus: "idle",
      streamRunId: "",
      streamError: "",
    },
    selectedSessionId: "",
    conversationStream: null,
    memory: { contexts: { items: [] } },
    desktop: { available: false },
    browserPreview: {},
    actionLoading: {},
    proposalDispatching: false,
    planning: false,
  };
  const merged = { ...base, ...overrides };
  merged.ui = { ...base.ui, ...(overrides.ui || {}) };
  merged.planner = { ...base.planner, ...(overrides.planner || {}) };
  return merged;
}
