const scenarios = {
  kanban: {
    title: "团队任务看板", next: "Testing", background: "UX、架构",
    brief: "界面看起来太拥挤，移动端拖拽也不好用。请根据我的意见安排调整，保留不需要修改的成果。",
    placeholder: "例如：卡片留白太大，移动端拖拽不好用。请优化布局，保留后端逻辑。",
    preset: ["frontend"], reason: "这轮意见涉及界面布局与拖拽交互，交给前端处理；后端接口和数据逻辑不变。",
    candidates: [{ id: "frontend", name: "前端开发", model: "deepseek-flash", artifact: "看板界面与交互", type: "UI" }, { id: "backend", name: "后端开发", model: "deepseek-flash", artifact: "REST API 与持久化", type: "API" }],
    question: "你希望看板更紧凑，还是保留更舒展的卡片？",
    why: "这会影响信息密度和交互方式。如何派工由我处理，只需要你确认产品偏好。",
    choices: [{ id: "compact", label: "更紧凑，突出任务信息", description: "减少装饰和留白，同时保留移动端可点击区域。", recommended: true, targets: ["frontend"] }, { id: "spacious", label: "保留舒展感，优先改善拖拽", description: "维持现有视觉方向，重点修复操作体验。", targets: ["frontend"] }],
    workerQuestion: "移动端主要面向手机，还是也需要兼顾平板横屏？"
  },
  research: {
    title: "行业调研报告", next: "交付", background: "已完成的资料整理",
    brief: "广州数据的年份和出处不够明确，请补充原始来源。已有的分析能保留就保留，不需要我来选择处理节点。",
    placeholder: "例如：广州数据缺少年份和原始链接，请补充来源，保留已有分析。",
    preset: ["fact_check"], reason: "问题集中在数据出处与年份，安排事实核对补充证据，报告的已有分析保留。",
    candidates: [{ id: "writer", name: "报告撰写", model: "deepseek-v4-pro", artifact: "行业分析报告", type: "MD" }, { id: "fact_check", name: "事实核对", model: "deepseek-flash", artifact: "数据与来源索引", type: "REF" }],
    question: "这轮希望优先补齐原始出处，还是重新梳理论证？",
    why: "两个方向影响修改范围。我建议先补证据，避免无必要地重写整份报告。",
    choices: [{ id: "sources", label: "先补齐数据与原始出处", description: "保留现有分析，补充年份、口径和可追溯来源。", recommended: true, targets: ["fact_check"] }, { id: "argument", label: "重新梳理论证与结构", description: "调整分析逻辑，涉及正文内容修改。", targets: ["writer"] }],
    workerQuestion: "你要比较的是常住人口还是户籍人口？也可以补充统计年份或参考链接。"
  }
};
let scenario = scenarios.kanban;
let state;
const escapeHtml = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const names = ids => scenario.candidates.filter(candidate => ids.includes(candidate.id)).map(candidate => candidate.name).join("、");
const retained = ids => scenario.candidates.filter(candidate => !ids.includes(candidate.id)).map(candidate => candidate.name);
const labels = { awaiting: "等待你的审核", routing: "Agent 正在理解意见与安排修改", question: "需要你的回答 · 当前请求已暂停", working: "对应节点正在修改", reviewing: "修改已完成 · Review 检查中", handoff: "审核已通过 · 已转交后续节点" };
function record(title, detail) { state.history.push({ title, detail, round: state.round }); }
function reset() {
  state = { round: 1, phase: "awaiting", tab: "review", decision: "changes", feedback: "", targets: [], open: true, submissions: [], inputs: [], request: null, supplements: [], contextDraft: "", contextOpen: false, dispatchReason: "", history: [{ title: "成果齐备，Review 已通过", detail: "等待人工审核。所有执行结果和提问均为预设演示，不代表真实模型判断。", round: 1 }] };
  render();
}
function impactMarkup() {
  const assigned = state.targets.length > 0;
  return `<div class="impact"><div class="section-label">${assigned ? "Agent 已安排的流转" : "Agent 将负责安排"}</div><div class="path"><span>${assigned ? escapeHtml(names(state.targets)) : "理解意见 · 必要时问你"}</span><b>→</b><span>${assigned ? "Review" : "定向修改"}</span><b>→</b><span>再次人工审核</span></div><div class="keep">${assigned ? `✓ 保留：${escapeHtml([...retained(state.targets), scenario.background].join("、"))}` : "不要求你选择节点，不预先编造派工结果"}</div></div>`;
}
function artifactsMarkup() {
  return `<div class="section-label">本轮成果 · 模拟数据</div>${scenario.candidates.map(candidate => `<div class="artifact"><span class="artifact-icon">${candidate.type}</span><div class="artifact-main">${escapeHtml(candidate.artifact)}<small>${escapeHtml(candidate.name)} · ${escapeHtml(candidate.model)}</small></div><span class="tag">${state.round > 1 && state.targets.includes(candidate.id) ? "已更新" : "已保留"}</span></div>`).join("")}`;
}
function reviewMarkup() {
  if (state.phase === "question") return questionMarkup();
  if (state.phase !== "awaiting") return progressMarkup();
  return `${artifactsMarkup()}<div class="review-note">Review 已通过 · 本轮由你确认。这里的完成状态为原型示例，不是实际测试结论。</div>
    <div class="decision-tabs"><button data-decision="approve" aria-pressed="${state.decision === "approve"}">通过这一版<small>继续 ${escapeHtml(scenario.next)}</small></button><button data-decision="changes" aria-pressed="${state.decision === "changes"}">还需要调整<small>说要求，不需要你派工</small></button></div>
    ${state.decision === "approve" ? `<div class="info-box">通过只推进当前审核轮次。进入 ${escapeHtml(scenario.next)} 不代表后续工作已经完成。</div>` : `<label class="field-label" for="feedback">你希望怎么调整？<span>可以补充要求或参考链接</span></label><textarea id="feedback" placeholder="${escapeHtml(scenario.placeholder)}">${escapeHtml(state.feedback)}</textarea><div class="agency-note"><strong>把要改什么告诉我，怎么分工由我负责。</strong><br>意见清楚就直接安排；遇到业务取舍、缺少信息或需要授权时，再向你提问。</div><div class="hint">示例分支由顶部的演示选项决定，不会调用真实模型判断你的文字。</div>`}`;
}
function questionMarkup() {
  const request = state.request;
  const permission = request.kind === "approval";
  return `<span class="question-kind">${permission ? "操作授权" : request.kind === "choice" ? "业务取舍" : "补充上下文"} · 来自 ${escapeHtml(request.owner)}</span><h3 class="question-title">${escapeHtml(request.title)}</h3><p class="question-reason">${escapeHtml(request.reason)}</p>
    ${request.options.length ? `<div class="business-options">${request.options.map(option => `<label class="business-option"><input type="radio" name="business-answer" value="${option.id}" ${request.selected === option.id ? "checked" : ""}><strong>${escapeHtml(option.label)}</strong>${option.recommended ? '<span class="recommend">建议</span>' : ""}<small>${escapeHtml(option.description)}</small></label>`).join("")}</div>` : ""}
    <label class="field-label" for="human-answer">${permission ? "补充授权范围或限制" : "也可以直接说你的想法"}<span>${permission ? "授权必须明确选择" : "说明与参考链接都可以"}</span></label><textarea id="human-answer" placeholder="${permission ? "例如：只允许操作当前隔离测试数据，不能影响正式数据。" : "补充你的偏好、约束、参考链接；不需要填写节点 ID。"}">${escapeHtml(request.text)}</textarea>
    <p class="request-origin">${request.returnPhase === "working" ? "只暂停需要答案的子节点；不阻塞无关分支。" : "当前派工等待答案，不重新运行已完成工作。"}回答将关联到这一条请求，而不是发给所有节点。</p><div class="question-preview">原始意见：${escapeHtml(state.feedback)}</div>`;
}
function contextMarkup() {
  const queued = state.supplements.filter(item => item.round === state.round && !item.consumed);
  return `<details class="context-box" id="context-box" ${state.contextOpen ? "open" : ""}><summary>补充要求或参考资料</summary><textarea id="context-update" placeholder="例如：手机端按钮至少保持可点击尺寸；参考链接…">${escapeHtml(state.contextDraft)}</textarea><button id="send-context" ${state.contextDraft.trim() ? "" : "disabled"}>补充到当前任务</button><div class="hint">在安全边界读取，不强制中断模型，也不重新派发整个任务。${queued.length ? `已记录 ${queued.length} 条，等待节点接收。` : ""}</div></details>`;
}
function progressMarkup() {
  if (state.phase === "handoff") return `<h3 class="phase-title">这一轮已经通过</h3><p class="phase-copy">决定已保存，转交给 ${escapeHtml(scenario.next)}。此原型到此结束，不假装后续任务已经完成。</p>`;
  const routing = state.phase === "routing";
  return `<div class="section-label">Agent 负责判断与派工 · 预设模拟</div><h3 class="phase-title">${routing ? "正在理解你的要求" : state.phase === "working" ? `${escapeHtml(names(state.targets))}正在修改` : "Review 正在检查修改成果"}</h3><p class="phase-copy">${routing ? "结合你的意见、已有成果和节点职责判断。不为了派工而要求你手选角色；只有确实缺少信息时才提问。" : escapeHtml(state.dispatchReason)}</p>
    ${scenario.candidates.map(candidate => `<div class="progress-row"><span>${escapeHtml(candidate.name)}</span><span class="${state.phase === "working" && state.targets.includes(candidate.id) ? "working" : ""}">${routing ? "等待 Agent 决定" : state.targets.includes(candidate.id) ? state.phase === "working" ? "正在修改" : "修改完成" : "成果保留 · 不重跑"}</span></div>`).join("")}
    ${impactMarkup()}${state.phase === "working" ? contextMarkup() : ""}<div class="demo-status">顶部“演示推进一步”控制模拟进展；没有连接真实 Agent，问题和派工都是预设。</div>`;
}
function workflowMarkup() {
  const waitingWorker = state.phase === "question" && state.request.returnPhase === "working";
  return `<p class="flow-intro">人提供目标、偏好与授权；Agent 选择处理节点，调度器负责可靠执行。没有真实派工结果时不画假的返工路径。</p><svg class="diagram" viewBox="0 0 422 250" role="img" aria-labelledby="diagram-title"><title id="diagram-title">${escapeHtml(labels[state.phase])}</title><path class="edge ${state.phase === "reviewing" ? "live-edge" : ""}" d="M150 52 H170 V96 H186 M150 140 H170 V96"/><path class="edge" d="M270 96 H287"/>
    ${state.targets.map(target => `<path class="rework-edge ${state.phase === "working" ? "live-edge" : ""}" d="M331 145 V203 H8 V${target === scenario.candidates[0].id ? 52 : 140} H18"/>`).join("")}
    ${scenario.candidates.map((candidate, index) => { const selected = state.targets.includes(candidate.id); return `<rect x="18" y="${index === 0 ? 28 : 116}" width="132" height="48" rx="8" class="node ${selected && state.phase === "working" ? "active" : selected && waitingWorker ? "waiting" : "done"}"/><text x="84" y="${index === 0 ? 48 : 136}" text-anchor="middle" font-size="11" fill="#52647d">${escapeHtml(candidate.name)}</text><text x="84" y="${index === 0 ? 64 : 152}" text-anchor="middle" font-size="8" fill="#8b9cad">${selected && waitingWorker ? "等你补充" : selected && state.phase === "working" ? "正在修改" : "成果保留"}</text>`; }).join("")}
    <rect x="186" y="72" width="84" height="48" rx="8" class="node ${["routing", "reviewing"].includes(state.phase) ? "active" : "done"}"/><text x="228" y="94" text-anchor="middle" font-size="11" fill="#52647d">Review</text><text x="228" y="109" text-anchor="middle" font-size="8" fill="#8b9cad">${state.phase === "routing" ? "判断并派工" : "业务审查"}</text><rect x="287" y="72" width="88" height="73" rx="8" class="node ${["awaiting", "question"].includes(state.phase) ? "waiting" : ""}"/><text x="331" y="98" text-anchor="middle" font-size="11" fill="#88734c">Human Loop</text><text x="331" y="118" text-anchor="middle" font-size="8" fill="#a8977e">${state.phase === "question" ? "回答当前问题" : "审核与补充"}</text><text x="331" y="136" text-anchor="middle" font-size="8" fill="#a8977e">第 ${state.round} 轮</text><text x="331" y="237" text-anchor="middle" font-size="10" fill="#8c98aa">通过 → ${escapeHtml(scenario.next)}</text></svg><div class="flow-legend"><span>── 依赖</span><span>┄ Agent 安排的返工</span><span>◌ 处理中</span></div>${impactMarkup()}<div class="info-box">Human Loop 既包括预设的最终审核，也包括 Agent 在主／子循环里按需发起的问题。不在图里预先堆满人审节点。</div>`;
}
function historyMarkup() {
  return `<div class="section-label">意见、答案与执行决定可追溯 · 模拟记录</div>${state.history.toReversed().map(item => `<div class="history-item"><strong>${escapeHtml(item.title)}</strong><p>${escapeHtml(item.detail)}</p><small>第 ${item.round} 轮</small></div>`).join("")}`;
}
function updateSubmit() {
  const button = document.querySelector("#submit");
  if (state.phase === "question") {
    const request = state.request;
    button.disabled = !request.pending || !(request.selected || request.kind !== "approval" && request.text.trim());
    button.textContent = request.kind === "approval" ? "提交授权决定并继续" : "补充并继续";
  } else {
    button.disabled = state.phase !== "awaiting" || state.decision === "changes" && !state.feedback.trim();
    button.textContent = state.phase !== "awaiting" ? state.phase === "handoff" ? "已提交通过决定" : "Agent 正在处理" : state.decision === "approve" ? "通过并继续" : "提交意见，让 Agent 处理";
  }
}
function render() {
  document.querySelector("#page-title").textContent = scenario.title;
  document.querySelector("#user-brief").textContent = scenario.brief;
  document.querySelector("#panel").hidden = !state.open;
  document.querySelector("#panel-eyebrow").textContent = `HUMAN LOOP / ROUND ${String(state.round).padStart(2, "0")}`;
  document.querySelector("#panel-title").textContent = state.phase === "question" ? state.request.kind === "approval" ? "这个操作需要你的授权" : "有件事，需要听听你的想法" : state.phase === "awaiting" ? state.round === 1 ? "这一版，你觉得怎么样？" : "修改好了，再看看这一版" : state.phase === "handoff" ? "审核决定已保存" : "Agent 正在按你的意见处理";
  for (const selector of ["#panel-state", "#band-state", "#card-title", "#message-state"]) document.querySelector(selector).textContent = labels[state.phase];
  document.querySelector("#round-band").textContent = `第 ${state.round} 轮`;
  document.querySelector("#card-round").textContent = `第 ${state.round} 轮 · 模拟数据`;
  document.querySelector("#card-copy").textContent = state.phase === "question" ? state.request.title : state.phase === "routing" ? "无需选择节点，Agent 理解后安排；只有必要时再问你。" : state.phase === "working" ? `已交给${names(state.targets)}；其他成果保留。` : state.phase === "handoff" ? `仅转交 ${scenario.next}，不代表后续任务完成。` : "告诉我需要调整什么，你不需要替 Agent 派工。";
  for (const tab of document.querySelectorAll("[data-tab]")) { tab.setAttribute("aria-selected", String(tab.dataset.tab === state.tab)); tab.tabIndex = tab.dataset.tab === state.tab ? 0 : -1; }
  const body = document.querySelector("#panel-body");
  const scrollTop = body.scrollTop;
  body.setAttribute("aria-labelledby", `tab-${state.tab}`);
  body.innerHTML = state.tab === "review" ? reviewMarkup() : state.tab === "workflow" ? workflowMarkup() : historyMarkup();
  body.scrollTop = scrollTop;
  document.querySelector("#advance").disabled = !["routing", "working", "reviewing"].includes(state.phase);
  document.querySelector("#submission-impact").innerHTML = state.phase === "question" ? `${state.request.kind === "approval" ? "授权和业务偏好分开处理" : "你的答案回到当前 Agent 上下文"}<small>不选择节点，不重新执行已完成工作</small>` : state.decision === "changes" && state.phase !== "handoff" ? state.targets.length ? `${escapeHtml(names(state.targets))} → Review → 再次人工审核<small>✓ 保留：${escapeHtml([...retained(state.targets), scenario.background].join("、"))}</small>` : "Agent 判断 → 定向修改 → Review → 再次人工审核<small>信息不足才向你提问；正常情况直接处理</small>" : "";
  updateSubmit();
}
function openQuestion(kind, returnPhase) {
  const approval = kind === "approval";
  const options = approval ? [{ id: "allow_test_reset", label: "允许重置隔离测试数据", description: "只针对明确的隔离测试库，不涉及正式数据。" }, { id: "keep_data", label: "保留数据，采用无破坏的替代方案", description: "不执行清理，让 Agent 调整验证方法。" }] : kind === "choice" ? scenario.choices : [];
  state.request = { id: `demo-request-${state.round}-${state.inputs.length + 1}`, kind, returnPhase, pending: true, owner: returnPhase === "working" ? names(state.targets) : "主 Agent / Review", title: approval ? "验证需要清理隔离测试数据，你允许吗？" : kind === "choice" ? scenario.question : scenario.workerQuestion, reason: approval ? "这是一个有副作用的操作，需要独立授权；普通的修改反馈不能替代你的许可。原型不会真实清理任何数据。" : kind === "choice" ? scenario.why : "实现需要这个具体条件。你可以直接回答、补充约束或提供参考链接，不需要理解内部节点。", options, selected: null, text: "" };
  state.phase = "question";
  state.tab = "review";
  state.open = true;
  record("Agent 发起按需提问", `${state.request.title}\n来源：${state.request.owner}；请求 ${state.request.id}。`);
  document.querySelector("#panel-body").scrollTop = 0;
}
function dispatch() {
  const answer = state.inputs.findLast(item => item.round === state.round && item.kind === "choice");
  const option = scenario.choices.find(item => item.id === answer?.option_id);
  state.targets = [...(option?.targets || scenario.preset)];
  state.dispatchReason = option ? `根据你选择的「${option.label}」，安排${names(state.targets)}完成对应修改，保留其他成果。` : scenario.reason;
  const authorization = state.inputs.findLast(item => item.round === state.round && item.kind === "approval");
  if (authorization) state.dispatchReason += authorization.option_id === "keep_data" ? " 你未授权清理数据，改用无破坏的验证方案。" : " 授权仅适用于本次请求中的隔离测试数据，不扩大到其他操作。";
  state.phase = "working";
  record("Agent 已安排修改（预设模拟）", `${state.dispatchReason}\n${state.inputs.filter(item => item.round === state.round).map(item => item.text).filter(Boolean).join("\n")}`);
}
function submitDecision() {
  if (document.querySelector("#submit").disabled) return;
  if (state.phase === "question") {
    const request = state.request;
    request.pending = false;
    const option = request.options.find(item => item.id === request.selected);
    state.inputs.push({ request_id: request.id, kind: request.kind, option_id: request.selected, text: request.text, round: state.round });
    record(request.kind === "approval" ? "人工提交授权决定" : "人工回答并补充上下文", `${option?.label || "自定义回答"}\n${request.text}\n仅响应请求 ${request.id}；不广播到其他节点。`);
    state.phase = request.returnPhase;
  } else if (state.decision === "approve") {
    record("人工通过，转交后续节点", `转交 ${scenario.next}；没有把未执行的测试写成已通过。`);
    state.phase = "handoff";
  } else {
    state.submissions.push({ round: state.round, feedback: state.feedback });
    state.targets = [];
    state.phase = "routing";
    record("人工反馈交给 Agent 判断", state.feedback);
  }
  render();
  document.querySelector("#panel-body").focus();
}
function advance() {
  const path = document.querySelector("#demo-path").value;
  const answered = kind => state.inputs.some(item => item.round === state.round && item.kind === kind);
  if (state.phase === "routing") {
    if (path === "clarify" && !answered("choice")) openQuestion("choice", "routing");
    else if (path === "approval" && !answered("approval")) openQuestion("approval", "routing");
    else dispatch();
  } else if (state.phase === "working") {
    if (path === "worker-question" && !answered("context")) openQuestion("context", "working");
    else {
      for (const supplement of state.supplements.filter(item => item.round === state.round && !item.consumed)) { supplement.consumed = true; record("节点已接收补充要求（模拟）", supplement.text); }
      state.phase = "reviewing";
      record("修改完成，回到 Review", `${names(state.targets)}提交新成果；其他节点不重跑。`);
    }
  } else if (state.phase === "reviewing") {
    state.round += 1;
    state.phase = "awaiting";
    state.feedback = "";
    state.decision = "changes";
    state.tab = "review";
    record("Review 通过，开启新的人工审核", "本轮尚未得到你的通过决定，不沿用旧审核状态。");
  }
  render();
}
document.addEventListener("click", event => {
  const button = event.target.closest("button");
  if (!button || button.disabled) return;
  if (button.dataset.action) { state.open = true; if (button.dataset.action === "workflow") state.tab = "workflow"; render(); document.querySelector(`#tab-${state.tab}`).focus(); }
  if (button.id === "close") { state.open = false; render(); document.querySelector('[data-action="open"]').focus(); }
  if (button.dataset.tab) { state.tab = button.dataset.tab; document.querySelector("#panel-body").scrollTop = 0; render(); document.querySelector(`#tab-${state.tab}`).focus(); }
  if (button.dataset.decision) { state.decision = button.dataset.decision; render(); document.querySelector(`[data-decision="${state.decision}"]`).focus(); }
  if (button.id === "reset") reset();
  if (button.id === "submit") submitDecision();
  if (button.id === "advance") advance();
  if (button.id === "send-context" && state.phase === "working" && state.contextDraft.trim()) { state.supplements.push({ text: state.contextDraft, round: state.round, consumed: false }); record("补充要求已记录，等待安全边界读取", state.contextDraft); state.contextDraft = ""; state.contextOpen = true; render(); }
});
document.addEventListener("input", event => {
  if (event.target.id === "feedback") { state.feedback = event.target.value; updateSubmit(); }
  if (event.target.id === "human-answer") { state.request.text = event.target.value; updateSubmit(); }
  if (event.target.id === "context-update") { state.contextDraft = event.target.value; document.querySelector("#send-context").disabled = !state.contextDraft.trim(); }
});
document.addEventListener("toggle", event => { if (event.target.id === "context-box") state.contextOpen = event.target.open; }, true);
document.addEventListener("change", event => {
  if (event.target.id === "scenario") { scenario = scenarios[event.target.value]; reset(); }
  if (event.target.id === "demo-path") reset();
  if (event.target.name === "business-answer" && state.request?.pending) { state.request.selected = event.target.value; updateSubmit(); }
});
document.querySelector(".tabs").addEventListener("keydown", event => {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const tabs = ["review", "workflow", "history"];
  const current = tabs.indexOf(state.tab);
  state.tab = event.key === "Home" ? tabs[0] : event.key === "End" ? tabs.at(-1) : tabs[(current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
  document.querySelector("#panel-body").scrollTop = 0;
  render(); document.querySelector(`#tab-${state.tab}`).focus();
});
globalThis.__humanLoopPreview = () => structuredClone(state);
reset();
