// Lightweight, zero-dependency syntax highlighter and side-by-side Split Diff
// row builder for Studio's Workspace Diff Review (P2).
// Always escapes raw text safely so untrusted workspace code can never inject HTML.

export const DIFF_VIEW_MODE_STORAGE_KEY = "my-mate.diff-view-mode";
export const DIFF_WRAP_STORAGE_KEY = "my-mate.diff-wrap";

const MAX_HIGHLIGHT_LINE_LENGTH = 500;

function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const JS_KEYWORDS = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue",
  "debugger", "default", "delete", "do", "else", "enum", "export", "extends",
  "false", "finally", "for", "from", "function", "if", "implements", "import",
  "in", "instanceof", "interface", "let", "new", "null", "of", "package",
  "private", "protected", "public", "readonly", "return", "satisfies", "static",
  "super", "switch", "this", "throw", "true", "try", "type", "typeof",
  "undefined", "var", "void", "while", "with", "yield",
]);

const PY_KEYWORDS = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break",
  "class", "continue", "def", "del", "elif", "else", "except", "finally", "for",
  "from", "global", "if", "import", "in", "is", "lambda", "match", "nonlocal",
  "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
]);

const RUST_GO_C_KEYWORDS = new Set([
  "as", "async", "await", "bool", "break", "case", "chan", "char", "const",
  "continue", "default", "defer", "do", "double", "else", "enum", "extern",
  "fallthrough", "false", "float", "fn", "for", "func", "go", "goto", "if",
  "impl", "import", "in", "int", "interface", "let", "long", "loop", "map",
  "match", "mod", "mut", "nil", "null", "package", "pub", "range", "ref",
  "return", "select", "self", "short", "signed", "sizeof", "static", "struct",
  "switch", "trait", "true", "type", "typedef", "union", "unsigned", "unsafe",
  "use", "var", "void", "volatile", "where", "while",
]);

const SQL_KEYWORDS = new Set([
  "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET",
  "DELETE", "CREATE", "TABLE", "INDEX", "DROP", "ALTER", "JOIN", "LEFT",
  "RIGHT", "INNER", "OUTER", "ON", "GROUP", "BY", "ORDER", "LIMIT", "OFFSET",
  "AND", "OR", "NOT", "NULL", "AS", "PRIMARY", "KEY", "UNIQUE", "TEXT",
  "INTEGER", "REAL", "BLOB", "BEGIN", "COMMIT", "ROLLBACK", "PRAGMA",
]);

const SHELL_KEYWORDS = new Set([
  "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while",
  "until", "case", "esac", "function", "return", "local", "export", "set",
  "unset", "exit", "true", "false", "param", "foreach", "switch", "try", "catch",
]);

export function detectDiffLanguage(filePath = "") {
  const lower = String(filePath || "").toLowerCase();
  const ext = lower.includes(".") ? lower.slice(lower.lastIndexOf(".")) : "";
  if ([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx"].includes(ext)) return "js";
  if ([".py", ".pyw"].includes(ext)) return "python";
  if ([".json", ".jsonc"].includes(ext)) return "json";
  if ([".css", ".scss", ".less"].includes(ext)) return "css";
  if ([".html", ".htm", ".xml", ".svg"].includes(ext)) return "html";
  if ([".sh", ".bash", ".zsh", ".ps1", ".psm1"].includes(ext)) return "shell";
  if ([".yml", ".yaml", ".toml"].includes(ext)) return "yaml";
  if ([".sql"].includes(ext)) return "sql";
  if ([".go", ".rs", ".c", ".h", ".cpp", ".hpp", ".java", ".cs"].includes(ext)) return "clike";
  if ([".md", ".markdown"].includes(ext)) return "markdown";
  return "plain";
}

function keywordsForLanguage(lang) {
  if (lang === "js") return JS_KEYWORDS;
  if (lang === "python") return PY_KEYWORDS;
  if (lang === "clike") return RUST_GO_C_KEYWORDS;
  if (lang === "shell") return SHELL_KEYWORDS;
  return null;
}

function wrapTok(cls, raw, escapeHtml) {
  return `<span class="tok-${cls}">${escapeHtml(raw)}</span>`;
}

/**
 * Highlights a single line of code into safe escaped HTML spans.
 */
export function highlightDiffCodeLine(text, filePath = "", escapeHtml = defaultEscapeHtml) {
  const raw = String(text ?? "");
  const esc = typeof escapeHtml === "function" ? escapeHtml : defaultEscapeHtml;
  if (!raw || raw.length > MAX_HIGHLIGHT_LINE_LENGTH) {
    return esc(raw || " ");
  }

  const lang = detectDiffLanguage(filePath);
  if (lang === "plain") return esc(raw);

  if (lang === "markdown") {
    if (/^\s*#{1,6}\s/.test(raw)) return wrapTok("kw", raw, esc);
    if (/^\s*```/.test(raw)) return wrapTok("com", raw, esc);
    return esc(raw);
  }

  if (lang === "json") {
    const tokenPattern = /("(?:\\.|[^"\\])*")\s*:|("(?:\\.|[^"\\])*")|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/gu;
    let out = "";
    let last = 0;
    for (const match of raw.matchAll(tokenPattern)) {
      const idx = match.index ?? 0;
      if (idx > last) out += esc(raw.slice(last, idx));
      if (match[1]) {
        out += `${wrapTok("prop", match[1], esc)}${esc(match[0].slice(match[1].length))}`;
      } else if (match[2]) {
        out += wrapTok("str", match[2], esc);
      } else if (match[3]) {
        out += wrapTok("kw", match[3], esc);
      } else if (match[4]) {
        out += wrapTok("num", match[4], esc);
      }
      last = idx + match[0].length;
    }
    if (last < raw.length) out += esc(raw.slice(last));
    return out || " ";
  }

  if (lang === "css") {
    const tokenPattern = /(\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(--[a-zA-Z0-9_-]+)|([a-zA-Z-]+)(?=\s*:)|(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|ms|s|deg)?\b)|(@[a-zA-Z-]+)/gu;
    let out = "";
    let last = 0;
    for (const match of raw.matchAll(tokenPattern)) {
      const idx = match.index ?? 0;
      if (idx > last) out += esc(raw.slice(last, idx));
      if (match[1]) out += wrapTok("com", match[1], esc);
      else if (match[2]) out += wrapTok("str", match[2], esc);
      else if (match[3]) out += wrapTok("prop", match[3], esc);
      else if (match[4]) out += wrapTok("prop", match[4], esc);
      else if (match[5]) out += wrapTok("num", match[5], esc);
      else if (match[6]) out += wrapTok("kw", match[6], esc);
      last = idx + match[0].length;
    }
    if (last < raw.length) out += esc(raw.slice(last));
    return out || " ";
  }

  if (lang === "html") {
    const tokenPattern = /(<!--[\s\S]*?-->)|(<\/?[a-zA-Z][a-zA-Z0-9:-]*)|(\s[a-zA-Z_:][-a-zA-Z0-9_:.]*)(?==)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gu;
    let out = "";
    let last = 0;
    for (const match of raw.matchAll(tokenPattern)) {
      const idx = match.index ?? 0;
      if (idx > last) out += esc(raw.slice(last, idx));
      if (match[1]) out += wrapTok("com", match[1], esc);
      else if (match[2]) out += wrapTok("kw", match[2], esc);
      else if (match[3]) out += wrapTok("prop", match[3], esc);
      else if (match[4]) out += wrapTok("str", match[4], esc);
      last = idx + match[0].length;
    }
    if (last < raw.length) out += esc(raw.slice(last));
    return out || " ";
  }

  if (lang === "yaml") {
    const trimmed = raw.trimStart();
    if (trimmed.startsWith("#")) return wrapTok("com", raw, esc);
    const kv = raw.match(/^(\s*-?\s*)([A-Za-z0-9_.-]+)(\s*:\s*)(.*)$/u);
    if (kv) {
      const [, indent, key, sep, rest] = kv;
      const valueHtml = /^["'].*["']$/.test(rest.trim())
        ? wrapTok("str", rest, esc)
        : /^(?:true|false|null)$/i.test(rest.trim())
          ? wrapTok("kw", rest, esc)
          : /^-?\d+(?:\.\d+)?$/.test(rest.trim())
            ? wrapTok("num", rest, esc)
            : esc(rest);
      return `${esc(indent)}${wrapTok("prop", key, esc)}${esc(sep)}${valueHtml}`;
    }
    return esc(raw);
  }

  // General code tokenizer: JS/TS, Python, C-like, Shell, SQL
  const commentPattern = lang === "python" || lang === "shell"
    ? "(#.*$)"
    : lang === "sql"
      ? "(--.*$)"
      : "(\\/\\/.*$|\\/\\*[\\s\\S]*?\\*\\/)";
  const tokenRegex = new RegExp(
    `${commentPattern}|("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`)|\\b(0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?)\\b|\\b([A-Za-z_$][A-Za-z0-9_$]*)\\b`,
    "gu",
  );
  const kwSet = keywordsForLanguage(lang);
  let out = "";
  let last = 0;
  for (const match of raw.matchAll(tokenRegex)) {
    const idx = match.index ?? 0;
    if (idx > last) out += esc(raw.slice(last, idx));
    if (match[1]) {
      out += wrapTok("com", match[1], esc);
    } else if (match[2]) {
      out += wrapTok("str", match[2], esc);
    } else if (match[3]) {
      out += wrapTok("num", match[3], esc);
    } else if (match[4]) {
      const word = match[4];
      const nextChar = raw[idx + word.length];
      if (lang === "sql" && SQL_KEYWORDS.has(word.toUpperCase())) {
        out += wrapTok("kw", word, esc);
      } else if (kwSet?.has(word)) {
        out += wrapTok("kw", word, esc);
      } else if (nextChar === "(") {
        out += wrapTok("fn", word, esc);
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) {
        out += wrapTok("type", word, esc);
      } else {
        out += esc(word);
      }
    }
    last = idx + match[0].length;
  }
  if (last < raw.length) out += esc(raw.slice(last));
  return out || " ";
}

/**
 * Pairs sequential deleted/added runs into side-by-side Split Diff rows while
 * keeping original line indices so inline line comments map 1:1.
 */
export function buildSplitDiffRows(lines = []) {
  const input = Array.isArray(lines) ? lines : [];
  const rows = [];
  let i = 0;
  while (i < input.length) {
    const line = input[i];
    if (!line || line.kind === "skip") {
      rows.push({ kind: "skip", line, index: i });
      i += 1;
      continue;
    }
    if (line.kind === "context" || (line.kind !== "deleted" && line.kind !== "added")) {
      rows.push({ kind: "context", left: line, leftIndex: i, right: line, rightIndex: i });
      i += 1;
      continue;
    }
    // Collect contiguous deleted & added block and align them side by side.
    const deleted = [];
    const added = [];
    while (i < input.length && (input[i]?.kind === "deleted" || input[i]?.kind === "added")) {
      if (input[i].kind === "deleted") {
        deleted.push({ line: input[i], index: i });
      } else {
        added.push({ line: input[i], index: i });
      }
      i += 1;
    }
    const maxLen = Math.max(deleted.length, added.length);
    for (let k = 0; k < maxLen; k += 1) {
      const leftEntry = deleted[k] || null;
      const rightEntry = added[k] || null;
      rows.push({
        kind: "pair",
        left: leftEntry?.line || null,
        leftIndex: leftEntry ? leftEntry.index : null,
        right: rightEntry?.line || null,
        rightIndex: rightEntry ? rightEntry.index : null,
      });
    }
  }
  return rows;
}

/**
 * Computes +N/-M line counts and a 5-slot GitHub/Codex-style diff stat bar.
 */
export function summarizeDiffLineStats(diff) {
  const lines = Array.isArray(diff?.lines) ? diff.lines : [];
  let added = 0;
  let deleted = 0;
  for (const line of lines) {
    if (line?.kind === "added") added += 1;
    else if (line?.kind === "deleted") deleted += 1;
  }
  const total = added + deleted;
  const slots = 5;
  let addBlocks = 0;
  let delBlocks = 0;
  if (total > 0) {
    addBlocks = added > 0 ? Math.max(1, Math.round((added / total) * slots)) : 0;
    delBlocks = deleted > 0 ? Math.max(1, Math.round((deleted / total) * slots)) : 0;
    while (addBlocks + delBlocks > slots) {
      if (addBlocks >= delBlocks && addBlocks > 1) addBlocks -= 1;
      else if (delBlocks > 1) delBlocks -= 1;
      else break;
    }
  }
  const neutralBlocks = Math.max(0, slots - addBlocks - delBlocks);
  return {
    added,
    deleted,
    blocks: [
      ...Array.from({ length: addBlocks }, () => "add"),
      ...Array.from({ length: delBlocks }, () => "del"),
      ...Array.from({ length: neutralBlocks }, () => "neutral"),
    ],
  };
}

export function normalizeDiffViewMode(mode) {
  return mode === "split" ? "split" : "unified";
}

export function readDiffViewModePreference(win = globalThis.window) {
  try {
    return normalizeDiffViewMode(win?.localStorage?.getItem?.(DIFF_VIEW_MODE_STORAGE_KEY));
  } catch {
    return "unified";
  }
}

export function writeDiffViewModePreference(mode, win = globalThis.window) {
  const normalized = normalizeDiffViewMode(mode);
  try {
    win?.localStorage?.setItem?.(DIFF_VIEW_MODE_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage restriction.
  }
  return normalized;
}

export function readDiffWrapPreference(win = globalThis.window) {
  try {
    return win?.localStorage?.getItem?.(DIFF_WRAP_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function writeDiffWrapPreference(wrap, win = globalThis.window) {
  const normalized = Boolean(wrap);
  try {
    win?.localStorage?.setItem?.(DIFF_WRAP_STORAGE_KEY, normalized ? "true" : "false");
  } catch {
    // Ignore storage restriction.
  }
  return normalized;
}

function splitWordDiffTokens(text) {
  return String(text ?? "").match(/[A-Za-z0-9_$]+|\s+|[^\sA-Za-z0-9_$]/gu) || [];
}

/**
 * Computes token-aligned inline word-level diff segments between an old line
 * and a new line. Returns null when the lines share too little structure to
 * benefit from sub-line emphasis (e.g. completely rewritten lines).
 */
export function computeInlineWordDiff(oldText, newText) {
  const left = String(oldText ?? "");
  const right = String(newText ?? "");
  if (!left || !right || left === right) return null;
  if (left.length > MAX_HIGHLIGHT_LINE_LENGTH || right.length > MAX_HIGHLIGHT_LINE_LENGTH) return null;

  const oldTokens = splitWordDiffTokens(left);
  const newTokens = splitWordDiffTokens(right);

  let prefix = 0;
  const minLen = Math.min(oldTokens.length, newTokens.length);
  while (prefix < minLen && oldTokens[prefix] === newTokens[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldTokens[oldTokens.length - 1 - suffix] === newTokens[newTokens.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const unchangedChars =
    oldTokens.slice(0, prefix).join("").length +
    oldTokens.slice(oldTokens.length - suffix).join("").length;
  const maxChars = Math.max(left.length, right.length);
  if (unchangedChars === 0 || unchangedChars / maxChars < 0.2) {
    return null;
  }

  const buildSegments = (tokens) => {
    const pre = tokens.slice(0, prefix).join("");
    const mid = tokens.slice(prefix, tokens.length - suffix).join("");
    const post = suffix > 0 ? tokens.slice(tokens.length - suffix).join("") : "";
    const out = [];
    if (pre) out.push({ text: pre, changed: false });
    if (mid) out.push({ text: mid, changed: true });
    if (post) out.push({ text: post, changed: false });
    return out;
  };

  return {
    left: buildSegments(oldTokens),
    right: buildSegments(newTokens),
  };
}

/**
 * Renders syntax-highlighted code with optional inline word-level diff marks.
 */
export function highlightDiffCodeWithWordDiff(
  text,
  filePath = "",
  segments = null,
  side = "add",
  escapeHtml = defaultEscapeHtml,
) {
  if (!Array.isArray(segments) || segments.length === 0) {
    return highlightDiffCodeLine(text, filePath, escapeHtml);
  }
  const markClass = side === "del" ? "diff-word-del" : "diff-word-add";
  return segments.map((seg) => {
    const inner = highlightDiffCodeLine(seg.text, filePath, escapeHtml);
    return seg.changed ? `<mark class="${markClass}">${inner}</mark>` : inner;
  }).join("");
}
