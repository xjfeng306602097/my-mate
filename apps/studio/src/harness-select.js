// Linear / Codex-grade custom select dropdown progressive enhancer.
// Replaces clunky OS-native <select> boxes and popups with crisp, themed
// floating dropdown menus while keeping the underlying <select> synchronized
// so all existing `data-field`, `change` listeners, and unit tests stay intact.

const CHECK_SVG =
  '<svg class="hx-select-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 4.5"/></svg>';

const CHEVRON_SVG =
  '<svg class="hx-select-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 6.25 8 9.75 11.5 6.25"/></svg>';

let activeOpenSelect = null;
let globalListenersInstalled = false;

function closeActiveSelect({ returnFocus = false } = {}) {
  if (!activeOpenSelect) return;
  const { wrapper, trigger, menu } = activeOpenSelect;
  wrapper.classList.remove("is-open");
  trigger.setAttribute("aria-expanded", "false");
  if (menu) menu.hidden = true;
  activeOpenSelect = null;
  if (returnFocus) trigger.focus?.({ preventScroll: true });
}

function installGlobalCloseListeners(doc = globalThis.document) {
  if (globalListenersInstalled || !doc?.addEventListener) return;
  globalListenersInstalled = true;
  doc.addEventListener("pointerdown", (event) => {
    if (!activeOpenSelect) return;
    if (activeOpenSelect.wrapper.contains?.(event.target)) return;
    closeActiveSelect();
  });
  doc.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && activeOpenSelect) {
      event.preventDefault();
      event.stopPropagation();
      closeActiveSelect({ returnFocus: true });
    }
  }, true);
}

function readSelectOptions(select) {
  return [...(select?.options || [])].map((option) => ({
    value: option.value,
    label: option.textContent || option.label || option.value,
    disabled: Boolean(option.disabled),
    selected: Boolean(option.selected),
  }));
}

function syncTriggerLabel(select, labelEl, trigger) {
  const options = readSelectOptions(select);
  const current = options.find((opt) => opt.value === select.value) || options[0] || { label: "" };
  labelEl.textContent = current.label;
  trigger.disabled = Boolean(select.disabled);
  trigger.title = current.label;
}

function buildMenuOptions(doc, select, menu, onPick) {
  menu.innerHTML = "";
  const options = readSelectOptions(select);
  for (const item of options) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = `hx-select-option${item.value === select.value ? " is-selected" : ""}`;
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-selected", item.value === select.value ? "true" : "false");
    btn.dataset.value = item.value;
    if (item.disabled) btn.disabled = true;

    const textSpan = doc.createElement("span");
    textSpan.className = "hx-select-option-label";
    textSpan.textContent = item.label;
    btn.appendChild(textSpan);

    if (item.value === select.value) {
      const checkWrap = doc.createElement("span");
      checkWrap.className = "hx-select-option-mark";
      checkWrap.innerHTML = CHECK_SVG;
      btn.appendChild(checkWrap);
    }

    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!item.disabled) onPick(item.value);
    });
    menu.appendChild(btn);
  }
}

function positionMenu(trigger, menu, win = globalThis.window) {
  if (!trigger?.getBoundingClientRect || !menu) return;
  const rect = trigger.getBoundingClientRect();
  const viewportHeight = Number(win?.innerHeight) || 900;
  const viewportWidth = Number(win?.innerWidth) || 1280;
  const spaceBelow = viewportHeight - rect.bottom;
  const openUpward = spaceBelow < 220 && rect.top > spaceBelow;
  const alignRight = rect.left + Math.max(rect.width, 200) > viewportWidth - 12 && rect.right > 200;
  menu.classList.toggle("is-upward", openUpward);
  menu.classList.toggle("is-align-right", alignRight);
}

/**
 * Enhances all standard single-value `<select>` elements inside `root` into
 * sleek custom floating dropdowns. Idempotent across re-renders.
 */
export function enhanceCustomSelects(root = globalThis.document) {
  if (!root || typeof root.querySelectorAll !== "function") return 0;
  const doc = root.ownerDocument || root;
  const win = doc?.defaultView || globalThis.window;
  if (typeof doc.createElement !== "function") return 0;

  if (activeOpenSelect && activeOpenSelect.wrapper?.isConnected === false) {
    activeOpenSelect = null;
  }

  installGlobalCloseListeners(doc);
  let count = 0;

  for (const select of root.querySelectorAll("select:not([multiple]):not([size])")) {
    if (select.dataset?.hxSelectEnhanced === "true") {
      const wrapper = select.closest?.(".hx-select");
      const labelEl = wrapper?.querySelector?.(".hx-select-value");
      const trigger = wrapper?.querySelector?.(".hx-select-trigger");
      if (labelEl && trigger) syncTriggerLabel(select, labelEl, trigger);
      continue;
    }
    const parent = select.parentNode;
    if (!parent) continue;

    select.dataset.hxSelectEnhanced = "true";

    const wrapper = doc.createElement("div");
    wrapper.className = "hx-select";
    if (select.className) {
      wrapper.dataset.originClass = select.className;
    }

    const trigger = doc.createElement("button");
    trigger.type = "button";
    trigger.className = "hx-select-trigger";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    const ariaLabel = select.getAttribute("aria-label");
    if (ariaLabel) trigger.setAttribute("aria-label", ariaLabel);

    const valueSpan = doc.createElement("span");
    valueSpan.className = "hx-select-value";

    const chevronWrap = doc.createElement("span");
    chevronWrap.className = "hx-select-icon";
    chevronWrap.innerHTML = CHEVRON_SVG;

    trigger.appendChild(valueSpan);
    trigger.appendChild(chevronWrap);

    const menu = doc.createElement("div");
    menu.className = "hx-select-menu";
    menu.setAttribute("role", "listbox");
    menu.hidden = true;

    const selectValue = (nextVal) => {
      const changed = select.value !== nextVal;
      select.value = nextVal;
      syncTriggerLabel(select, valueSpan, trigger);
      closeActiveSelect({ returnFocus: true });
      if (changed) {
        select.dispatchEvent(new Event("input", { bubbles: true }));
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
    };

    const openMenu = () => {
      if (trigger.disabled) return;
      if (activeOpenSelect && activeOpenSelect.wrapper !== wrapper) {
        closeActiveSelect();
      }
      buildMenuOptions(doc, select, menu, selectValue);
      positionMenu(trigger, menu, win);
      menu.hidden = false;
      wrapper.classList.add("is-open");
      trigger.setAttribute("aria-expanded", "true");
      activeOpenSelect = { wrapper, trigger, menu, select };
      const selectedBtn = menu.querySelector(".hx-select-option.is-selected") || menu.querySelector(".hx-select-option:not(:disabled)");
      selectedBtn?.focus?.({ preventScroll: true });
    };

    trigger.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (wrapper.classList.contains("is-open")) closeActiveSelect();
      else openMenu();
    });

    trigger.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openMenu();
      }
    });

    menu.addEventListener("keydown", (event) => {
      const options = [...menu.querySelectorAll(".hx-select-option:not(:disabled)")];
      if (!options.length) return;
      const idx = options.indexOf(doc.activeElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        options[(idx + 1 + options.length) % options.length]?.focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        options[(idx - 1 + options.length) % options.length]?.focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        options[0]?.focus();
      } else if (event.key === "End") {
        event.preventDefault();
        options[options.length - 1]?.focus();
      } else if (event.key === "Tab") {
        closeActiveSelect();
      }
    });

    select.addEventListener("change", () => syncTriggerLabel(select, valueSpan, trigger));
    select.classList.add("hx-select-native");
    select.setAttribute("tabindex", "-1");
    select.setAttribute("aria-hidden", "true");

    parent.insertBefore(wrapper, select);
    wrapper.appendChild(trigger);
    wrapper.appendChild(select);
    wrapper.appendChild(menu);
    syncTriggerLabel(select, valueSpan, trigger);
    count += 1;
  }

  return count;
}
