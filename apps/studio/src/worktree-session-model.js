function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function cleanString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function sanitizeDirectiveField(value) {
  return cleanString(value).replace(/[\r\n\u0000-\u001f]+/gu, " ").trim();
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function extractRawWorktreeCandidate(sessionOrMetadata) {
  if (!isPlainObject(sessionOrMetadata)) return null;
  const meta = isPlainObject(sessionOrMetadata.metadata) ? sessionOrMetadata.metadata : null;
  const nestedCandidates = [
    meta?.worktree,
    meta?.git_worktree,
    meta?.worktree_binding,
    sessionOrMetadata.worktree,
    sessionOrMetadata.git_worktree,
    sessionOrMetadata.worktree_binding,
  ];
  for (const candidate of nestedCandidates) {
    if (isPlainObject(candidate)) return candidate;
  }
  const directKeys = [
    "worktree_path",
    "worktreePath",
    "branch",
    "base_ref",
    "baseRef",
    "enabled",
    "isolated",
    "repo_root",
    "repoRoot",
  ];
  if (directKeys.some((key) => key in sessionOrMetadata)) {
    return sessionOrMetadata;
  }
  return null;
}

/**
 * Normalizes a Session record, Session metadata object, or worktree binding
 * into a predictable UI model, or returns `null` when worktree isolation is off.
 */
export function normalizeWorktreeState(sessionOrMetadata) {
  const raw = extractRawWorktreeCandidate(sessionOrMetadata);
  if (!raw) return null;

  const worktreePath = cleanString(raw.worktree_path ?? raw.worktreePath);
  const branch = cleanString(raw.branch);
  const explicitEnabled = typeof raw.enabled === "boolean"
    ? raw.enabled
    : typeof raw.isolated === "boolean"
      ? raw.isolated
      : null;

  const hasActiveBinding = Boolean(worktreePath || branch);
  if (explicitEnabled === false && !hasActiveBinding) return null;
  if (!hasActiveBinding && explicitEnabled !== true) return null;

  const changedFiles = Array.isArray(raw.changed_files)
    ? raw.changed_files
    : Array.isArray(raw.changedFiles)
      ? raw.changedFiles
      : [];
  const rawCount = raw.changed_count ?? raw.changedCount;
  const changedCount = Number.isInteger(rawCount) && rawCount >= 0 ? rawCount : changedFiles.length;
  const dirty = typeof raw.dirty === "boolean" ? raw.dirty : changedCount > 0;
  const baseRef = cleanString(raw.base_ref ?? raw.baseRef) || "HEAD";
  const nodeId = cleanString(raw.node_id ?? raw.nodeId) || null;
  const createdAt = cleanString(raw.created_at ?? raw.createdAt) || null;
  const sessionId = cleanString(
    raw.session_id ?? raw.sessionId ?? sessionOrMetadata?.session_id ?? sessionOrMetadata?.id,
  );
  const repoRoot = cleanString(raw.repo_root ?? raw.repoRoot);
  const head = cleanString(raw.head);

  return {
    active: hasActiveBinding,
    isolated: true,
    session_id: sessionId,
    repo_root: repoRoot,
    worktree_path: worktreePath,
    branch,
    base_ref: baseRef,
    head,
    node_id: nodeId,
    created_at: createdAt,
    dirty,
    changed_count: changedCount,
    managed: raw.managed !== false,
  };
}

/**
 * Formats a concise prompt isolation directive when a session or DAG node runs
 * in isolated Git worktree mode. Returns `""` when isolation is inactive.
 */
export function buildWorktreePromptDirective(worktree) {
  const state = normalizeWorktreeState(worktree);
  if (!state || !state.isolated) return "";

  const branch = sanitizeDirectiveField(state.branch);
  const baseRef = sanitizeDirectiveField(state.base_ref) || "HEAD";
  const worktreePath = sanitizeDirectiveField(state.worktree_path);
  const nodeId = sanitizeDirectiveField(state.node_id);

  if (state.active) {
    const details = [
      branch ? `Branch: ${branch}` : "",
      `Base ref: ${baseRef}`,
      worktreePath ? `Worktree path: ${worktreePath}` : "",
      nodeId ? `DAG node: ${nodeId}` : "",
    ].filter(Boolean);
    return [
      "[Git Worktree Isolation]",
      ...details,
      "Keep all edits, builds, and commits confined to this isolated worktree so the main repository checkout remains clean.",
    ].join("\n");
  }

  const lines = [
    "[Git Worktree Isolation]",
    `Mode: isolated worktree requested (base ref: ${baseRef})`,
    ...(nodeId ? [`DAG node: ${nodeId}`] : []),
    "Create and use an isolated Git worktree via workspace_git_worktree before modifying repository files so the main checkout remains untouched.",
  ];
  return lines.join("\n");
}

/**
 * Renders a compact Studio session header badge showing the worktree branch,
 * isolation/dirty status, and inspect/remove action hooks.
 */
export function renderWorktreeSessionBadge(worktree, escapeHtml = defaultEscapeHtml) {
  const state = normalizeWorktreeState(worktree);
  if (!state || (!state.active && !state.isolated)) return "";

  const esc = typeof escapeHtml === "function" ? escapeHtml : defaultEscapeHtml;
  const tone = state.dirty ? "warn" : state.active ? "success" : "neutral";
  const statusLabel = state.dirty
    ? state.changed_count > 0
      ? `Isolated · ${state.changed_count} changed`
      : "Isolated · dirty"
    : state.active
      ? "Isolated"
      : "Worktree pending";
  const branchLabel = state.branch || state.base_ref || "HEAD";
  const titleAttr = state.worktree_path ? ` title="${esc(state.worktree_path)}"` : "";
  const nodeChip = state.node_id
    ? `<span class="badge neutral worktree-node-chip">${esc(`node: ${state.node_id}`)}</span>`
    : "";
  const actions = state.worktree_path
    ? `<span class="worktree-badge-actions">` +
      `<button type="button" class="secondary worktree-badge-action" data-action="inspect-worktree" data-worktree-path="${esc(state.worktree_path)}" data-worktree-branch="${esc(state.branch)}">Inspect</button>` +
      `<button type="button" class="secondary worktree-badge-action" data-action="remove-worktree" data-worktree-path="${esc(state.worktree_path)}" data-worktree-branch="${esc(state.branch)}" data-worktree-dirty="${state.dirty ? "true" : "false"}">Remove</button>` +
      `</span>`
    : "";

  return (
    `<div class="worktree-session-badge" data-worktree-isolated="true" data-worktree-active="${state.active ? "true" : "false"}"${titleAttr}>` +
    `<span class="badge ${tone} worktree-status-pill">${esc(statusLabel)}</span>` +
    `<code class="worktree-branch-label">${esc(branchLabel)}</code>` +
    nodeChip +
    actions +
    `</div>`
  );
}

/**
 * Renders a compact checkbox + optional base branch input for starting new
 * tasks in isolated Git worktree mode.
 */
export function renderWorktreeToggleControl(enabled, branchDraft = "", escapeHtml = defaultEscapeHtml) {
  const esc = typeof escapeHtml === "function" ? escapeHtml : defaultEscapeHtml;
  const isEnabled = Boolean(enabled);
  const draft = cleanString(branchDraft);
  const disabledAttr = isEnabled ? "" : ' disabled aria-disabled="true"';

  return (
    `<div class="worktree-toggle-control" data-worktree-enabled="${isEnabled ? "true" : "false"}">` +
    `<label class="worktree-toggle-label">` +
    `<input type="checkbox" name="worktree_isolated" data-action="toggle-worktree-isolation"${isEnabled ? " checked" : ""} />` +
    `<span>Isolate in Git worktree</span>` +
    `</label>` +
    `<label class="worktree-branch-field${isEnabled ? "" : " is-disabled"}">` +
    `<span class="sr-only">Base branch or ref</span>` +
    `<input type="text" name="worktree_base_ref" data-action="worktree-branch-draft" value="${esc(draft)}" placeholder="Base branch (default: HEAD)"${disabledAttr} />` +
    `</label>` +
    `</div>`
  );
}
