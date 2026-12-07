// Harness 3-state color scheme controller (system / light / dark).
// Coordinates with the early-paint bootstrap in src/ui-theme.js and works
// gracefully in tests or environments where window.__myMateColorScheme is absent.

export const COLOR_SCHEME_STORAGE_KEY = "my-mate.color-scheme";
export const COLOR_SCHEME_OPTIONS = Object.freeze(["system", "light", "dark"]);

const SCHEME_META = Object.freeze({
  system: {
    id: "system",
    label: "System",
    shortLabel: "Auto",
    title: "Appearance: Follow system (click to switch)",
  },
  light: {
    id: "light",
    label: "Light",
    shortLabel: "Light",
    title: "Appearance: Light mode (click to switch)",
  },
  dark: {
    id: "dark",
    label: "Dark",
    shortLabel: "Dark",
    title: "Appearance: Dark mode (click to switch)",
  },
});

function defaultEscapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function normalizeColorSchemePreference(value) {
  return value === "light" || value === "dark" || value === "system" ? value : "system";
}

function readSystemDark(win = globalThis.window) {
  try {
    return Boolean(win?.matchMedia?.("(prefers-color-scheme: dark)")?.matches);
  } catch {
    return false;
  }
}

export function resolveColorScheme(preference, win = globalThis.window) {
  const normalized = normalizeColorSchemePreference(preference);
  if (normalized === "light" || normalized === "dark") return normalized;
  return readSystemDark(win) ? "dark" : "light";
}

export function getColorSchemeState(win = globalThis.window, doc = globalThis.document) {
  const api = win?.__myMateColorScheme;
  if (api && typeof api.getPreference === "function" && typeof api.getResolved === "function") {
    const preference = normalizeColorSchemePreference(api.getPreference());
    const resolved = api.getResolved() === "dark" ? "dark" : "light";
    return { preference, resolved };
  }
  let stored = doc?.documentElement?.getAttribute?.("data-color-scheme-pref") || "system";
  try {
    const fromStorage = win?.localStorage?.getItem?.(COLOR_SCHEME_STORAGE_KEY);
    if (fromStorage) stored = fromStorage;
  } catch {
    // Ignore storage restriction.
  }
  const preference = normalizeColorSchemePreference(stored);
  const resolved = resolveColorScheme(preference, win);
  return { preference, resolved };
}

export function setColorSchemePreference(nextPreference, win = globalThis.window, doc = globalThis.document) {
  const normalized = normalizeColorSchemePreference(nextPreference);
  const api = win?.__myMateColorScheme;
  if (api && typeof api.setPreference === "function") {
    return api.setPreference(normalized);
  }
  try {
    win?.localStorage?.setItem?.(COLOR_SCHEME_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage restriction.
  }
  const resolved = resolveColorScheme(normalized, win);
  const root = doc?.documentElement;
  if (root && typeof root.setAttribute === "function") {
    root.setAttribute("data-color-scheme-pref", normalized);
    root.setAttribute("data-color-scheme", resolved);
    if (root.style) root.style.colorScheme = resolved;
  }
  return { preference: normalized, resolved };
}

export function cycleColorSchemePreference(win = globalThis.window, doc = globalThis.document) {
  const current = getColorSchemeState(win, doc).preference;
  const nextIndex = (COLOR_SCHEME_OPTIONS.indexOf(current) + 1) % COLOR_SCHEME_OPTIONS.length;
  return setColorSchemePreference(COLOR_SCHEME_OPTIONS[nextIndex], win, doc);
}

function themeGlyphSvg(mode) {
  if (mode === "dark") {
    return '<svg class="harness-theme-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 10.1A5.5 5.5 0 0 1 5.9 2.8a5.6 5.6 0 1 0 7.3 7.3Z"/></svg>';
  }
  if (mode === "light") {
    return '<svg class="harness-theme-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="2.8"/><path d="M8 1.6v1.4M8 13v1.4M1.6 8H3M13 8h1.4M3.5 3.5l1 1M11.5 11.5l1 1M12.5 3.5l-1 1M4.5 11.5l-1 1"/></svg>';
  }
  return '<svg class="harness-theme-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M8 2.5v11A5.5 5.5 0 0 0 8 2.5Z" fill="currentColor" stroke="none"/></svg>';
}

/**
 * Renders the compact 3-state appearance toggle button placed in the sidebar
 * footer alongside Settings.
 */
export function renderSidebarThemeSwitcher({
  schemeState = getColorSchemeState(),
  escapeHtml = defaultEscapeHtml,
} = {}) {
  const pref = normalizeColorSchemePreference(schemeState?.preference);
  const resolved = schemeState?.resolved === "dark" ? "dark" : "light";
  const meta = SCHEME_META[pref] || SCHEME_META.system;
  const label = pref === "system" ? `Auto (${resolved === "dark" ? "Dark" : "Light"})` : meta.label;
  return (
    `<div class="harness-theme-segment" role="group" aria-label="Color theme" data-harness-theme-switcher>` +
    COLOR_SCHEME_OPTIONS.map((option) => {
      const item = SCHEME_META[option];
      const active = pref === option;
      return (
        `<button type="button" class="harness-theme-segment-btn${active ? " is-active" : ""}" ` +
        `data-action="set-color-scheme" data-scheme="${escapeHtml(option)}" ` +
        `aria-pressed="${active ? "true" : "false"}" ` +
        `title="${escapeHtml(item.label)} theme${option === "system" ? ` (${resolved})` : ""}" ` +
        `aria-label="${escapeHtml(item.label)} theme">` +
        `${themeGlyphSvg(option)}` +
        `<span>${escapeHtml(item.shortLabel)}</span>` +
        `</button>`
      );
    }).join("") +
    `<span class="visually-hidden" data-harness-theme-status>${escapeHtml(label)}</span>` +
    `</div>`
  );
}

/**
 * Renders a compact single-button theme cycler for narrow icon toolbars.
 */
export function renderCompactThemeCycleButton({
  schemeState = getColorSchemeState(),
  escapeHtml = defaultEscapeHtml,
} = {}) {
  const pref = normalizeColorSchemePreference(schemeState?.preference);
  const resolved = schemeState?.resolved === "dark" ? "dark" : "light";
  const meta = SCHEME_META[pref] || SCHEME_META.system;
  return (
    `<button type="button" class="icon-button harness-theme-cycle-btn" ` +
    `data-action="cycle-color-scheme" data-scheme-pref="${escapeHtml(pref)}" ` +
    `title="${escapeHtml(`${meta.title} — current: ${resolved} (Ctrl/Cmd+Shift+L)`)}" ` +
    `aria-label="${escapeHtml(`Switch appearance (${meta.label})`)}">` +
    `${themeGlyphSvg(pref)}` +
    `</button>`
  );
}

/**
 * Updates theme switcher controls in-place so toggling theme feels instant and
 * never causes a full DOM flicker.
 */
export function syncThemeSwitcherDom(doc = globalThis.document, win = globalThis.window) {
  if (!doc || typeof doc.querySelectorAll !== "function") return;
  const { preference, resolved } = getColorSchemeState(win, doc);
  for (const button of doc.querySelectorAll('[data-action="set-color-scheme"]')) {
    const active = button.dataset?.scheme === preference;
    button.classList?.toggle?.("is-active", active);
    button.setAttribute?.("aria-pressed", active ? "true" : "false");
  }
  for (const button of doc.querySelectorAll('[data-action="cycle-color-scheme"]')) {
    button.setAttribute?.("data-scheme-pref", preference);
    const meta = SCHEME_META[preference] || SCHEME_META.system;
    button.setAttribute?.("title", `${meta.title} — current: ${resolved} (Ctrl/Cmd+Shift+L)`);
    button.innerHTML = themeGlyphSvg(preference);
  }
  for (const status of doc.querySelectorAll("[data-harness-theme-status]")) {
    const meta = SCHEME_META[preference] || SCHEME_META.system;
    status.textContent = preference === "system" ? `Auto (${resolved === "dark" ? "Dark" : "Light"})` : meta.label;
  }
}
