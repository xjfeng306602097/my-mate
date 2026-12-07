import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

import {
  cycleColorSchemePreference,
  getColorSchemeState,
  renderSidebarThemeSwitcher,
  setColorSchemePreference,
} from "../src/harness-theme-controller.js";
import {
  renderLiveAgentSwimlaneStrip,
  renderTopbarHarnessControls,
} from "../src/harness-workbench-view.js";
import {
  buildSplitDiffRows,
  computeInlineWordDiff,
  detectDiffLanguage,
  highlightDiffCodeLine,
  highlightDiffCodeWithWordDiff,
  summarizeDiffLineStats,
} from "../src/diff-syntax-highlighter.js";
import {
  getHarnessLocale,
  renderLocaleToggleButton,
  setHarnessLocale,
  toggleHarnessLocale,
} from "../src/harness-i18n.js";
import {
  createTerminalPanelState,
  installWorkspaceTerminalPanel,
  renderWorkspaceTerminalPanelMarkup,
} from "../src/workspace-terminal-panel.js";
import { createWorkspaceReviewView } from "../src/workspace-review-view.js";
import { enhanceCustomSelects } from "../src/harness-select.js";

const read = (relative) => fs.readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");

function runThemeBootstrap({ storedTheme = null, storedScheme = null, prefersDark = false } = {}) {
  const attributes = {};
  const style = {};
  const storage = new Map();
  if (storedTheme !== null) storage.set("my-mate.ui-theme", storedTheme);
  if (storedScheme !== null) storage.set("my-mate.color-scheme", storedScheme);
  const win = {
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, val) => storage.set(key, String(val)),
    },
    matchMedia: () => ({
      matches: prefersDark,
      addEventListener: () => {},
    }),
  };
  const doc = {
    documentElement: {
      style,
      setAttribute: (name, value) => { attributes[name] = value; },
      getAttribute: (name) => attributes[name] || null,
    },
  };
  vm.runInNewContext(read("src/ui-theme.js"), { window: win, document: doc });
  return { attributes, style, storage, win, doc };
}

test("P0 ui-theme bootstrap resolves system/light/dark color schemes before paint while preserving data-ui-theme", () => {
  const sysDark = runThemeBootstrap({ prefersDark: true });
  assert.equal(sysDark.attributes["data-ui-theme"], "calm");
  assert.equal(sysDark.attributes["data-color-scheme-pref"], "system");
  assert.equal(sysDark.attributes["data-color-scheme"], "dark");
  assert.equal(sysDark.style.colorScheme, "dark");

  const explicitLight = runThemeBootstrap({ storedScheme: "light", prefersDark: true });
  assert.equal(explicitLight.attributes["data-color-scheme-pref"], "light");
  assert.equal(explicitLight.attributes["data-color-scheme"], "light");

  const next = cycleColorSchemePreference(explicitLight.win, explicitLight.doc);
  assert.deepEqual({ ...next }, { preference: "dark", resolved: "dark" });
  assert.equal(explicitLight.storage.get("my-mate.color-scheme"), "dark");

  const setRes = setColorSchemePreference("system", explicitLight.win, explicitLight.doc);
  assert.deepEqual({ ...setRes }, { preference: "system", resolved: "dark" });
  assert.deepEqual({ ...getColorSchemeState(explicitLight.win, explicitLight.doc) }, { preference: "system", resolved: "dark" });

  const switcherHtml = renderSidebarThemeSwitcher({ schemeState: { preference: "dark", resolved: "dark" } });
  assert.match(switcherHtml, /data-action="set-color-scheme" data-scheme="dark" aria-pressed="true"/u);
  assert.match(switcherHtml, /data-action="set-color-scheme" data-scheme="light" aria-pressed="false"/u);
});

test("P1 topbar harness controls render diff summary pill and terminal toggle", () => {
  const detail = {
    session: { session_id: "sess_1" },
    workspace_change_set: {
      change_set_id: "cs_1",
      status: "pending",
      changes: [
        { relative_path: "src/app.js", added_lines: 12, deleted_lines: 3 },
        { relative_path: "src/view.js", added_lines: 5, deleted_lines: 1 },
      ],
    },
  };
  const html = renderTopbarHarnessControls({ detail, terminalOpen: true });
  assert.match(html, /data-action="open-workspace-diff-preview"/u);
  assert.match(html, /data-change-set-id="cs_1"/u);
  assert.match(html, /\+17/u);
  assert.match(html, /-4/u);
  assert.match(html, /data-action="toggle-workspace-terminal" aria-pressed="true"/u);
});

test("P1 live Sub-Agent swimlane strip renders running/unfinished steer actions and excludes completed nodes from steering", () => {
  const detail = {
    agent_dag: {
      dag_id: "dag_1",
      nodes: [
        { node_id: "n1", kind: "agent_task" },
        { node_id: "n2", kind: "agent_task" },
        { node_id: "n_end", kind: "end" },
      ],
    },
    agent_delegations: [
      {
        dag_id: "dag_1",
        node_id: "n1",
        task_id: "task_1",
        node_name: "Research Worker",
        status: "running",
        steering: { can_steer: true, pending_count: 1 },
      },
      {
        dag_id: "dag_1",
        node_id: "n2",
        task_id: "task_2",
        node_name: "Done Worker",
        status: "completed",
        steering: { can_steer: false, pending_count: 0 },
      },
      {
        dag_id: "dag_1",
        node_id: "n_end",
        task_id: "task_end",
        node_name: "End",
        status: "queued",
      },
    ],
  };

  const html = renderLiveAgentSwimlaneStrip({ detail, activeTargetTaskId: "task_1" });
  assert.match(html, /data-harness-agent-strip="true"/u);
  assert.match(html, /1\/2/u);
  assert.match(html, /Research Worker/u);
  assert.match(html, /Done Worker/u);
  assert.doesNotMatch(html, /data-agent-strip-node="n_end"/u);
  // Active unfinished node gets steering trigger and active highlight
  assert.match(html, /data-action="select-main-steering-target"[^>]*data-task-id="task_1"/u);
  assert.match(html, /is-targeted/u);
  // Completed node MUST NOT get steering trigger
  assert.doesNotMatch(html, /data-task-id="task_2"/u);
});

test("P2 syntax highlighter escapes XSS safely and tokenizes JS/JSON/Python lines", () => {
  assert.equal(detectDiffLanguage("src/index.tsx"), "js");
  assert.equal(detectDiffLanguage("worker.py"), "python");
  assert.equal(detectDiffLanguage("package.json"), "json");

  const jsHtml = highlightDiffCodeLine('const x = "<script>alert(1)</script>"; // note', "src/app.js");
  assert.doesNotMatch(jsHtml, /<script>/u);
  assert.match(jsHtml, /&lt;script&gt;/u);
  assert.match(jsHtml, /class="tok-kw">const</u);
  assert.match(jsHtml, /class="tok-str"/u);
  assert.match(jsHtml, /class="tok-com"/u);

  const jsonHtml = highlightDiffCodeLine('  "enabled": true,', "config.json");
  assert.match(jsonHtml, /class="tok-prop">&quot;enabled&quot;</u);
  assert.match(jsonHtml, /class="tok-kw">true</u);
});

test("P2 split diff builder pairs deleted/added runs side-by-side and workspace review supports split mode with comments", () => {
  const lines = [
    { kind: "context", old_line: 1, new_line: 1, text: "const a = 1;" },
    { kind: "deleted", old_line: 2, new_line: null, text: "const oldVal = 2;" },
    { kind: "added", old_line: null, new_line: 2, text: "const newVal = 3;" },
    { kind: "added", old_line: null, new_line: 3, text: "const extra = 4;" },
    { kind: "skip", old_line: null, new_line: null, text: "@@ -10,2 +11,2 @@" },
  ];
  const rows = buildSplitDiffRows(lines);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].kind, "context");
  assert.equal(rows[1].kind, "pair");
  assert.equal(rows[1].left?.text, "const oldVal = 2;");
  assert.equal(rows[1].right?.text, "const newVal = 3;");
  assert.equal(rows[2].kind, "pair");
  assert.equal(rows[2].left, null);
  assert.equal(rows[2].right?.text, "const extra = 4;");
  assert.equal(rows[3].kind, "skip");

  const stats = summarizeDiffLineStats({ lines });
  assert.equal(stats.added, 2);
  assert.equal(stats.deleted, 1);
  assert.equal(stats.blocks.length, 5);

  const reviewView = createWorkspaceReviewView({ getDiffViewMode: () => "split" });
  const change = {
    relative_path: "src/example.js",
    kind: "modified",
    after_size_bytes: 120,
    diff: { status: "available", lines },
  };
  const splitHtml = reviewView.renderWorkspaceDiff(
    change,
    null,
    { active: { filePath: "src/example.js", startIndex: 2, endIndex: 2, side: "new", startLine: 2, endLine: 2, draft: "Check naming" }, submitted: [] },
    { viewMode: "split" },
  );
  assert.match(splitHtml, /data-diff-view-mode="split"/u);
  assert.match(splitHtml, /workspace-diff-split-row/u);
  assert.match(splitHtml, /workspace-diff-split-cell is-right is-added is-comment-selected/u);
  assert.match(splitHtml, /workspace-diff-comment-box/u);

  const reviewHtml = reviewView.renderWorkspaceChangeReview({
    workspaceChanges: [{
      change_set_id: "cs_split",
      status: "pending",
      source_root: "/repo",
      created_at: "2026-12-04T00:00:00.000Z",
      changes: [change],
    }],
    review: { selectedChangeSetId: "cs_split", selectedFile: "src/example.js" },
  });
  assert.match(reviewHtml, /data-action="set-workspace-diff-mode" data-mode="split" aria-pressed="true"/u);
  assert.match(reviewHtml, /data-action="toggle-workspace-diff-wrap"/u);
  assert.match(reviewHtml, /data-action="copy-diff-file-path"/u);
  assert.match(reviewHtml, /workspace-diff-stat-blocks/u);
});

test("Batch 1+2 word-level inline diff highlights changed middle tokens safely and Diff modal uses colored kind badges", () => {
  const inline = computeInlineWordDiff(
    "export function steerTask(taskId, prompt) {",
    'export function steerTask(taskId, prompt, mode = "next_round") {',
  );
  assert.ok(inline, "common prefix/suffix should yield word-level segments");
  assert.equal(inline.right.some((seg) => seg.changed && seg.text.includes("next_round")), true);

  const marked = highlightDiffCodeWithWordDiff(
    'export function steerTask(taskId, prompt, mode = "next_round") {',
    "src/steer.ts",
    inline.right,
    "add",
  );
  assert.match(marked, /<mark class="diff-word-add">/u);
  assert.match(marked, /tok-str/u);

  const reviewView = createWorkspaceReviewView({ getDiffViewMode: () => "split", getDiffWrap: () => true });
  const modalHtml = reviewView.renderWorkspaceDiffPreviewModal({
    open: true,
    loading: false,
    error: null,
    changeSetId: "cs_1",
    relativePath: "src/steer.ts",
    detail: {
      change_set_id: "cs_1",
      status: "pending",
      changes: [{
        relative_path: "src/steer.ts",
        kind: "modified",
        diff: {
          status: "available",
          lines: [
            { kind: "deleted", old_line: 1, new_line: null, text: "export function steerTask(taskId, prompt) {" },
            { kind: "added", old_line: null, new_line: 1, text: 'export function steerTask(taskId, prompt, mode = "next_round") {' },
          ],
        },
      }],
    },
    artifactDetails: {},
  });
  assert.match(modalHtml, /workspace-change-kind is-modified/u);
  assert.match(modalHtml, /workspace-diff-lines is-split is-wrap/u);
  assert.match(modalHtml, /diff-word-add/u);
  assert.match(modalHtml, /data-action="toggle-workspace-diff-wrap" aria-pressed="true"/u);
});

test("Batch 1+2 bilingual locale switcher persists zh/en choice cleanly", () => {
  const storage = new Map();
  const attrs = {};
  const win = {
    navigator: { language: "zh-CN" },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
  };
  const doc = {
    documentElement: { setAttribute: (k, v) => { attrs[k] = v; } },
  };
  assert.equal(getHarnessLocale(win), "zh");
  assert.equal(toggleHarnessLocale(win, doc), "en");
  assert.equal(attrs["data-harness-locale"], "en");
  assert.equal(setHarnessLocale("zh", win, doc), "zh");
  assert.equal(attrs["lang"], "zh-CN");
  const btnHtml = renderLocaleToggleButton({ locale: "zh" });
  assert.match(btnHtml, /data-action="toggle-harness-locale"/u);
  assert.match(btnHtml, /data-locale="zh"/u);
});

test("Batch 2 resizable docked terminal syncs non-occluding root split layout class and resize handle", async () => {
  const dockedMarkup = renderWorkspaceTerminalPanelMarkup({
    ...createTerminalPanelState(),
    open: true,
    docked: true,
  });
  assert.match(dockedMarkup, /data-terminal-resize-handle/u);

  const rootClasses = new Set();
  const cssVars = {};
  const fakeDrawer = {
    className: "",
    hidden: true,
    innerHTML: "",
    setAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    remove() {},
  };
  const fakeDoc = {
    body: { appendChild() {} },
    createElement() { return fakeDrawer; },
    documentElement: {
      classList: {
        toggle: (cls, force) => { if (force) rootClasses.add(cls); else rootClasses.delete(cls); },
        add: (cls) => rootClasses.add(cls),
        remove: (cls) => rootClasses.delete(cls),
      },
      style: {
        setProperty: (k, v) => { cssVars[k] = v; },
      },
    },
  };
  const panel = installWorkspaceTerminalPanel({
    documentRef: fakeDoc,
    defaultDocked: true,
    getActiveSessionId: () => "",
  });
  assert.equal(panel.getState().docked, true);
  assert.equal(rootClasses.has("harness-terminal-docked"), false);

  await panel.open();
  assert.equal(rootClasses.has("harness-terminal-docked"), true);
  assert.match(cssVars["--harness-terminal-height"], /^\d+px$/u);

  panel.setHeight(340);
  assert.equal(panel.getHeight(), 340);
  assert.equal(cssVars["--harness-terminal-height"], "340px");

  panel.close();
  assert.equal(rootClasses.has("harness-terminal-docked"), false);
  panel.destroy();
});

test("Control Primitives: enhanceCustomSelects wraps native select idempotently, opens floating menu, and dispatches change", () => {
  function makeNode(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const classes = new Set();
    const node = {
      tagName: tag.toUpperCase(),
      dataset: {},
      children: [],
      parentNode: null,
      hidden: false,
      disabled: false,
      textContent: "",
      innerHTML: "",
      className: "",
      type: "",
      title: "",
      isConnected: true,
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        contains: (n) => classes.has(n),
        toggle: (n, force) => { if (force ?? !classes.has(n)) classes.add(n); else classes.delete(n); },
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatchEvent: (ev) => {
        for (const fn of listeners.get(ev.type) || []) fn(ev);
        return true;
      },
      appendChild(child) {
        if (child.parentNode) {
          const i = child.parentNode.children.indexOf(child);
          if (i >= 0) child.parentNode.children.splice(i, 1);
        }
        child.parentNode = node;
        node.children.push(child);
        return child;
      },
      insertBefore(newChild, refChild) {
        newChild.parentNode = node;
        const idx = node.children.indexOf(refChild);
        if (idx >= 0) node.children.splice(idx, 0, newChild);
        else node.children.push(newChild);
        return newChild;
      },
      contains(target) {
        if (target === node) return true;
        return node.children.some((c) => c.contains?.(target));
      },
      closest(sel) {
        const cls = sel.startsWith(".") ? sel.slice(1) : "";
        let cur = node;
        while (cur) {
          if (cls && (cur.className.split(/\s+/u).includes(cls) || cur.classList.contains(cls))) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelector(sel) {
        return node.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const results = [];
        const walk = (el) => {
          for (const child of el.children) {
            const clsList = child.className.split(/\s+/u);
            const match =
              (sel.startsWith(".") && clsList.includes(sel.slice(1).split(".")[0])) ||
              (sel.startsWith("select") && child.tagName === "SELECT");
            if (match) results.push(child);
            walk(child);
          }
        };
        walk(node);
        return results;
      },
      getBoundingClientRect: () => ({ top: 120, bottom: 154, left: 100, right: 232, width: 132, height: 34 }),
      focus() {},
    };
    return node;
  }

  const container = makeNode("div");
  const select = makeNode("select");
  select.options = [
    { value: "active", textContent: "Saved", disabled: false, selected: true },
    { value: "deleted", textContent: "Deleted", disabled: false, selected: false },
  ];
  select.value = "active";
  select.setAttribute("aria-label", "Memory status");
  container.appendChild(select);

  const doc = {
    createElement: (tag) => makeNode(tag),
    querySelectorAll: (sel) => container.querySelectorAll(sel),
    addEventListener: () => {},
    defaultView: { innerHeight: 900, innerWidth: 1280 },
  };
  container.ownerDocument = doc;

  // First pass enhances the native select
  assert.equal(enhanceCustomSelects(container), 1);
  assert.equal(select.dataset.hxSelectEnhanced, "true");
  const wrapper = container.children[0];
  assert.equal(wrapper.className, "hx-select");
  const trigger = wrapper.children[0];
  assert.equal(trigger.className, "hx-select-trigger");
  assert.equal(trigger.children[0].textContent, "Saved");

  // Second pass is idempotent
  assert.equal(enhanceCustomSelects(container), 0);

  // Clicking trigger opens menu and picking second option dispatches input + change
  const dispatched = [];
  select.addEventListener("input", () => dispatched.push("input"));
  select.addEventListener("change", () => dispatched.push("change"));

  trigger.dispatchEvent({ type: "click", preventDefault() {}, stopPropagation() {} });
  assert.equal(wrapper.classList.contains("is-open"), true);
  const menu = wrapper.children[2];
  assert.equal(menu.hidden, false);
  assert.equal(menu.children.length, 2);

  menu.children[1].dispatchEvent({ type: "click", preventDefault() {}, stopPropagation() {} });
  assert.equal(select.value, "deleted");
  assert.equal(trigger.children[0].textContent, "Deleted");
  assert.deepEqual(dispatched, ["input", "change"]);
  assert.equal(menu.hidden, true);

  // Stylesheet and dark-mode primary button hygiene checks
  const html = read("index.html");
  assert.match(html, /styles\/harness-controls\.css/u);
  const awardCss = read("src/styles/award-ui.css");
  assert.doesNotMatch(awardCss, /--hx-primary-bg:\s*#eef0f4/u, "Dark Mode primary CTA must not be a harsh pure-white brick");
});
