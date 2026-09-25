import DOMPurify from "/node_modules/dompurify/dist/purify.es.mjs";
import hljs from "/node_modules/@highlightjs/cdn-assets/es/highlight.min.js";
import { marked } from "/node_modules/marked/lib/marked.esm.js";
import mermaid from "/node_modules/mermaid/dist/mermaid.esm.min.mjs";

import { appendStructuredGenui } from "./genui-renderer.js";

const MERMAID_MIN_ZOOM = 0.5;
const MERMAID_MAX_ZOOM = 4;
export const MERMAID_ZOOM_STEP = 0.1;
let artifactMermaidRenderSequence = 0;

marked.setOptions({ gfm: true, breaks: true });
mermaid.initialize({
  startOnLoad: false,
  securityLevel: "strict",
  theme: "neutral",
  fontFamily: 'Inter, "Segoe UI", Arial, sans-serif',
  flowchart: { htmlLabels: false, useMaxWidth: false },
  sequence: { useMaxWidth: false },
});

export function createArtifactMarkdownRenderer({ escapeHtml }) {
  function artifactCodeLanguage(code) {
    const languageClass = [...code.classList].find((name) => name.startsWith("language-"));
    return languageClass ? languageClass.slice("language-".length).trim().toLowerCase() : "";
  }

  function looksLikeMermaidSource(value) {
    const firstMeaningfulLine = String(value || "")
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean) || "";
    return /^(?:%%|graph\s+(?:TB|TD|BT|RL|LR)\b|flowchart\s+(?:TB|TD|BT|RL|LR)\b|sequenceDiagram\b|classDiagram\b|stateDiagram(?:-v2)?\b|erDiagram\b|journey\b|gantt\b|pie\b|mindmap\b|timeline\b|gitGraph\b|quadrantChart\b|xychart-beta\b|block-beta\b|architecture-beta\b|packet-beta\b|kanban\b)/i.test(firstMeaningfulLine);
  }

  function createArtifactCodeToolbar(label, actions) {
    const toolbar = document.createElement("div");
    toolbar.className = "artifact-code-toolbar";
    const language = document.createElement("span");
    language.className = "artifact-code-language";
    language.textContent = label || "Code";
    const actionGroup = document.createElement("div");
    actionGroup.className = "artifact-code-actions";
    for (const action of actions) {
      const button = document.createElement("button");
      button.className = "artifact-code-action";
      button.type = "button";
      button.dataset.action = action.action;
      button.textContent = action.label;
      if (action.title) button.title = action.title;
      if (action.ariaLabel || action.title) button.setAttribute("aria-label", action.ariaLabel || action.title);
      actionGroup.append(button);
    }
    toolbar.append(language);
    if (actions.length) toolbar.append(actionGroup);
    return toolbar;
  }

  function createMermaidDiagram(source) {
    const diagram = document.createElement("section");
    diagram.className = "artifact-mermaid conversation-mermaid";
    diagram.dataset.mermaidStatus = "pending";
    diagram.dataset.mermaidScale = "1";
    diagram.dataset.mermaidPanX = "0";
    diagram.dataset.mermaidPanY = "0";
    diagram.dataset.mermaidDragging = "false";
    const toolbar = createArtifactCodeToolbar("Mermaid diagram", [
      { action: "zoom-mermaid-out", label: "−", title: "Zoom out", ariaLabel: "Zoom out Mermaid diagram" },
      { action: "zoom-mermaid-in", label: "+", title: "Zoom in", ariaLabel: "Zoom in Mermaid diagram" },
      { action: "reset-mermaid-viewport", label: "Reset", title: "Reset view", ariaLabel: "Reset Mermaid diagram view" },
      { action: "toggle-artifact-mermaid-source", label: "Source", title: "Show Mermaid source" },
    ]);
    const canvas = document.createElement("div");
    canvas.className = "artifact-mermaid-canvas";
    canvas.dataset.mermaidCanvas = "true";
    canvas.innerHTML = '<span class="artifact-mermaid-loading">Rendering diagram...</span>';
    const sourcePre = document.createElement("pre");
    sourcePre.className = "artifact-mermaid-source";
    sourcePre.hidden = true;
    const sourceCode = document.createElement("code");
    sourceCode.textContent = source;
    sourcePre.append(sourceCode);
    diagram.append(toolbar, canvas, sourcePre);
    return diagram;
  }

  function mermaidViewportState(diagram) {
    const scale = Number(diagram?.dataset.mermaidScale);
    const panX = Number(diagram?.dataset.mermaidPanX);
    const panY = Number(diagram?.dataset.mermaidPanY);
    return {
      scale: Number.isFinite(scale) ? Math.max(MERMAID_MIN_ZOOM, Math.min(MERMAID_MAX_ZOOM, scale)) : 1,
      panX: Number.isFinite(panX) ? panX : 0,
      panY: Number.isFinite(panY) ? panY : 0,
    };
  }

  function applyMermaidViewport(diagram) {
    const svg = diagram?.querySelector("[data-mermaid-canvas] svg");
    if (!svg) return;
    const { scale, panX, panY } = mermaidViewportState(diagram);
    svg.style.transformOrigin = "center center";
    svg.style.transform = `translate3d(${panX}px, ${panY}px, 0) scale(${scale})`;
  }

  function updateMermaidViewport(diagram, patch = {}) {
    if (!diagram) return;
    const current = mermaidViewportState(diagram);
    const scale = Number.isFinite(Number(patch.scale))
      ? Math.max(MERMAID_MIN_ZOOM, Math.min(MERMAID_MAX_ZOOM, Number(patch.scale)))
      : current.scale;
    const panX = Number.isFinite(Number(patch.panX)) ? Number(patch.panX) : current.panX;
    const panY = Number.isFinite(Number(patch.panY)) ? Number(patch.panY) : current.panY;
    diagram.dataset.mermaidScale = String(scale);
    diagram.dataset.mermaidPanX = String(panX);
    diagram.dataset.mermaidPanY = String(panY);
    applyMermaidViewport(diagram);
  }

  function resetMermaidViewport(diagram) {
    updateMermaidViewport(diagram, { scale: 1, panX: 0, panY: 0 });
  }

  function replaceMermaidCodeBlocks(root) {
    root.querySelectorAll?.("pre > code").forEach((code) => {
      const pre = code.parentElement;
      if (!pre) return;
      const source = code.textContent || "";
      const language = artifactCodeLanguage(code);
      if (language === "mermaid" || (!language && looksLikeMermaidSource(source))) pre.replaceWith(createMermaidDiagram(source));
    });
  }

  function renderMarkdown(value) {
    const dirty = marked.parse(String(value || ""), { async: false });
    const clean = DOMPurify.sanitize(dirty, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ["audio", "button", "embed", "form", "iframe", "img", "input", "object", "select", "source", "style", "textarea", "video"],
      FORBID_ATTR: ["style", "srcset"],
    });
    const template = document.createElement("template");
    template.innerHTML = clean;
    template.content.querySelectorAll("a").forEach((link) => {
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    });
    replaceMermaidCodeBlocks(template.content);
    return template.innerHTML;
  }

  function renderArtifactMarkdown(value) {
    const template = document.createElement("template");
    template.innerHTML = renderMarkdown(value);
    template.content.querySelectorAll("pre > code").forEach((code) => {
      const pre = code.parentElement;
      if (!pre) return;
      const source = code.textContent || "";
      const language = artifactCodeLanguage(code);
      if (language === "mermaid" || (!language && looksLikeMermaidSource(source))) {
        pre.replaceWith(createMermaidDiagram(source));
        return;
      }
      let highlighted;
      try {
        highlighted = language && hljs.getLanguage(language)
          ? hljs.highlight(source, { language, ignoreIllegals: true })
          : hljs.highlightAuto(source);
      } catch {
        highlighted = { value: escapeHtml(source), language: language || "text" };
      }
      code.className = "hljs";
      code.innerHTML = highlighted.value;
      const block = document.createElement("section");
      block.className = "artifact-code-block";
      block.append(createArtifactCodeToolbar(language || highlighted.language || "text", []));
      pre.replaceWith(block);
      block.append(pre);
    });
    return template.innerHTML;
  }

  async function hydrateArtifactMermaidDiagrams() {
    const diagrams = [...document.querySelectorAll('.artifact-mermaid[data-mermaid-status="pending"]')];
    for (const diagram of diagrams) {
      diagram.dataset.mermaidStatus = "rendering";
      const source = diagram.querySelector(".artifact-mermaid-source code")?.textContent || "";
      const canvas = diagram.querySelector("[data-mermaid-canvas]");
      if (!canvas || !source.trim()) {
        diagram.dataset.mermaidStatus = "error";
        continue;
      }
      const renderId = `artifact-mermaid-${++artifactMermaidRenderSequence}`;
      try {
        const result = await mermaid.render(renderId, source);
        if (!diagram.isConnected) continue;
        canvas.innerHTML = DOMPurify.sanitize(result.svg, { USE_PROFILES: { svg: true, svgFilters: true }, ADD_TAGS: ["foreignObject"] });
        result.bindFunctions?.(canvas);
        applyMermaidViewport(diagram);
        diagram.dataset.mermaidStatus = "ready";
      } catch (error) {
        if (!diagram.isConnected) continue;
        diagram.dataset.mermaidStatus = "error";
        canvas.innerHTML = `<div class="artifact-mermaid-error"><strong>Diagram could not be rendered.</strong><span>${escapeHtml(error instanceof Error ? error.message : "Invalid Mermaid syntax")}</span></div>`;
        const sourcePre = diagram.querySelector(".artifact-mermaid-source");
        if (sourcePre) sourcePre.hidden = false;
      }
    }
  }

  function hydrateStructuredGenuiBlocks(root = document) {
    root.querySelectorAll?.([
      ".conversation-markdown pre > code.language-genui",
      ".conversation-markdown pre > code.language-my-mate-genui",
    ].join(", ")).forEach((code) => {
      const pre = code.parentElement;
      if (!pre || pre.dataset.genuiHydrated === "true") return;
      pre.dataset.genuiHydrated = "true";
      const host = document.createElement("div");
      host.className = "genui-host";
      appendStructuredGenui(host, code.textContent || "", document);
      pre.replaceWith(host);
    });
  }

  function toggleArtifactMermaidSource(button) {
    const diagram = button.closest(".artifact-mermaid");
    const source = diagram?.querySelector(".artifact-mermaid-source");
    if (!source) return;
    source.hidden = !source.hidden;
    button.textContent = source.hidden ? "Source" : "Hide source";
    button.setAttribute("aria-expanded", String(!source.hidden));
  }

  return {
    hydrateArtifactMermaidDiagrams,
    hydrateStructuredGenuiBlocks,
    mermaidViewportState,
    renderArtifactMarkdown,
    renderMarkdown,
    resetMermaidViewport,
    toggleArtifactMermaidSource,
    updateMermaidViewport,
  };
}
