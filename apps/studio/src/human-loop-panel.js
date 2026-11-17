const escape = value => String(value ?? "").replace(/[&<>"']/gu, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);

const isProcessing = item => ["queued", "running"].includes(item.state);

/**
 * The card above the message box where the user answers whatever an Agent is
 * waiting on, in place. It shows one request at a time and nothing at all once
 * the answer is in: the Agent carrying on is the confirmation.
 *
 * The draft text is deliberately not part of the markup, so typing never
 * re-renders the card.
 */
export function renderHumanLoopDock(requests = [], { resumed = "", error = "" } = {}) {
  const pending = requests.filter(item => !isProcessing(item));
  const active = pending.filter(item => item.state !== "deferred" || item.request_id === resumed);
  const top = active[0];
  if (!top) {
    if (!pending.length) return { html: "", attention: false, requestId: "" };
    return { attention: false, requestId: "", html: `<div class="human-loop-dock-head"><span class="human-loop-dock-dot" aria-hidden="true"></span><small>${pending.length} 项已暂缓，Agent 仍在等你的决定</small><button type="button" data-human-resume="${escape(pending[0].request_id)}">现在处理</button></div>` };
  }
  const workflow = top.source === "workflow_review";
  const more = pending.length > 1 ? ` · 还有 ${pending.length - 1} 项` : "";
  const options = top.options || [];
  const reply = (top.messages || []).filter(message => message.role !== "user").at(-1);
  return { attention: true, requestId: top.request_id, html: `<div class="human-loop-dock-head"><span class="human-loop-dock-dot" aria-hidden="true"></span><small>${workflow ? "需要你决定" : "需要你补充"}${more}</small></div>
    <p class="human-loop-dock-question">${escape(top.question)}</p>
    ${reply ? `<p class="human-loop-dock-reply"><small>Agent</small>${escape(reply.text)}</p>` : ""}
    ${options.length ? `<div class="human-loop-dock-options">${options.map(option => `<button type="button" data-human-option="${escape(option)}">${escape(option)}</button>`).join("")}</div>` : ""}
    <div class="human-loop-dock-answer"><textarea rows="1" data-human-draft aria-label="${workflow ? "你的决定或调整要求" : "你的回答"}" placeholder="${options.length ? "选一个选项，或直接写下你的要求" : workflow ? "写下你的决定或调整要求" : "写下你的回答"}，回车执行"></textarea><button type="button" class="primary" data-human-intent="continue">执行</button></div>
    <div class="human-loop-dock-foot"><p class="human-loop-dock-error" role="status">${escape(error || top.error || "")}</p><span><button type="button" data-human-intent="discuss">先讨论</button><button type="button" data-human-intent="defer">稍后处理</button></span></div>` };
}

export function installHumanLoopPanel({ getSessionId, request, onAnswered }) {
  const drafts = new Map();
  const errors = new Map();
  const submissions = new Map();
  let requests = [];
  let sessionId = "";
  let loading = false;
  let fingerprint = "";
  let lastRead = 0;
  let resumed = "";
  // Whether the user is working in the card. The app re-renders the page
  // around it, which detaches the card and silently drops focus.
  let wantsFocus = false;
  let selection = null;
  const draftKey = item => `${sessionId}:${item.request_id}:${item.revision}`;
  const current = requestId => requests.find(candidate => candidate.request_id === requestId);

  const dock = document.createElement("section");
  dock.setAttribute("aria-label", "Agent 在等你");
  const field = () => dock.querySelector("[data-human-draft]");
  const fit = area => { area.style.height = "auto"; area.style.height = `${Math.min(area.scrollHeight, 132)}px`; };

  const syncDock = () => {
    const composer = document.querySelector(".task-chat-composer");
    const shown = current(dock.dataset.request);
    const view = renderHumanLoopDock(requests, { resumed, error: shown ? errors.get(shown.request_id) : "" });
    const next = renderHumanLoopDock(requests, { resumed, error: errors.get(view.requestId) });
    if (!composer || !next.html) { if (dock.isConnected) dock.remove(); return; }
    const className = `human-loop-dock${next.attention ? " needs-attention" : ""}`;
    if (dock.className !== className) dock.className = className;
    if (dock.dataset.view !== next.html) {
      dock.dataset.view = next.html;
      dock.dataset.request = next.requestId;
      dock.innerHTML = next.html;
      const item = current(next.requestId);
      const area = field();
      if (area && item) { area.value = drafts.get(draftKey(item)) || ""; fit(area); }
    }
    const reattached = dock.nextElementSibling !== composer;
    if (reattached) composer.before(dock);
    const area = field();
    if (area && wantsFocus && document.activeElement !== area && (reattached || document.activeElement === document.body)) {
      area.focus({ preventScroll: true });
      if (selection) area.setSelectionRange(selection[0], selection[1]);
    }
  };

  const refresh = async (force = false) => {
    const active = getSessionId() || "";
    if (active !== sessionId) { sessionId = active; requests = []; fingerprint = ""; lastRead = 0; resumed = ""; wantsFocus = false; }
    syncDock();
    if (!active || loading || (!force && Date.now() - lastRead < (requests.length ? 2000 : 6000))) return;
    loading = true;
    try {
      const result = await request(`/api/sessions/${encodeURIComponent(active)}/human-interactions`);
      if (active !== getSessionId()) return;
      lastRead = Date.now();
      const next = JSON.stringify(result.requests || []);
      requests = result.requests || [];
      if (next !== fingerprint) { fingerprint = next; syncDock(); }
    } catch { lastRead = Date.now(); }
    finally { loading = false; }
  };

  const submit = async (intent) => {
    const item = current(dock.dataset.request);
    if (!item || isProcessing(item)) return;
    const text = (field()?.value ?? drafts.get(draftKey(item)) ?? "").trim();
    if (intent !== "defer" && !text) { errors.set(item.request_id, "先写下你的回答，或选一个选项。"); syncDock(); field()?.focus(); return; }
    const signature = JSON.stringify([item.request_id, item.revision, intent, text]);
    const idempotencyKey = submissions.get(signature) || `human:${crypto.randomUUID()}`;
    submissions.set(signature, idempotencyKey);
    const previousState = item.state;
    const key = draftKey(item);
    // Take the card away at once: the answer is on its way and the next thing
    // the user should see is the Agent working, not this form.
    item.state = intent === "defer" ? "deferred" : "queued";
    if (resumed === item.request_id) resumed = "";
    errors.delete(item.request_id);
    wantsFocus = false;
    syncDock();
    try {
      await request(`/api/sessions/${encodeURIComponent(sessionId)}/human-interactions/${encodeURIComponent(item.request_id)}/respond`, { method: "POST", body: JSON.stringify({ intent, text, expected_revision: item.revision, idempotency_key: idempotencyKey }) });
      drafts.delete(key);
      if (intent !== "defer") onAnswered?.(sessionId);
      await refresh(true);
    } catch (error) {
      // Not sent: bring the form back with what was typed and say why.
      item.state = previousState;
      if (previousState === "deferred") resumed = item.request_id;
      drafts.set(key, text);
      errors.set(item.request_id, error.message || "没有发送成功，请重试。");
      dock.dataset.view = "";
      syncDock();
      await refresh(true);
    }
  };

  dock.addEventListener("input", event => {
    if (!event.target.matches("[data-human-draft]")) return;
    const item = current(dock.dataset.request);
    if (item) drafts.set(draftKey(item), event.target.value);
    selection = [event.target.selectionStart, event.target.selectionEnd];
    fit(event.target);
  });
  dock.addEventListener("focusin", event => { if (event.target.matches("[data-human-draft]")) wantsFocus = true; });
  dock.addEventListener("keyup", event => { if (event.target.matches("[data-human-draft]")) selection = [event.target.selectionStart, event.target.selectionEnd]; });
  dock.addEventListener("keydown", event => {
    if (!event.target.matches("[data-human-draft]")) return;
    if (event.key === "Tab") wantsFocus = false;
    if (event.key === "Escape") { wantsFocus = false; event.target.blur(); }
    // Enter sends; Shift+Enter is a new line; never send mid-composition (IME).
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); void submit("continue"); }
  });
  dock.addEventListener("click", event => {
    const resume = event.target.closest("[data-human-resume]");
    if (resume) { resumed = resume.dataset.humanResume; wantsFocus = true; syncDock(); field()?.focus(); return; }
    const option = event.target.closest("[data-human-option]");
    if (option) {
      const item = current(dock.dataset.request);
      const area = field();
      if (!item || !area) return;
      area.value = option.dataset.humanOption;
      drafts.set(draftKey(item), area.value);
      fit(area);
      area.focus();
      area.setSelectionRange(area.value.length, area.value.length);
      return;
    }
    const intent = event.target.closest("[data-human-intent]");
    if (intent) void submit(intent.dataset.humanIntent);
  });
  const onPointerDown = event => { if (!dock.contains(event.target)) wantsFocus = false; };
  document.addEventListener("pointerdown", onPointerDown, true);

  // The app replaces the conversation DOM as a reply streams. Put the card
  // back in the same task so it never blinks; other bookkeeping can wait a frame.
  let syncFrame = 0;
  const observer = new MutationObserver(() => {
    if (dock.dataset.view && !dock.isConnected) syncDock();
    if (syncFrame) return;
    syncFrame = requestAnimationFrame(() => { syncFrame = 0; syncDock(); });
  });
  observer.observe(document.querySelector("#app") || document.body, { childList: true, subtree: true });
  // Polling is only the fallback: the app nudges on conversation events, so a
  // new question shows at once instead of after the next poll.
  const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 1000);
  const onVisible = () => { if (!document.hidden) void refresh(true); };
  document.addEventListener("visibilitychange", onVisible);
  let nudgeTimer = 0;
  const nudge = () => {
    if (nudgeTimer) return;
    nudgeTimer = setTimeout(() => { nudgeTimer = 0; void refresh(true); }, 120);
  };
  void refresh(true);
  return { refresh, nudge, destroy: () => { observer.disconnect(); clearInterval(timer); clearTimeout(nudgeTimer); cancelAnimationFrame(syncFrame); document.removeEventListener("visibilitychange", onVisible); document.removeEventListener("pointerdown", onPointerDown, true); dock.remove(); } };
}
