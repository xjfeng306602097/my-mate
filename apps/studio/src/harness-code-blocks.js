// Non-destructive Markdown code block enhancer: injects a sleek Codex-style
// header bar with detected language badge and one-click Copy button inside
// .conversation-markdown pre elements.

function extractCodeLanguage(pre, code) {
  const cls = `${code?.className || ""} ${pre?.className || ""}`;
  const match = cls.match(/\blanguage-([a-zA-Z0-9_+-]+)\b/u);
  if (match) return match[1].toLowerCase();
  const dataLang = code?.dataset?.lang || pre?.dataset?.lang || "";
  return String(dataLang || "code").toLowerCase();
}

async function copyTextToClipboard(text, win = globalThis.window, doc = globalThis.document) {
  const payload = String(text ?? "");
  try {
    if (win?.navigator?.clipboard?.writeText) {
      await win.navigator.clipboard.writeText(payload);
      return true;
    }
  } catch {
    // Fall back to execCommand below.
  }
  try {
    if (doc?.createElement && doc?.body) {
      const ta = doc.createElement("textarea");
      ta.value = payload;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      doc.body.appendChild(ta);
      ta.select();
      const ok = doc.execCommand?.("copy") !== false;
      ta.remove();
      return ok;
    }
  } catch {
    // Ignore clipboard failure.
  }
  return false;
}

/**
 * Enhances all unenhanced `.conversation-markdown pre` blocks under `root`
 * with a compact language + Copy header bar. Idempotent across re-renders.
 */
export function enhanceConversationCodeBlocks(root = globalThis.document, { locale = "en" } = {}) {
  if (!root || typeof root.querySelectorAll !== "function") return 0;
  const doc = root.ownerDocument || root;
  const copyLabel = locale === "zh" ? "复制" : "Copy";
  const copiedLabel = locale === "zh" ? "已复制 ✓" : "Copied ✓";
  let enhancedCount = 0;

  for (const pre of root.querySelectorAll(".conversation-markdown pre")) {
    if (pre.closest?.(".artifact-code-block, .artifact-mermaid-source, .harness-code-block")) continue;
    if (pre.dataset?.codeEnhanced === "true") continue;
    const code = pre.querySelector?.("code");
    const lang = extractCodeLanguage(pre, code);
    const parent = pre.parentNode;
    if (!parent || typeof doc.createElement !== "function") continue;

    pre.dataset.codeEnhanced = "true";
    const wrapper = doc.createElement("div");
    wrapper.className = "harness-code-block";
    wrapper.setAttribute("data-code-lang", lang);

    const header = doc.createElement("div");
    header.className = "harness-code-header";

    const langSpan = doc.createElement("span");
    langSpan.className = "harness-code-lang";
    langSpan.textContent = lang;

    const copyBtn = doc.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "harness-code-copy-btn";
    copyBtn.setAttribute("data-action", "copy-code-block");
    copyBtn.textContent = copyLabel;
    copyBtn.addEventListener("click", async () => {
      const raw = code ? code.textContent || "" : pre.textContent || "";
      const ok = await copyTextToClipboard(raw);
      if (ok) {
        copyBtn.textContent = copiedLabel;
        copyBtn.classList.add("is-copied");
        setTimeout(() => {
          copyBtn.textContent = copyLabel;
          copyBtn.classList.remove("is-copied");
        }, 1600);
      }
    });

    header.appendChild(langSpan);
    header.appendChild(copyBtn);
    parent.insertBefore(wrapper, pre);
    wrapper.appendChild(header);
    wrapper.appendChild(pre);
    enhancedCount += 1;
  }

  return enhancedCount;
}
