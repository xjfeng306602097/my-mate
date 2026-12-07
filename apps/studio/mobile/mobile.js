const $ = id => document.getElementById(id);
const native = window.MyMateAndroid;
const linkModule = native ? await import("./link-mobile.js") : null;
let phone = null, linkUI = null;
let csrf = "", deviceId = "", sessionId = "", socket = null, reconnectTimer = null, reconnectAttempt = 0, generation = 0;
let modelReady = false;
let listRequest = 0;
let checkpointStatus = null;
let messages = [], beforeMessage = null, olderAvailable = false, cursor = 0, activeRequest = "", activeText = "", pending = null, historyTimer = null, historyLoading = false;
let approvalRequest = 0;
const submittingApprovals = new Set();
const bufferedEvents = new Map();
const phases = { accepted: "电脑已接收任务", starting: "正在准备执行", responding: "模型正在回复", waiting_provider: "正在等待模型服务", retrying: "模型服务暂时繁忙，正在重试", interrupting: "正在安全停止并保存进度" };
const statusLabels = { active: "进行中", running: "正在执行", queued: "排队中", completed: "已完成", failed: "执行失败", cancelled: "已停止", waiting_approval: "等待审批", waiting_human: "等待你处理", draft: "待继续", ready: "可继续" };
const stored = (key, value) => { try { const storage = native ? localStorage : sessionStorage; if (value === undefined) return storage.getItem(key); value === null ? storage.removeItem(key) : storage.setItem(key, value); } catch {} return null; };
const key = part => `my-mate.remote.${deviceId}.${sessionId}.${part}`;
function error(message = "") { $("error").textContent = message; $("error").hidden = !message; }
function connection(label) {
  $("connection").textContent = label;
  $("connection").dataset.state = label === "已连接电脑" ? "connected" : "";
}
function show(page) {
  document.body.dataset.screen = page;
  for (const id of ["link", "pairing", "sessions", "chat"]) $(id).hidden = id !== page;
  $("back").hidden = page !== "chat";
  $("logout").hidden = !csrf || page !== "sessions";
}
function unlink() {
  disconnect(); generation++; csrf = "";
  if (phone) {
    stored(`my-mate.remote.${deviceId}.last`, null);
    history.replaceState(null, "", location.pathname);
    sessionId = "";
    phone.forget();
    linkUI.controls();
  }
  show(phone ? "link" : "pairing"); connection("需要配对");
}
async function api(path, options = {}) {
  const request = { ...options, cache: "no-store", headers: { "content-type": "application/json", ...(options.method ? { "x-csrf-token": csrf } : {}) } };
  let response;
  try { response = phone ? await phone.request(path, request) : await fetch(path, request); }
  catch (cause) {
    if (!navigator.onLine) throw new Error("手机已离线，请检查网络后重试。");
    if (cause instanceof TypeError) throw new Error("暂时连不上电脑，请确认电脑上的 My Mate 正在运行。");
    throw cause;
  }
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401 && path !== "/remote/pair") unlink();
    const message = response.status >= 500 ? "暂时连不上电脑，请确认电脑上的 My Mate 正在运行。" : "操作未完成，请稍后重试。";
    throw Object.assign(new Error(result?.message || message), { status: response.status });
  }
  if (!result) throw new Error("电脑返回的数据无法读取，请重试。");
  return result;
}
function run(action) { return async event => { event?.preventDefault(); error(); try { await action(event); } catch (e) { error(e.message); } }; }
function time(value) { const date = new Date(value); return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }); }
function textMessage(record) { return typeof record.content === "string" ? record.content : record.content?.text || record.content?.message || ""; }
function artifactsFor(record) {
  const refs = [record.content?.artifacts, record.content?.output_artifacts].flatMap(items => Array.isArray(items) ? items : []);
  if (record.kind === "artifact_card") refs.push(record.content);
  for (const match of String(textMessage(record)).matchAll(/\/api\/sessions\/([A-Za-z0-9_-]+)\/artifacts\/([A-Za-z0-9_-]+)\/download/g)) {
    if (match[1] === sessionId) refs.push({ artifact_id: match[2] });
  }
  return [...new Map(refs.filter(item => item && typeof item.artifact_id === "string").map(item => [item.artifact_id, item])).values()];
}
function renderMessages() {
  const scroller = $("chat-scroll");
  const following = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 120;
  const fragment = document.createDocumentFragment();
  for (const record of messages) {
    const text = textMessage(record);
    const artifacts = artifactsFor(record);
    if (!text && !artifacts.length) continue;
    const item = document.createElement("article"); item.className = `message ${record.role === "user" ? "user" : "assistant"}`;
    const author = document.createElement("span"); author.className = "message-author"; author.textContent = `${record.role === "user" ? "你" : "My Mate"} · ${time(record.created_at)}`;
    const content = document.createElement("div"); content.className = "message-text"; content.textContent = text;
    item.append(author);
    if (text) item.append(content);
    // Only canonical, session-bound download endpoints become links.
    for (const artifact of artifacts) {
      const id = artifact.artifact_id;
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(id)) continue;
      const path = `/remote/api/sessions/${sessionId}/artifacts/${id}/download`;
      const label = artifact.name || artifact.file_name || "下载产物";
      const link = document.createElement("a"); link.href = path; link.className = "artifact-link"; link.textContent = `下载 ${label}`;
      if (artifact.name || artifact.file_name) link.download = label;
      if (phone) link.addEventListener("click", run(() => linkModule.saveArtifact(phone, path, label)));
      item.append(link);
    }
    fragment.append(item);
  }
  $("messages").replaceChildren(fragment);
  if (following) scrollToLatest();
}
function scrollToLatest() { const scroller = $("chat-scroll"); scroller.scrollTop = scroller.scrollHeight; }
function renderLive() {
  const scroller = $("chat-scroll");
  const follow = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 120;
  const connected = socket?.readyState === WebSocket.OPEN;
  $("live").hidden = !activeRequest;
  $("live-text").textContent = activeText || "正在电脑上执行…";
  $("stop").hidden = !activeRequest;
  $("send").disabled = !modelReady || Boolean(activeRequest) || !connected || Boolean(pending) || !$("draft").value.trim();
  $("resume").disabled = !modelReady || Boolean(activeRequest) || !connected || Boolean(pending);
  $("stop").disabled = !connected;
  $("retry").disabled = !connected;
  $("composer-hint").textContent = historyLoading ? "正在读取会话" : !connected ? "等待连接，草稿会保留" : !modelReady ? "请在电脑端选择模型" : "";
  if (follow && activeRequest) scrollToLatest();
}
function disconnect() {
  clearTimeout(reconnectTimer); clearTimeout(historyTimer);
  const old = socket; socket = null; if (old) { old.onclose = null; old.close(); }
  renderLive();
}
async function listSessions() {
  const requestId = ++listRequest, currentDevice = deviceId;
  const query = $("search").value.trim();
  $("session-list").setAttribute("aria-busy", "true");
  let data;
  try { data = await api(`/remote/api/sessions?q=${encodeURIComponent(query)}`); }
  finally { if (requestId === listRequest) $("session-list").setAttribute("aria-busy", "false"); }
  if (requestId !== listRequest || currentDevice !== deviceId || !csrf) return;
  const fragment = document.createDocumentFragment();
  for (const item of data.items || []) {
    const row = document.createElement("button"); row.className = "session-row";
    const title = document.createElement("strong"); title.textContent = item.title || "未命名会话";
    const meta = document.createElement("span"); meta.className = "session-meta";
    const status = document.createElement("span"); status.textContent = statusLabels[item.status] || "可继续";
    if (["waiting_approval", "waiting_human"].includes(item.status)) status.dataset.priority = "action";
    const date = document.createElement("span"); date.textContent = time(item.updated_at);
    meta.append(status, date); row.append(title, meta); row.addEventListener("click", run(() => openSession(item))); fragment.append(row);
  }
  if (!fragment.childNodes.length) { const empty = document.createElement("p"); empty.className = "empty"; empty.textContent = query ? "没有匹配的会话" : "还没有会话。先在电脑端创建一条会话。"; fragment.append(empty); }
  $("session-list").replaceChildren(fragment);
  if (!sessionId) connection("已连接电脑");
}
async function syncHistory(older = false) {
  const current = sessionId, epoch = generation;
  const data = await api(`/remote/api/sessions/${current}/messages${older && beforeMessage ? `?before=${encodeURIComponent(beforeMessage)}` : ""}`);
  if (generation !== epoch || current !== sessionId) return;
  const merged = new Map((older ? [...(data.items || []), ...messages] : [...messages, ...(data.items || [])]).map(item => [item.message_id, item]));
  messages = [...merged.values()].filter(item => item.kind === "text" || item.kind === "artifact_card" || item.content?.artifacts?.length || item.content?.output_artifacts?.length);
  messages.sort((a, b) => a.created_at.localeCompare(b.created_at));
  if (older || !beforeMessage) { beforeMessage = data.next_before_message_id; olderAvailable = data.has_more; }
  $("older").hidden = !olderAvailable;
  const scroller = $("chat-scroll");
  const previousHeight = scroller.scrollHeight, previousTop = scroller.scrollTop;
  renderMessages();
  if (older) scroller.scrollTop = previousTop + scroller.scrollHeight - previousHeight;
}
function scheduleHistory() {
  clearTimeout(historyTimer);
  historyTimer = setTimeout(() => { if (sessionId) void syncHistory().catch(e => error(e.message)); }, 180);
}
function send(command) { if (socket?.readyState !== WebSocket.OPEN) throw new Error("手机正在重新连接，请等连接恢复后再操作。"); socket.send(JSON.stringify(command)); }
function attach(after = cursor) { send({ type: "conversation.attach", after_sequence: after }); }
function applyEvent(event) {
  if (event.type === "conversation.started") {
    checkpointStatus = "running";
    activeRequest = event.request_id; activeText = ""; $("resume").hidden = true;
    if (event.user_message) { messages = [...new Map([...messages, event.user_message].map(item => [item.message_id, item])).values()]; renderMessages(); }
    $("task-status").textContent = "电脑正在执行";
  } else if (event.type === "conversation.delta" && event.request_id === activeRequest) activeText += event.delta || "";
  else if (event.type === "conversation.phase" && event.request_id === activeRequest) { if (event.phase === "retrying") activeText = ""; $("task-status").textContent = phases[event.phase] || "电脑正在执行"; }
  else if (event.type === "conversation.desktop_action" || event.type === "conversation.approval_resolved") void loadApprovals(false).catch(() => {});
  else if (["conversation.completed", "conversation.interrupted", "conversation.blocked", "conversation.error"].includes(event.type)) {
    if (!activeRequest || event.request_id === activeRequest) {
      checkpointStatus = event.type === "conversation.completed" ? "completed" : event.type === "conversation.interrupted" ? "resumable" : "blocked";
      activeRequest = ""; activeText = "";
      $("task-status").textContent = event.type === "conversation.completed" ? "本轮已完成" : event.type === "conversation.interrupted" ? "已停止，进度已保存" : event.message || "需要你处理";
      $("resume").hidden = !["conversation.interrupted", "conversation.blocked"].includes(event.type);
    }
    if (pending?.request_id === event.request_id) {
      if (event.type === "conversation.error" && pending.content && !$("draft").value) { $("draft").value = pending.content; stored(key("draft"), pending.content); }
      pending = null; stored(key("pending"), null); $("retry-box").hidden = true;
    }
    if (event.assistant_message) { messages = [...new Map([...messages, event.assistant_message].map(item => [item.message_id, item])).values()]; renderMessages(); }
    if (event.type === "conversation.error") error(event.message || "操作未完成，请核对会话状态。");
    scheduleHistory();
  }
  renderLive();
}
async function handleEvent(event, epoch) {
  if (generation !== epoch) return;
  if (event.type === "conversation.active") {
    activeRequest = event.request_id; activeText = event.partial_text || "";
    cursor = Math.max(cursor, event.latest_sequence || 0);
    for (const sequence of bufferedEvents.keys()) if (sequence <= cursor) bufferedEvents.delete(sequence);
    $("task-status").textContent = phases[event.phase?.phase] || "电脑正在执行";
    $("resume").hidden = true; renderLive(); return;
  }
  if (event.type === "conversation.idle") { activeRequest = ""; activeText = ""; $("task-status").textContent = checkpointStatus === "resumable" ? "任务已停止，可从保存的进度继续" : checkpointStatus === "completed" ? "本轮已完成" : "已连接，可以继续会话"; renderLive(); return; }
  if (event.type === "conversation.receipt") {
    if (pending?.request_id === event.request_id && event.status === "not_found") $("retry-box").hidden = false;
    return;
  }
  if (event.type === "conversation.replay") {
    if (event.retention_gap || event.sequence_gap) {
      await syncHistory();
      if (generation !== epoch) return;
      cursor = Math.max(cursor, event.latest_sequence || 0); bufferedEvents.clear(); attach();
    } else if (event.has_more) attach(event.next_after_sequence);
    else scheduleHistory();
    return;
  }
  if (Number.isSafeInteger(event.sequence)) {
    if (event.sequence <= cursor) return;
    if (bufferedEvents.size > 2000) { bufferedEvents.clear(); attach(cursor); return; }
    bufferedEvents.set(event.sequence, event);
    while (bufferedEvents.has(cursor + 1)) { const next = bufferedEvents.get(cursor + 1); bufferedEvents.delete(++cursor); applyEvent(next); }
  } else applyEvent(event);
}
function connect() {
  if (!sessionId || document.hidden || !csrf) return;
  disconnect();
  const epoch = generation;
  connection("正在连接");
  const url = new URL(`/remote/api/sessions/${sessionId}/conversation`, location.href); url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const current = phone ? phone.open(url.pathname, csrf) : new WebSocket(url, ["my-mate-remote", `csrf.${csrf}`]); socket = current;
  let eventChain = Promise.resolve();
  current.onopen = () => {
    if (current !== socket) return;
    reconnectAttempt = 0; connection("已连接电脑"); error(); attach();
    if (pending) send({ type: "conversation.status", request_id: pending.request_id });
    renderLive(); void loadApprovals(false).catch(() => {});
  };
  current.onmessage = message => { eventChain = eventChain.then(() => handleEvent(JSON.parse(message.data), epoch)).catch(e => error(e.message)); };
  current.onclose = event => {
    if (current !== socket) return;
    socket = null; connection(navigator.onLine ? "正在重新连接" : "手机已离线"); renderLive();
    if (event.code === 1008) { connection("连接已结束"); void refreshIdentity().then(() => error("当前连接已失效，请重新打开会话。")).catch(e => error(e.message)); return; }
    if (!document.hidden) reconnectTimer = setTimeout(() => { void refreshIdentity().then(() => connect()).catch(() => {
      connection("电脑暂时离线");
      if (phone && !phone.hasLink()) { unlink(); return; }
      reconnectTimer = setTimeout(connect, 10_000);
    }); }, Math.min(15_000, 1000 * 2 ** Math.min(reconnectAttempt++, 4)));
  };
  current.onerror = () => {};
}
async function refreshIdentity() {
  const data = await api("/remote/session"); csrf = data.csrf; deviceId = data.device.id;
}
async function showSessions() {
  disconnect(); generation++;
  if (phone) stored(`my-mate.remote.${deviceId}.last`, null);
  history.replaceState(null, "", location.pathname);
  sessionId = ""; activeRequest = ""; pending = null;
  $("approvals").close();
  show("sessions"); await listSessions();
}
async function openSession(item) {
  disconnect(); const epoch = ++generation; sessionId = item.session_id; messages = []; beforeMessage = null; olderAvailable = false; cursor = 0; bufferedEvents.clear(); activeRequest = ""; activeText = "";
  modelReady = false; checkpointStatus = null;
  $("older").hidden = true; $("approval-banner").hidden = true; $("approvals").close(); $("approval-list").replaceChildren();
  history.replaceState(null, "", `#${sessionId}`);
  if (phone) stored(`my-mate.remote.${deviceId}.last`, sessionId);
  try { pending = JSON.parse(stored(key("pending")) || "null"); } catch { pending = null; }
  $("draft").value = stored(key("draft")) || ""; $("chat-title").textContent = item.title || "未命名会话"; $("resume").hidden = true; $("retry-box").hidden = true; show("chat"); renderMessages();
  historyLoading = true;
  renderLive();
  try {
    // Read the event watermark before history. Events committed during or after
    // that history read are replayed, without replaying an entire old chat.
    const state = await api(`/remote/api/sessions/${sessionId}/state`);
    if (generation !== epoch) return;
    modelReady = Boolean(state.provider_connection_id && state.model);
    checkpointStatus = state.checkpoint_status;
    if (state.title) $("chat-title").textContent = state.title;
    cursor = state.latest_sequence || 0;
    $("resume").hidden = !["resumable", "blocked"].includes(state.checkpoint_status);
    await syncHistory();
  } catch (cause) {
    if (generation !== epoch) return;
    if (cause.status !== 404) throw cause;
    await showSessions();
    error("这条会话已不可用，已返回会话列表。");
    return;
  } finally { if (generation === epoch) historyLoading = false; }
  if (generation !== epoch) return;
  scrollToLatest(); connect();
}
async function sendDraft(resume = false) {
  if (!modelReady || activeRequest || pending || historyLoading) return;
  const content = $("draft").value.trim();
  if (!resume && !content) return;
  const command = { type: "conversation.send", request_id: crypto.randomUUID(), content: resume ? "" : content, ...(resume ? { resume_latest_user: true } : {}) };
  if (socket?.readyState !== WebSocket.OPEN) throw new Error("请等连接恢复后再发送。草稿会保留。");
  pending = command; stored(key("pending"), JSON.stringify(command));
  send(command); $("draft").value = ""; stored(key("draft"), null); renderLive(); scrollToLatest();
}
async function showLanding() {
  const id = location.hash.slice(1) || (phone ? stored(`my-mate.remote.${deviceId}.last`) || "" : "");
  if (/^[A-Za-z0-9_-]{1,160}$/.test(id)) await openSession({ session_id: id, title: "正在读取会话…" });
  else { show("sessions"); await listSessions(); }
}
const approvalLabels = {
  workspace_run_command: "运行命令", workspace_apply_changes: "修改工作区文件", web_fetch: "访问网页",
  desktop_browser: "操作浏览器", desktop_cleanup_execute: "清理本机文件",
};
async function loadApprovals(open = true) {
  const current = sessionId, epoch = generation, requestId = ++approvalRequest;
  if (open && !$("approvals").open) $("approvals").showModal();
  const data = await api(`/remote/api/sessions/${current}/approvals`);
  if (generation !== epoch || current !== sessionId || requestId !== approvalRequest) return;
  const approvals = data.items || [];
  $("approval-banner").hidden = !approvals.length;
  $("approval-summary").textContent = approvals.every(item => item.desktop_required) ? `${approvals.length} 项需在电脑确认` : `${approvals.length} 项待处理`;
  const fragment = document.createDocumentFragment();
  for (const item of approvals) {
    const card = document.createElement("article"); card.className = "approval";
    const title = document.createElement("h3"); title.textContent = approvalLabels[item.tool_name] || item.tool_name;
    card.append(title);
    if (item.risk_level === "T3") {
      const risk = document.createElement("p"); risk.className = "risk"; risk.textContent = "高风险操作，可能产生不可撤销的更改"; card.append(risk);
    }
    const details = document.createElement("details"); details.open = true;
    const summary = document.createElement("summary"); summary.textContent = "查看操作参数";
    const parameters = document.createElement("pre"); parameters.textContent = JSON.stringify(item.arguments, null, 2);
    details.append(summary, parameters); card.append(details);
    if (item.desktop_required) { const note = document.createElement("p"); note.className = "muted"; note.textContent = "此操作需要在电脑端处理。"; card.append(note); }
    else {
      const actions = document.createElement("div"); actions.className = "approval-actions";
      for (const [decision, label] of [["reject", "拒绝"], ["approve", item.risk_level === "T3" ? "批准高风险操作" : "批准这次操作"]]) {
        const button = document.createElement("button"); button.type = "button"; button.className = decision === "reject" ? "quiet" : "primary"; button.textContent = label;
        button.disabled = submittingApprovals.has(item.action_id);
        button.addEventListener("click", run(async () => {
          if (submittingApprovals.has(item.action_id)) return;
          submittingApprovals.add(item.action_id);
          for (const control of actions.querySelectorAll("button")) control.disabled = true;
          try {
            await api(`/remote/api/sessions/${current}/approvals/${item.action_id}`, { method: "POST", body: JSON.stringify({ decision, proof: item.proof, expires_at: item.expires_at, request_id: crypto.randomUUID() }) });
            if (generation === epoch && approvals.length === 1) $("approvals").close();
          } finally {
            submittingApprovals.delete(item.action_id);
            if (generation === epoch) await loadApprovals(false);
          }
        })); actions.append(button);
      }
      card.append(actions);
    }
    fragment.append(card);
  }
  if (!approvals.length) { const empty = document.createElement("p"); empty.className = "empty"; empty.textContent = "当前没有待处理操作。"; fragment.append(empty); }
  $("approval-list").replaceChildren(fragment);
}
async function pairPhone(credential) {
  const button = $("pair-form").querySelector("button"); button.disabled = true;
  connection(credential.invite ? "请在电脑上确认配对" : "正在配对");
  try {
    const data = await api("/remote/pair", { method: "POST", body: JSON.stringify({ ...credential, name: $("device-name").value.trim() }) });
    csrf = data.csrf; deviceId = data.device.id; $("pair-code").value = ""; connection("已连接电脑"); await showLanding();
  }
  catch (cause) { if (!csrf) connection("等待配对"); throw cause; }
  finally { button.disabled = false; }
}
$("pair-form").addEventListener("submit", run(() => pairPhone({ code: $("pair-code").value.trim() })));
$("back").addEventListener("click", run(showSessions));
$("logout").addEventListener("click", run(async () => {
  await api("/remote/logout", { method: "POST", body: "{}" }); disconnect(); generation += 1; sessionId = ""; csrf = "";
  if (phone) { stored(`my-mate.remote.${deviceId}.last`, null); history.replaceState(null, "", location.pathname); phone.forget(); linkUI.controls(); }
  deviceId = ""; messages = []; renderMessages(); show(phone ? "link" : "pairing"); connection("已断开配对");
}));
$("search-form").addEventListener("submit", run(listSessions)); $("refresh").addEventListener("click", run(listSessions));
$("older").addEventListener("click", run(() => syncHistory(true)));
$("composer").addEventListener("submit", run(() => sendDraft()));
$("draft").addEventListener("input", () => { if (sessionId) stored(key("draft"), $("draft").value); renderLive(); });
$("retry").addEventListener("click", run(() => { if (pending) { send(pending); $("retry-box").hidden = true; } }));
$("stop").addEventListener("click", run(() => { if (activeRequest) { send({ type: "conversation.interrupt", request_id: activeRequest }); $("task-status").textContent = "已请求停止，等待电脑确认"; } }));
$("resume").addEventListener("click", run(() => sendDraft(true)));
$("approvals-button").addEventListener("click", run(() => loadApprovals()));
$("refresh-approvals").addEventListener("click", run(() => loadApprovals(false)));
$("close-approvals").addEventListener("click", () => $("approvals").close());
document.addEventListener("visibilitychange", () => { if (document.hidden) disconnect(); else if (csrf) void refreshIdentity().then(() => sessionId ? (connect(), syncHistory()) : listSessions()).catch(e => error(e.message)); });
window.addEventListener("online", () => { if (sessionId && csrf) void refreshIdentity().then(connect).catch(e => error(e.message)); });
window.addEventListener("offline", () => { connection("手机已离线"); disconnect(); });
window.addEventListener("hashchange", () => { const id = location.hash.slice(1); if (csrf && /^[A-Za-z0-9_-]{1,160}$/.test(id) && id !== sessionId) void openSession({ session_id: id, title: "正在读取会话…" }).catch(e => error(e.message)); });
async function enter() {
  await refreshIdentity();
  connection("已连接电脑");
  await showLanding();
}
if (native) {
  linkUI = linkModule.installLink({ paired: enter, lost: () => {
    if (sessionId) return;
    csrf = "";
    show("link");
    connection("正在重新连接");
    if (!document.hidden && phone.hasLink()) void linkUI.rejoin();
  } });
  phone = linkUI.transport;
  show("link");
  connection(phone.hasLink() ? "正在连接" : "等待配对");
  void linkUI.rejoin();
} else {
  if ("serviceWorker" in navigator) void navigator.serviceWorker.register("/sw.js").catch(() => {});
  const invite = location.protocol === "https:" ? /^#mymate-pair-([A-Za-z0-9_-]{43})$/u.exec(location.hash)?.[1] : null;
  if (invite) {
    history.replaceState(null, "", location.pathname);
    show("pairing");
  }
  void (invite ? pairPhone({ invite }) : enter()).catch(e => {
    if (!csrf) show("pairing");
    connection(!navigator.onLine ? "手机已离线" : e.status === 401 ? "等待配对" : "电脑暂不可用");
    if (invite || e.status !== 401) error(e.message);
  });
}
