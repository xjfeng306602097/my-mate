const escape = value => String(value ?? "").replace(/[&<>"']/gu, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);

export function renderHumanLoopRequest(request, draft = "", error = "") {
  const processing = ["queued", "running"].includes(request.state);
  const workflow = request.source === "workflow_review";
  return `<article class="human-loop-request" data-human-request="${escape(request.request_id)}">
    <div class="human-loop-eyebrow">${workflow ? "WORKFLOW REVIEW" : "AGENT QUESTION"}<span>${processing ? request.explicit_rejection ? "已驳回 · 正在安排调整" : "已保存 · 正在处理" : request.state === "deferred" ? "已暂缓" : "等你决定"}</span></div>
    <h3>${escape(request.question)}</h3>
    <p class="human-loop-hint">${workflow ? "说说你的意见，Agent 会安排必要的调整，保留不受影响的成果。" : "你的回答会回到原 Agent 的上下文，无关任务继续执行。"}</p>
    ${(request.messages || []).map(message => `<div class="human-loop-message ${message.role === "user" ? "is-user" : ""}"><small>${message.role === "user" ? "你" : "Agent"}</small><p>${escape(message.text)}</p></div>`).join("")}
    ${(request.options || []).length ? `<div class="human-loop-options">${request.options.map(option => `<button type="button" data-human-option="${escape(option)}">${escape(option)}</button>`).join("")}</div>` : ""}
    <label class="human-loop-label" for="human-answer-${escape(request.request_id)}">补充信息或调整要求</label>
    <textarea id="human-answer-${escape(request.request_id)}" data-human-draft placeholder="例如：只调整前端布局，接口保持不变。" ${processing ? "disabled" : ""}>${escape(draft)}</textarea>
    <p class="human-loop-error" role="status">${escape(error || request.error || "")}</p>
    <div class="human-loop-actions"><button type="button" data-human-intent="defer" ${processing ? "disabled" : ""}>暂不决定</button><button type="button" data-human-intent="discuss" ${processing ? "disabled" : ""}>先讨论</button><button type="button" class="primary" data-human-intent="continue" ${processing ? "disabled" : ""}>${processing ? "处理意见中…" : "按此继续"}</button></div>
    <p class="human-loop-footnote">讨论不会派工或修改文件；继续也不会扩大工具权限。</p>
  </article>`;
}

export function installHumanLoopPanel({ getSessionId, request }) {
  const host = document.createElement("div");
  host.className = "human-loop-host";
  document.body.append(host);
  const drafts = new Map();
  const errors = new Map();
  const submissions = new Map();
  let requests = [];
  let sessionId = "";
  let open = false;
  let loading = false;
  let returnFocus = null;
  let fingerprint = "";
  let lastRead = 0;
  const draftKey = item => `${sessionId}:${item.request_id}:${item.revision}`;
  const render = () => {
    host.innerHTML = open ? `<div class="human-loop-backdrop" data-human-close></div><section class="human-loop-panel" role="dialog" aria-modal="true" aria-label="Human Loop 人机协作"><header><div><small>HUMAN + AGENT</small><h2>一起决定下一步</h2></div><button type="button" data-human-close aria-label="关闭协作面板">✕</button></header><div class="human-loop-scroll">${requests.length ? requests.map(item => renderHumanLoopRequest(item, drafts.get(draftKey(item)) || "", errors.get(item.request_id))).join("") : '<p class="human-loop-empty" role="status">意见已保存。Agent 将在原流程中继续，你可以关闭面板。</p>'}</div></section>` : "";
    host.hidden = !open;
    syncEntry();
  };
  const syncEntry = () => {
    const header = document.querySelector(".task-conversation-header-actions");
    if (!header) return;
    let entry = header.querySelector("[data-human-open]");
    if (!entry) {
      entry = document.createElement("button");
      entry.type = "button";
      entry.dataset.humanOpen = "";
      entry.className = "human-loop-entry";
      entry.addEventListener("click", () => { returnFocus = entry; open = true; render(); host.querySelector("[data-human-close]")?.focus(); });
      header.prepend(entry);
    }
    const processing = requests.length > 0 && requests.every(item => ["queued", "running"].includes(item.state));
    const label = `${processing ? "Agent 正在处理意见" : "需要你参与"}${requests.length ? ` · ${requests.length}` : ""}`;
    if (entry.textContent !== label) entry.textContent = label;
    entry.hidden = requests.length === 0;
    entry.setAttribute("aria-expanded", String(open));
  };
  const refresh = async (force = false) => {
    const current = getSessionId() || "";
    if (current !== sessionId) { sessionId = current; requests = []; open = false; fingerprint = ""; lastRead = 0; render(); }
    syncEntry();
    if (!current || loading || (!force && Date.now() - lastRead < (requests.length ? 2000 : 6000))) return;
    loading = true;
    try {
      const result = await request(`/api/sessions/${encodeURIComponent(current)}/human-interactions`);
      if (current !== getSessionId()) return;
      lastRead = Date.now();
      const next = JSON.stringify(result.requests || []);
      requests = result.requests || [];
      if (next !== fingerprint) { fingerprint = next; render(); }
    } catch { lastRead = Date.now(); }
    finally { loading = false; }
  };
  const close = () => { open = false; render(); returnFocus?.focus(); };
  host.addEventListener("input", event => {
    const article = event.target.closest("[data-human-request]");
    const item = requests.find(candidate => candidate.request_id === article?.dataset.humanRequest);
    if (item && event.target.matches("[data-human-draft]")) drafts.set(draftKey(item), event.target.value);
  });
  host.addEventListener("click", async event => {
    if (event.target.closest("[data-human-close]")) { close(); return; }
    const article = event.target.closest("[data-human-request]");
    const item = requests.find(candidate => candidate.request_id === article?.dataset.humanRequest);
    if (!item) return;
    const option = event.target.closest("[data-human-option]");
    if (option) { drafts.set(draftKey(item), option.dataset.humanOption); render(); return; }
    const button = event.target.closest("[data-human-intent]");
    if (!button || ["queued", "running"].includes(item.state)) return;
    const intent = button.dataset.humanIntent;
    const text = drafts.get(draftKey(item)) || "";
    if (intent !== "defer" && !text.trim()) { errors.set(item.request_id, "请先填写你的意见或回答。"); render(); return; }
    const signature = JSON.stringify([item.request_id, item.revision, intent, text]);
    const idempotencyKey = submissions.get(signature) || `human:${crypto.randomUUID()}`;
    submissions.set(signature, idempotencyKey);
    const previousState = item.state;
    item.state = "queued";
    errors.delete(item.request_id);
    render();
    try {
      await request(`/api/sessions/${encodeURIComponent(sessionId)}/human-interactions/${encodeURIComponent(item.request_id)}/respond`, { method: "POST", body: JSON.stringify({ intent, text, expected_revision: item.revision, idempotency_key: idempotencyKey }) });
      drafts.delete(draftKey(item));
      await refresh(true);
    } catch (error) { item.state = previousState; errors.set(item.request_id, error.message || "提交失败，请重试。"); render(); }
  });
  host.addEventListener("keydown", event => {
    if (event.key === "Escape") { event.preventDefault(); close(); }
    if (event.key !== "Tab") return;
    const focusable = [...host.querySelectorAll("button:not([disabled]),textarea:not([disabled])")];
    const first = focusable[0];
    const last = focusable.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  });
  const observer = new MutationObserver(syncEntry);
  observer.observe(document.querySelector("#app") || document.body, { childList: true, subtree: true });
  const timer = setInterval(() => { void refresh(); }, 1000);
  void refresh(true);
  return { refresh, destroy: () => { observer.disconnect(); clearInterval(timer); host.remove(); } };
}
