export function handleComposerMenuKey(event) {
  const menu = event.target?.closest?.(".task-execution-options, .task-chat-model-picker");
  if (!menu) return false;
  if (event.key === "Escape" && menu.open) {
    event.preventDefault(); menu.open = false; menu.querySelector("summary")?.focus(); return true;
  }
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || event.target.matches?.("input, textarea, select")) return false;
  if (event.key === "Home" || event.key === "End") { if (!menu.open) return false; }
  const items = [...menu.querySelectorAll('[role="menuitem"]')].filter(item => !item.disabled && !item.hidden && !item.closest("[hidden]") && !item.closest("details:not([open]) .task-route-workflows-content"));
  if (!items.length) return false;
  event.preventDefault(); menu.open = true;
  const index = items.indexOf(event.target.closest('[role="menuitem"]'));
  const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : index < 0 ? event.key === "ArrowUp" ? items.length - 1 : 0 : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
  items[next].focus(); return true;
}
