export const MAX_WORKSPACE_MENTION_QUERY_LENGTH = 160;
export const MAX_WORKSPACE_MENTION_RESULTS = 40;
export const MAX_WORKSPACE_MENTIONS = 16;
export const MAX_WORKSPACE_MENTION_TEXT_LENGTH = 12_000;
export const MAX_WORKSPACE_MENTION_INDEX_ENTRIES = 2_000;

function mentionError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Normalizes only a portable, non-empty path relative to the Workspace root. */
export function normalizeWorkspaceMentionPath(value) {
  if (typeof value !== "string" || !value || value.includes("\0")) {
    throw mentionError("workspace-mention-path-invalid", "Workspace file references must be non-empty relative paths.");
  }
  const normalized = value.replaceAll("\\", "/");
  if (
    normalized.startsWith("/") ||
    normalized.startsWith("//") ||
    /^[a-z]:/iu.test(normalized) ||
    normalized.split("/").some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw mentionError("workspace-mention-path-invalid", "Workspace file references must be safe relative paths.");
  }
  return normalized;
}

function workspaceFilePart(reference) {
  const relativePath = normalizeWorkspaceMentionPath(reference?.relativePath ?? reference);
  return Object.freeze({
    type: "workspace-file",
    relativePath,
    label: relativePath.split("/").at(-1),
  });
}

function textPart(value) {
  const text = String(value ?? "");
  if (text.length > MAX_WORKSPACE_MENTION_TEXT_LENGTH) {
    throw mentionError("workspace-mention-text-too-long", `Workspace mention text is limited to ${MAX_WORKSPACE_MENTION_TEXT_LENGTH} characters.`);
  }
  return Object.freeze({ type: "text", text });
}

function normalizedParts(parts) {
  const result = [];
  for (const part of Array.isArray(parts) ? parts : []) {
    if (part?.type === "text") {
      const normalized = textPart(part.text);
      if (normalized.text) result.push(normalized);
      continue;
    }
    if (part?.type === "workspace-file") result.push(workspaceFilePart(part));
    else throw mentionError("workspace-mention-part-invalid", "Workspace mention content contains an unsupported part.");
  }
  if (result.filter((part) => part.type === "workspace-file").length > MAX_WORKSPACE_MENTIONS) {
    throw mentionError("workspace-mention-limit", `A message can reference at most ${MAX_WORKSPACE_MENTIONS} Workspace files.`);
  }
  if (result.reduce((length, part) => length + (part.type === "text" ? part.text.length : 0), 0) > MAX_WORKSPACE_MENTION_TEXT_LENGTH) {
    throw mentionError("workspace-mention-text-too-long", `Workspace mention text is limited to ${MAX_WORKSPACE_MENTION_TEXT_LENGTH} characters.`);
  }
  return result;
}

/**
 * Composer data is intentionally structured: the renderer can make chips for
 * workspace-file parts, and submission never has to interpolate an @path into
 * user text.
 */
export function createWorkspaceMentionComposer(parts = []) {
  return Object.freeze({ parts: Object.freeze(normalizedParts(parts)) });
}

export function appendWorkspaceMentionText(composer, text) {
  const parts = normalizedParts(composer?.parts);
  const nextText = textPart(text);
  if (!nextText.text) return createWorkspaceMentionComposer(parts);
  const last = parts.at(-1);
  if (last?.type === "text") {
    parts[parts.length - 1] = textPart(`${last.text}${nextText.text}`);
  } else {
    parts.push(nextText);
  }
  return createWorkspaceMentionComposer(parts);
}

export function appendWorkspaceMention(composer, reference) {
  const parts = normalizedParts(composer?.parts);
  const next = workspaceFilePart(reference);
  if (parts.filter((part) => part.type === "workspace-file").some((part) => part.relativePath === next.relativePath)) {
    return createWorkspaceMentionComposer(parts);
  }
  parts.push(next);
  return createWorkspaceMentionComposer(parts);
}

export function removeWorkspaceMention(composer, relativePath) {
  const safePath = normalizeWorkspaceMentionPath(relativePath);
  return createWorkspaceMentionComposer(normalizedParts(composer?.parts).filter((part) => (
    part.type !== "workspace-file" || part.relativePath !== safePath
  )));
}

function safeIndexEntry(entry) {
  try {
    return workspaceFilePart(entry);
  } catch {
    return null;
  }
}

/** Filters a previously received local index only; it performs no IPC or Workspace search. */
export function filterWorkspaceMentionIndex(entries, query = "", { limit = MAX_WORKSPACE_MENTION_RESULTS } = {}) {
  const normalizedQuery = String(query ?? "").trim();
  if (normalizedQuery.length > MAX_WORKSPACE_MENTION_QUERY_LENGTH) {
    throw mentionError("workspace-mention-query-too-long", `Workspace file search is limited to ${MAX_WORKSPACE_MENTION_QUERY_LENGTH} characters.`);
  }
  const resultLimit = Math.max(1, Math.min(MAX_WORKSPACE_MENTION_RESULTS, Number(limit) || MAX_WORKSPACE_MENTION_RESULTS));
  const foldedQuery = normalizedQuery.toLocaleLowerCase();
  const unique = new Map();
  for (const entry of (Array.isArray(entries) ? entries : []).slice(0, MAX_WORKSPACE_MENTION_INDEX_ENTRIES)) {
    const safe = safeIndexEntry(entry);
    if (safe && !unique.has(safe.relativePath)) unique.set(safe.relativePath, safe);
  }
  return [...unique.values()]
    .filter((entry) => !foldedQuery || entry.relativePath.toLocaleLowerCase().includes(foldedQuery))
    .sort((left, right) => left.relativePath.localeCompare(right.relativePath, undefined, { sensitivity: "base" }))
    .slice(0, resultLimit)
    .map((entry) => ({ ...entry }));
}

/** Produces an IPC/API-safe payload with relative paths only. */
export function serializeWorkspaceMentionComposer(composer) {
  const parts = normalizedParts(composer?.parts);
  return Object.freeze({
    parts: Object.freeze(parts.map((part) => part.type === "text" ? { ...part } : { ...part })),
    workspaceFiles: Object.freeze(parts
      .filter((part) => part.type === "workspace-file")
      .map((part) => part.relativePath)),
  });
}
