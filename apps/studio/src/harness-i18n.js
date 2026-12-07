// Lightweight bilingual (zh / en) UI chrome locale engine for My Mate Studio.
// Keeps all unit-tested render functions intact while ensuring zero mixed
// Chinese/English chrome in either language mode, never touching user prose or
// assistant Markdown replies.

export const LOCALE_STORAGE_KEY = "my-mate.locale";

function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function normalizeHarnessLocale(value) {
  const s = String(value || "").toLowerCase().trim();
  if (s === "zh" || s.startsWith("zh-")) return "zh";
  if (s === "en" || s.startsWith("en-")) return "en";
  return "";
}

export function getHarnessLocale(win = globalThis.window) {
  try {
    const stored = normalizeHarnessLocale(win?.localStorage?.getItem?.(LOCALE_STORAGE_KEY));
    if (stored) return stored;
  } catch {
    // Storage unavailable.
  }
  const navLang = normalizeHarnessLocale(win?.navigator?.language);
  return navLang || "en";
}

export function setHarnessLocale(nextLocale, win = globalThis.window, doc = globalThis.document) {
  const normalized = normalizeHarnessLocale(nextLocale) || "en";
  try {
    win?.localStorage?.setItem?.(LOCALE_STORAGE_KEY, normalized);
  } catch {
    // Storage unavailable.
  }
  if (doc?.documentElement?.setAttribute) {
    doc.documentElement.setAttribute("data-harness-locale", normalized);
    doc.documentElement.setAttribute("lang", normalized === "zh" ? "zh-CN" : "en");
  }
  return normalized;
}

export function toggleHarnessLocale(win = globalThis.window, doc = globalThis.document) {
  const current = getHarnessLocale(win);
  return setHarnessLocale(current === "zh" ? "en" : "zh", win, doc);
}

/**
 * Renders the compact `中文 / EN` toggle button placed in the sidebar footer.
 */
export function renderLocaleToggleButton({
  locale = getHarnessLocale(),
  escapeHtml = defaultEscapeHtml,
} = {}) {
  const isZh = normalizeHarnessLocale(locale) === "zh";
  return (
    `<button type="button" class="harness-locale-btn" data-action="toggle-harness-locale" ` +
    `data-locale="${escapeHtml(isZh ? "zh" : "en")}" ` +
    `title="${escapeHtml(isZh ? "Switch interface language to English" : "切换界面语言为简体中文")}" ` +
    `aria-label="${escapeHtml(isZh ? "Language: Chinese, switch to English" : "Language: English, switch to Chinese")}">` +
    `<span class="${isZh ? "is-active" : ""}">中</span>` +
    `<span class="harness-locale-sep" aria-hidden="true">/</span>` +
    `<span class="${!isZh ? "is-active" : ""}">EN</span>` +
    `</button>`
  );
}

// Exact UI chrome dictionary: English -> Simplified Chinese
const EN_TO_ZH = new Map([
  ["New task", "新建任务"],
  ["New", "新建"],
  ["Tasks", "任务"],
  ["Scheduled", "定时"],
  ["Inbox", "收件箱"],
  ["Advanced", "高级"],
  ["Settings", "设置"],
  ["Agents", "智能体"],
  ["Workflows", "工作流"],
  ["Memory", "记忆"],
  ["Provider & Skills", "模型与技能"],
  ["System", "系统"],
  ["Conversation", "对话"],
  ["All records", "全部记录"],
  ["Auto", "自动"],
  ["Light", "浅色"],
  ["Dark", "深色"],
  ["Terminal", "终端"],
  ["Hide terminal", "收起终端"],
  ["Diff", "变更"],
  ["View workflow", "查看工作流"],
  ["Steps", "步骤"],
  ["Details", "详情"],
  ["Plan", "计划"],
  ["Files", "文件"],
  ["Task activity", "任务活动"],
  ["Outputs", "产物"],
  ["Workspace", "工作区"],
  ["Preview", "预览"],
  ["Changes ready to apply", "变更待应用"],
  ["Review changes", "审阅变更"],
  ["Review & apply", "审阅并应用"],
  ["Apply changes", "应用变更"],
  ["Save to workspace", "保存到工作区"],
  ["Reject", "拒绝"],
  ["Close", "关闭"],
  ["Cancel", "取消"],
  ["Confirm", "确认"],
  ["Unified", "单栏"],
  ["Split", "双栏"],
  ["Wrap", "换行"],
  ["Copy path", "复制路径"],
  ["Copied", "已复制"],
  ["Copy", "复制"],
  ["Execution", "执行"],
  ["Model", "模型"],
  ["Isolated", "已隔离"],
  ["Worktree", "独立分支"],
  ["Inspect", "查看"],
  ["Remove", "移除"],
  ["Running", "运行中"],
  ["Working", "运行中"],
  ["Queued", "排队中"],
  ["Done", "已完成"],
  ["Completed", "已完成"],
  ["Failed", "失败"],
  ["Waiting", "等待中"],
  ["Paused", "已暂停"],
  ["Cancelled", "已取消"],
  ["Skipped", "已跳过"],
  ["In progress", "进行中"],
  ["Ready", "就绪"],
  ["Needs your decision", "待你决策"],
  ["Pending reviews", "待审阅变更"],
  ["Review required", "需要审阅"],
  ["Review workspace changes", "审阅工作区变更"],
  ["Workspace Terminal", "工作区终端"],
  ["Dock", "停靠底部"],
  ["Float", "悬浮窗口"],
  ["Clear", "清空"],
  ["Close session", "重置会话"],
  ["Run", "执行"],
  ["Send output to chat", "发送输出到对话"],
  ["What should My Mate work on?", "今天想让 My Mate 处理什么任务？"],
  ["Continue the conversation", "继续对话"],
  ["Refresh", "刷新"],
  ["Search", "搜索"],
  ["Filters", "筛选"],
  ["Saved", "已保存"],
  ["Deleted", "已删除"],
  ["Expired", "已过期"],
  ["Replaced", "已替换"],
  ["All memories", "全部记忆"],
  ["Filter memories", "筛选记忆"],
  ["All scopes", "全部范围"],
  ["All types", "全部类型"],
  ["Personal", "个人"],
  ["Project", "项目"],
  ["Preferences", "偏好"],
  ["Facts", "事实"],
  ["Conventions", "规范"],
  ["Decisions", "决策"],
  ["Lessons", "经验"],
  ["Feedback", "反馈"],
  ["References", "参考"],
  ["On", "已开启"],
  ["Off", "已关闭"],
  ["Unavailable", "不可用"],
  ["New schedule", "新建定时任务"],
  ["New workflow", "新建工作流"],
  ["modified", "已修改"],
  ["added", "新增"],
  ["deleted", "已删除"],
  ["pending", "待处理"],
  ["applied", "已应用"],
  ["files", "个文件"],
]);

// Exact UI chrome dictionary: Simplified Chinese -> English (removes Chinese leaks in EN mode)
const ZH_TO_EN = new Map([
  ["发送目标", "Target"],
  ["主 Agent", "Main Agent"],
  ["下一轮生效", "Next round"],
  ["立即打断并重引导", "Interrupt & steer"],
  ["+ 补充 Context", "+ Context"],
  ["补充上下文（可选：聚焦点 / 事实备注 / 参考链接 / 工作区路径）", "Attach structured context (optional: focus / notes / URLs / paths)"],
  ["暂停该节点", "Pause node"],
  ["暂停此子 Agent", "Pause agent"],
  ["返回主 Agent", "Back to Main Agent"],
  ["中途引导", "Steer"],
  ["历史工具调用", "Tool history"],
  ["运行中", "Running"],
  ["排队中", "Queued"],
  ["排队中 · 下一轮生效", "Queued · next round"],
  ["排队中 · 立即打断", "Queued · interrupt"],
  ["已暂停", "Paused"],
  ["已完成", "Done"],
  ["已生效", "Applied"],
  ["失败", "Failed"],
  ["等待中", "Waiting"],
  ["进行中", "In progress"],
  ["待处理", "Pending"],
  ["已完成", "Completed"],
]);

const PLACEHOLDER_EN_TO_ZH = new Map([
  ["Add context or adjust direction...", "输入任务指令、补充上下文或调整方向..."],
  ["Search commands, missions, sessions", "搜索命令、任务或会话..."],
  ["Search tasks", "搜索任务"],
  ["Enter command (e.g. git status, npm test, cd src)...", "输入命令（如 git status、npm test）..."],
  ["Base branch (optional)", "基准分支（可选）"],
]);

const PLACEHOLDER_ZH_TO_EN = new Map([
  ["输入任务指令、补充上下文或调整方向...", "Add context or adjust direction..."],
]);

function translateDynamicPattern(text, locale) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  if (locale === "zh") {
    let m = trimmed.match(/^(\d+)\s+files?\s+(?:are|is)\s+ready\s+to\s+apply$/iu);
    if (m) return `${m[1]} 个文件变更待应用`;
    m = trimmed.match(/^(\d+)\s+changed\s+files?$/iu);
    if (m) return `${m[1]} 个变更文件`;
    m = trimmed.match(/^(\d+)\s+of\s+(\d+)\s+done$/iu);
    if (m) return `已完成 ${m[1]} / ${m[2]}`;
    m = trimmed.match(/^(\d+)\s+steps?$/iu);
    if (m) return `${m[1]} 个步骤`;
    m = trimmed.match(/^Step\s+(\d+)\s+of\s+(\d+)$/iu);
    if (m) return `第 ${m[1]} / ${m[2]} 步`;
    m = trimmed.match(/^(\d+)\s+open$/iu);
    if (m) return `${m[1]} 条待处理`;
    m = trimmed.match(/^(\d+)\s+enabled$/iu);
    if (m) return `${m[1]} 项已启用`;
    m = trimmed.match(/^(\d+)\s+workflows?$/iu);
    if (m) return `${m[1]} 个工作流`;
  } else {
    let m = trimmed.match(/^(\d+)\s*个步骤$/u);
    if (m) return `${m[1]} step${m[1] === "1" ? "" : "s"}`;
    m = trimmed.match(/^历史工具调用\s*·\s*(.+)$/u);
    if (m) return `Tool history · ${m[1]}`;
    m = trimmed.match(/^向「(.+)」发送中途引导（Ctrl\+Enter 发送）\.\.\.$/u);
    if (m) return `Steer "${m[1]}" mid-flight (Ctrl+Enter to send)...`;
  }
  return null;
}

const originalTextByNode = new WeakMap();
const originalPlaceholderByEl = new WeakMap();

const SKIP_TRANSLATE_SELECTOR =
  ".conversation-markdown, pre, code, .orchestrator-message.user p, .workspace-diff-lines, .workspace-terminal-log, [data-i18n-skip]";

const CHROME_ROOT_SELECTORS = [
  ".sidebar",
  ".workspace > header.topbar",
  ".task-conversation-workflows",
  ".harness-agent-strip",
  ".task-conversation-rail-header",
  ".task-chat-composer",
  ".task-start-surface",
  ".conversation-turn-timeline > summary",
  ".conversation-reasoning-progress > summary",
  ".task-workspace-rail",
  ".agent-delegation-drawer",
  ".studio-dialog",
  ".artifact-preview-modal",
  ".command-palette",
  ".workspace-terminal-drawer .workspace-terminal-header",
  ".workspace-terminal-drawer .workspace-terminal-input-row",
  ".memory-browser-toolbar",
  ".memory-overview",
];

function translateTextValue(raw, locale) {
  const leading = raw.match(/^\s*/u)?.[0] || "";
  const trailing = raw.match(/\s*$/u)?.[0] || "";
  const core = raw.trim();
  if (!core) return raw;
  const dict = locale === "zh" ? EN_TO_ZH : ZH_TO_EN;
  const mapped = dict.get(core) || translateDynamicPattern(core, locale);
  if (!mapped) return raw;
  return `${leading}${mapped}${trailing}`;
}

/**
 * Applies the active UI locale cleanly across Studio chrome DOM nodes without
 * mutating conversation Markdown, code blocks, or user prose.
 */
export function applyHarnessLocaleToDom(doc = globalThis.document, locale = getHarnessLocale()) {
  if (!doc || typeof doc.querySelectorAll !== "function") return;
  const target = normalizeHarnessLocale(locale) || "en";
  doc.documentElement?.setAttribute?.("data-harness-locale", target);
  doc.documentElement?.setAttribute?.("lang", target === "zh" ? "zh-CN" : "en");

  const roots = new Set();
  for (const selector of CHROME_ROOT_SELECTORS) {
    for (const el of doc.querySelectorAll(selector)) {
      roots.add(el);
    }
  }

  for (const rootEl of roots) {
    // Translate placeholders on inputs & textareas
    if (typeof rootEl.querySelectorAll === "function") {
      for (const field of rootEl.querySelectorAll("input[placeholder], textarea[placeholder]")) {
        const orig = originalPlaceholderByEl.has(field)
          ? originalPlaceholderByEl.get(field)
          : field.getAttribute("placeholder") || "";
        if (!originalPlaceholderByEl.has(field)) {
          originalPlaceholderByEl.set(field, orig);
        }
        const phMap = target === "zh" ? PLACEHOLDER_EN_TO_ZH : PLACEHOLDER_ZH_TO_EN;
        const translated = phMap.get(orig) || translateDynamicPattern(orig, target) || orig;
        if (field.getAttribute("placeholder") !== translated) {
          field.setAttribute("placeholder", translated);
        }
      }
    }

    // Walk text nodes safely
    if (typeof doc.createTreeWalker !== "function") continue;
    const walker = doc.createTreeWalker(rootEl, 4 /* NodeFilter.SHOW_TEXT */);
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent) continue;
      if (parent.closest?.(SKIP_TRANSLATE_SELECTOR)) continue;
      const orig = originalTextByNode.has(node)
        ? originalTextByNode.get(node)
        : String(node.nodeValue || "");
      if (!originalTextByNode.has(node)) {
        originalTextByNode.set(node, orig);
      }
      const next = translateTextValue(orig, target);
      if (node.nodeValue !== next) {
        node.nodeValue = next;
      }
    }
  }

  // Sync locale toggle pills
  for (const btn of doc.querySelectorAll('[data-action="toggle-harness-locale"]')) {
    btn.dataset.locale = target;
    const spans = btn.querySelectorAll("span:not(.harness-locale-sep)");
    if (spans.length === 2) {
      spans[0].classList.toggle("is-active", target === "zh");
      spans[1].classList.toggle("is-active", target !== "zh");
    }
  }
}
