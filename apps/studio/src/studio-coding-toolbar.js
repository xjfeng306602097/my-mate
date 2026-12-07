import {
  buildWorktreePromptDirective,
  normalizeWorktreeState,
  renderWorktreeSessionBadge,
  renderWorktreeToggleControl,
} from "./worktree-session-model.js";

const WORKTREE_DIRECTIVE_HEADER = "[Git Worktree Isolation]";

const TERMINAL_TOGGLE_SELECTORS = ['[data-action="toggle-workspace-terminal"]'];
const WORKTREE_ENABLED_SELECTORS = [
  '[data-field="worktree.enabled"]',
  '[data-action="toggle-worktree-isolation"]',
  'input[name="worktree_isolated"]',
];
const WORKTREE_BASE_BRANCH_SELECTORS = [
  '[data-field="worktree.baseBranch"]',
  '[data-action="worktree-branch-draft"]',
  'input[name="worktree_base_ref"]',
];

function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function normalizeToolbarState(toolbarState) {
  return {
    worktreeEnabled: Boolean(toolbarState?.worktreeEnabled),
    worktreeBaseBranch: typeof toolbarState?.worktreeBaseBranch === "string"
      ? toolbarState.worktreeBaseBranch
      : "",
  };
}

function annotateWorktreeToggleControl(markup) {
  return String(markup ?? "")
    .replace(
      'name="worktree_isolated" data-action="toggle-worktree-isolation"',
      'name="worktree_isolated" data-action="toggle-worktree-isolation" data-field="worktree.enabled"',
    )
    .replace(
      'name="worktree_base_ref" data-action="worktree-branch-draft"',
      'name="worktree_base_ref" data-action="worktree-branch-draft" data-field="worktree.baseBranch"',
    );
}

function readTargetAttr(target, attrName) {
  if (!target || typeof target !== "object") return null;
  if (typeof target.getAttribute === "function") {
    const attrValue = target.getAttribute(attrName);
    if (attrValue != null) return attrValue;
  }
  if (attrName.startsWith("data-") && target.dataset && typeof target.dataset === "object") {
    const datasetKey = attrName
      .slice(5)
      .replace(/-([a-z])/gu, (_, ch) => ch.toUpperCase());
    if (target.dataset[datasetKey] != null) return String(target.dataset[datasetKey]);
  }
  if (attrName === "name" && typeof target.name === "string") {
    return target.name;
  }
  return null;
}

function matchesTarget(target, selectors, attrPairs) {
  if (!target || typeof target !== "object") return false;
  if (typeof target.matches === "function") {
    for (const selector of selectors) {
      try {
        if (target.matches(selector)) return true;
      } catch {
        // Fall through to attribute inspection for minimal test doubles.
      }
    }
  }
  for (const [attrName, expectedValue] of attrPairs) {
    if (readTargetAttr(target, attrName) === expectedValue) return true;
  }
  return false;
}

function findTerminalToggleButton(target) {
  if (!target || typeof target !== "object") return null;
  if (typeof target.closest === "function") {
    try {
      const matched = target.closest('[data-action="toggle-workspace-terminal"]');
      if (matched) return matched;
    } catch {
      // Fall back to direct target inspection.
    }
  }
  return matchesTarget(target, TERMINAL_TOGGLE_SELECTORS, [["data-action", "toggle-workspace-terminal"]])
    ? target
    : null;
}

function isWorktreeEnabledInput(target) {
  return matchesTarget(target, WORKTREE_ENABLED_SELECTORS, [
    ["data-field", "worktree.enabled"],
    ["data-action", "toggle-worktree-isolation"],
    ["name", "worktree_isolated"],
  ]);
}

function isWorktreeBaseBranchInput(target) {
  return matchesTarget(target, WORKTREE_BASE_BRANCH_SELECTORS, [
    ["data-field", "worktree.baseBranch"],
    ["data-action", "worktree-branch-draft"],
    ["name", "worktree_base_ref"],
  ]);
}

/**
 * Creates the default UI state for the Studio Coding Toolbar.
 */
export function createCodingToolbarState(initial = {}) {
  return normalizeToolbarState(initial);
}

/**
 * Renders the compact Studio Coding Strip containing the Workspace Terminal
 * toggle button and either the active Git Worktree session badge or the
 * isolated Git Worktree toggle control for the next coding turn.
 */
export function renderTaskWorkspaceCodingStrip({
  session,
  toolbarState,
  terminalOpen = false,
  escapeHtml = defaultEscapeHtml,
} = {}) {
  const esc = typeof escapeHtml === "function" ? escapeHtml : defaultEscapeHtml;
  const state = normalizeToolbarState(toolbarState);
  const isTerminalOpen = Boolean(terminalOpen);
  const terminalLabel = isTerminalOpen ? "Hide terminal" : "Terminal";
  const terminalTitle = isTerminalOpen ? "Hide workspace terminal" : "Open workspace terminal";

  const worktree = normalizeWorktreeState(session) || normalizeWorktreeState(session?.session);
  const worktreeMarkup = worktree
    ? renderWorktreeSessionBadge(worktree, esc)
    : annotateWorktreeToggleControl(
        renderWorktreeToggleControl(state.worktreeEnabled, state.worktreeBaseBranch, esc),
      );

  return (
    `<div class="studio-coding-strip" data-studio-coding-strip="true" role="toolbar" aria-label="Coding workspace tools">` +
    `<button type="button" class="secondary studio-coding-terminal-btn${isTerminalOpen ? " is-active" : ""}" data-action="toggle-workspace-terminal" aria-pressed="${isTerminalOpen ? "true" : "false"}" title="${esc(terminalTitle)}">` +
    `<span class="studio-coding-terminal-icon" aria-hidden="true">&gt;_</span>` +
    `<span>${esc(terminalLabel)}</span>` +
    `</button>` +
    `<span class="studio-coding-strip-divider" aria-hidden="true"></span>` +
    `<div class="studio-coding-worktree-slot">${worktreeMarkup}</div>` +
    `</div>`
  );
}

/**
 * Appends a Git Worktree isolation directive to an outgoing user message when
 * isolated worktree mode is enabled in the coding toolbar. Idempotent when the
 * directive is already present.
 */
export function decorateMessageWithWorktreeDirective(message, toolbarState) {
  if (typeof message !== "string") return "";
  if (!message.trim()) return message;
  if (!toolbarState?.worktreeEnabled) return message;

  const baseRef = typeof toolbarState.worktreeBaseBranch === "string"
    ? toolbarState.worktreeBaseBranch.trim()
    : "";
  const directive = buildWorktreePromptDirective({
    enabled: true,
    ...(baseRef ? { base_ref: baseRef } : {}),
  });
  if (!directive) return message;

  if (message.includes(directive) || message.includes(WORKTREE_DIRECTIVE_HEADER)) {
    return message;
  }

  return `${message.trimEnd()}\n\n${directive}`;
}

/**
 * Installs delegated DOM event handlers for the Studio Coding Toolbar:
 * - click on `data-action="toggle-workspace-terminal"`
 * - change on `data-field="worktree.enabled"` (checkbox)
 * - input / change on `data-field="worktree.baseBranch"` (base branch input)
 */
export function installStudioCodingToolbar({
  container,
  getState,
  setState,
  onToggleTerminal,
  onChange,
} = {}) {
  let internalState = createCodingToolbarState();
  let destroyed = false;

  const readState = () => {
    const candidate = typeof getState === "function" ? getState() : internalState;
    return normalizeToolbarState(candidate);
  };

  const commitState = (next, notifyChange) => {
    const normalized = normalizeToolbarState(next);
    internalState = normalized;
    if (typeof setState === "function") setState(normalized);
    if (notifyChange && typeof onChange === "function") onChange(normalized);
    return normalized;
  };

  if (!container || typeof container.addEventListener !== "function") {
    return {
      getState: readState,
      setState: (next) => commitState(next, true),
      destroy: () => {
        destroyed = true;
      },
    };
  }

  const handleClick = (event) => {
    if (destroyed) return;
    const toggleBtn = findTerminalToggleButton(event?.target);
    if (!toggleBtn || toggleBtn.disabled) return;
    if (typeof onToggleTerminal === "function") {
      onToggleTerminal(event);
    }
  };

  const handleChange = (event) => {
    if (destroyed) return;
    const target = event?.target;
    if (isWorktreeEnabledInput(target)) {
      const current = readState();
      commitState({ ...current, worktreeEnabled: Boolean(target.checked) }, true);
      return;
    }
    if (isWorktreeBaseBranchInput(target)) {
      const current = readState();
      const nextBranch = String(target.value ?? "");
      commitState(
        { ...current, worktreeBaseBranch: nextBranch },
        nextBranch !== current.worktreeBaseBranch,
      );
    }
  };

  const handleInput = (event) => {
    if (destroyed) return;
    const target = event?.target;
    if (!isWorktreeBaseBranchInput(target)) return;
    const current = readState();
    commitState({ ...current, worktreeBaseBranch: String(target.value ?? "") }, false);
  };

  container.addEventListener("click", handleClick);
  container.addEventListener("change", handleChange);
  container.addEventListener("input", handleInput);

  return {
    getState: readState,
    setState: (next) => commitState(next, true),
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      container.removeEventListener?.("click", handleClick);
      container.removeEventListener?.("change", handleChange);
      container.removeEventListener?.("input", handleInput);
    },
  };
}
