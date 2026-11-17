import assert from "node:assert/strict";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";

const origin = new URL(process.env.MY_MATE_SMALL_E2E_STUDIO_URL || "http://127.0.0.1:6374/").href;
const cdpOrigin = process.env.MY_MATE_SMALL_E2E_CDP_URL || "http://127.0.0.1:9223";
const isolatedPortBase = Number(process.env.MY_MATE_ISOLATED_E2E_PORT_BASE || 4690);
const resumeSession = process.argv.find(value => value.startsWith("--resume="))?.slice(9);
if (resumeSession) assert.match(resumeSession, /^sess_[A-Za-z0-9_]+$/u);
const webRecovery = process.argv.includes("--web-recovery");
const optionalEmptySource = process.argv.includes("--optional-empty-source");
assert.ok(!optionalEmptySource || webRecovery, "Optional empty sources extend the Web recovery UI case");
const reviewerFanIn = process.argv.includes("--reviewer-fan-in");
const systemFanIn = process.argv.includes("--system-fan-in");
const normalCollaboration = process.argv.includes("--normal-collaboration");
const childToolTrace = process.argv.includes("--child-tool-trace");
const approveExistingPlan = process.argv.includes("--approve-existing-plan");
assert.ok(!approveExistingPlan || resumeSession && normalCollaboration && childToolTrace, "Existing-plan approval is restricted to the isolated collaboration test");
assert.ok(!childToolTrace || normalCollaboration, "Child tool trace extends the isolated normal collaboration UI case");
const childSourceFailure = process.argv.includes("--child-source-failure");
assert.ok(!childSourceFailure || normalCollaboration, "Child source failure extends the normal isolated collaboration case");
if (normalCollaboration) {
  assert.ok(!systemFanIn && !reviewerFanIn && !webRecovery && (!resumeSession || childToolTrace));
  assert.equal(origin, `http://127.0.0.1:${isolatedPortBase + 2}/`, "Normal collaboration must use the isolated launcher");
  assert.equal(cdpOrigin, `http://127.0.0.1:${isolatedPortBase + 3}`);
}
const sixNodeFanIn = reviewerFanIn || systemFanIn;
if (systemFanIn) {
  assert.ok(!reviewerFanIn && !webRecovery && !resumeSession && !process.argv.includes("--followup-recovery"), "System fan-in must be a separate new UI task");
  const profile = process.env.MY_MATE_SMALL_E2E_ISOLATED_PROFILE;
  const isolatedRoot = path.resolve(import.meta.dirname, "../../../tmp/isolated-real-provider-ui-e2e");
  assert.ok(profile && path.resolve(profile).startsWith(`${isolatedRoot}${path.sep}`), "Run --system-fan-in through the isolated launcher, never production");
  assert.equal(origin, `http://127.0.0.1:${isolatedPortBase + 2}/`);
  assert.equal(cdpOrigin, `http://127.0.0.1:${isolatedPortBase + 3}`);
}
let fanInManifest;
if (reviewerFanIn) {
  assert.ok(!webRecovery && !resumeSession, "Reviewer fan-in must create a fresh offline task through UI");
  const manifestPath = process.env.MY_MATE_SMALL_E2E_FAN_IN_MANIFEST;
  const isolatedRoot = path.resolve(import.meta.dirname, "../../../tmp/isolated-real-provider-ui-e2e");
  assert.ok(manifestPath && path.resolve(manifestPath).startsWith(`${isolatedRoot}${path.sep}`), "Run --reviewer-fan-in through isolated-real-provider-ui-e2e.mjs, never against production");
  assert.equal(origin, `http://127.0.0.1:${isolatedPortBase + 2}/`);
  assert.equal(cdpOrigin, `http://127.0.0.1:${isolatedPortBase + 3}`);
  fanInManifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.ok(path.resolve(fanInManifest.workspace).startsWith(`${path.dirname(path.resolve(manifestPath))}${path.sep}`));
  assert.equal(fanInManifest.files.length, 4);
  for (const file of fanInManifest.files) {
    assert.match(file.path, /^reviewer-fan-in\/worker-[1-4]\.txt$/u);
    const content = await readFile(path.join(fanInManifest.workspace, file.path), "utf8");
    assert.equal(createHash("sha256").update(content).digest("hex"), file.sha256);
  }
}
const task = normalCollaboration
  ? childSourceFailure
    ? "真实子 Agent 故障回归：请调用 dag_propose 创建可审批 DAG，仅两个互不依赖的 worker，名字分别为 clock-check、loop-check，均使用 deepseek-flash。clock-check 实际调用一次 system_clock_read，然后调用 web_fetch 一次读取 https://my-mate-e2e-outage.invalid/source（故意不存在的公网域名），不能重复访问或搜索。用自然中文返回实际时钟读数并明确说明网页未取得、无法验证网页内容，然后正常结束；此节点是普通 Agent 任务，evidence_mode=mixed，requires_live_verification=false，不要求验证网页成功。loop-check 用正常中文分析三条 Agent loop 检查项，说明它不是实测系统健康结论，不调用工具。没有 Reviewer、审核、自动返工、质量关卡或最终汇总子节点，不要求 JSON，不创建文件，不限制输出长度。等待我审批后执行。子任务完成后，由主会话 deepseek-pro 消费已经提供的子任务成果，只整理交付一次；必要时可以用 subagent_list 查看公开子会话和工具回执，但不要求再次读取已经提供的内容。明确保留网页未取得的限制，不得假称已验证网页、重新执行子任务或要求返工。"
    : childToolTrace
    ? "真实子会话工具展示回归：请调用 dag_propose 创建可审批 DAG，仅两个互不依赖的 worker，名字分别为 clock-check、loop-check，均使用 deepseek-flash。clock-check 实际调用一次 system_clock_read 后，用自然中文回复当前 UTC 时间和时区；loop-check 用正常中文分析三条 Agent loop 检查项，说明它不是实测系统健康结论，不调用工具。没有 Reviewer、审核、自动返工、质量关卡或最终汇总子节点，不要求 JSON，不创建文件、不联网，不限制输出长度。等待我审批后执行。子任务完成后，由主会话 deepseek-pro 综合已有成果，只整理交付一次，不重新执行子任务或伪造实测。"
    : "真实普通协作回归：请调用 dag_propose 创建可审批 DAG，仅两个互不依赖的 worker，名字分别为 clock-check、loop-check，均使用 deepseek-flash。clock-check 实际调用一次 system_clock_read 后，用自然中文回复当前 UTC 时间和时区；loop-check 用正常中文分析三条 Agent loop 检查项，说明它不是实测系统健康结论，不调用工具。没有 Reviewer，没有审核、自动返工、质量关卡或最终汇总子节点，不要求 JSON，不创建文件、不联网，不限制输出长度。等待我审批后执行。子任务完成后，由主会话的 deepseek-pro 只整理交付一次；本次专门验证子会话读取能力，汇总时必须实际调用 subagent_list(task_id,include_context=true) 读取 clock-check 的公开子会话和实际时钟回执，即使摘要已有时钟数据也要执行这一次读取，然后综合两个子任务，不能重新执行子任务或伪造实测。"
  : systemFanIn
  ? `Actual local system-tool fan-in regression, not a Web verification task and not a 48 KiB pressure test. Create one reviewable dag_propose with exactly 6 executable nodes using these exact ASCII node_id/name values and depends_on arrays. No Start, End or Human Gate nodes. Wait for UI approval before execution.
${JSON.stringify([
  ...[1, 2, 3, 4].map(worker => ({ node_id: `clock-${worker}`, name: `clock-${worker}`, role: "worker", kind: "agent_task", model: "deepseek-flash", depends_on: [], reviewer_node_id: "reviewer", allowed_tools: ["system_clock_read"], metadata: { evidence_mode: "mixed", requires_live_verification: false } })),
  { node_id: "reviewer", name: "reviewer", role: "reviewer", kind: "reviewer", model: "session Pro model", depends_on: ["clock-1", "clock-2", "clock-3", "clock-4"], allowed_tools: ["agent_dependency_result_read"], metadata: { evidence_mode: "mixed", requires_live_verification: false } },
  { node_id: "final", name: "final", role: "worker", kind: "agent_task", model: "session Pro model", depends_on: ["clock-1", "clock-2", "clock-3", "clock-4", "reviewer"], allowed_tools: ["agent_dependency_result_read"], metadata: { final_aggregate: true, evidence_mode: "mixed", requires_live_verification: false } },
])}
Each clock worker: call system_clock_read exactly once. Output a typed object with required fields node_id:string, iso_utc:string, timezone:string, utc_offset:string; copy time fields exactly from the actual tool receipt. Do not invent times.
Reviewer: read each frozen result through agent_dependency_result_read mode=complete, field=typed_output, without path, using the pinned result_id/content_ref digest. Check actual succeeded clock receipts, exact time/zone fields and the distinct clock node IDs. Return accepted/rejected verdict, criteria identifying clock-1, clock-2, clock-3, clock-4, issues and required_revisions. Audit receipts are Control Plane records; dependency reads expose result fields, not another session's tool bodies.
Final: consume frozen dependencies via agent_dependency_result_read and return one normal Chinese Markdown conclusion. Do not repeat clock execution.
Every node must use evidence_mode=mixed, never simulated or live_verified. Local actual tools do not imply Web verification. Offline only: no web tools, no file tools, no files or network. Use valid provisioned roles and verified real Flash/Pro routes. No output length limits, max_output_tokens, token ceilings or budget caps. This is independent coverage; previous reviewer-fan-in failures remain failures.`
  : reviewerFanIn
  ? `Real Provider fan-in regression using controlled TEST DATA, NOT BUSINESS DATA. Create one reviewable dag_propose with exactly 6 executable nodes. Use the exact ASCII node_id and name values below. No Start, End or Human Gate nodes. Wait for UI approval before execution.
Topology:
${JSON.stringify([
  ...[1, 2, 3, 4].map(worker => ({ node_id: `worker-${worker}`, name: `worker-${worker}`, role: "worker", kind: "agent_task", model: "deepseek-flash", depends_on: [], reviewer_node_id: "reviewer", allowed_tools: ["system_clock_read", "workspace_read_text"] })),
  { node_id: "reviewer", name: "reviewer", role: "reviewer", kind: "reviewer", model: "session Pro model", depends_on: ["worker-1", "worker-2", "worker-3", "worker-4"], allowed_tools: ["agent_dependency_result_read"] },
  { node_id: "final", name: "final", role: "worker", kind: "agent_task", model: "session Pro model", depends_on: ["worker-1", "worker-2", "worker-3", "worker-4", "reviewer"], allowed_tools: ["agent_dependency_result_read"], metadata: { final_aggregate: true } },
])}
Input fixtures, matched by worker_id:
${JSON.stringify(fanInManifest.files)}
Worker instructions: Call system_clock_read exactly once and workspace_read_text exactly once with the assigned relative path. Read the entire test file mechanically. Return only extracted markers and values, not source text or padding. Output schema: object with required fields worker_id:string, test_data:boolean=true, head_marker:string, tail_marker:string, common_marker:string, shard_value:integer, source_bytes:integer. The .txt files are read-only test inputs, NOT deliverables.
Reviewer instructions: Use frozen result_id and content_ref digest with agent_dependency_result_read mode=complete, field=typed_output, without path, for each pinned result. If paging is required, read every page. Verify test_data, head/tail/common markers, worker_id, source_bytes, shard_value and sum 101+202+303+404=1010. Check real tool action statuses. Abbreviated audit tool bodies are projections, not complete source-body evidence; do not try to read another session's tool bodies via dependency reader. Return standard verdict, criteria, issues, required_revisions JSON; criteria identify worker-1, worker-2, worker-3, worker-4.
Final instructions: Consume pinned results through agent_dependency_result_read. Return one Chinese Markdown review summary explicitly stating "测试数据，非业务数据". Do not repeat work or create files.
Use verified real Flash/Pro routes and valid provisioned roles/tools. No network, file modifications, mock Provider, output length limits, max_output_tokens or token ceilings. Allocate adequate tool rounds. Correct any non-reviewable proposal through normal Main Agent planning.`
  : optionalEmptySource
  ? "真实空网页纠错回归：请调用 dag_propose 创建恰好两个可审批节点，不要 Reviewer 或额外验收。节点一名为 source-check，使用 deepseek-flash，objective 仅写『从可用公开来源提取上海人口统计，先读取输入候选网页再读取主 PDF，允许放弃无法读取的候选来源并说明限制』，不要在 objective 里写具体 URL；metadata 使用 evidence_mode=live_verified、requires_live_verification=true。DAG initial_state.test_sources 必须实际存放这些字面值：optional_url=https://www.gz.gov.cn/zwgk/zdly/jycy/jctj/content/post_10307876.html 和 primary_url=https://tjj.sh.gov.cn/cmsres/e1/e13781fcde1246beb5034aa91ffab8f2/6583f56408ca0d207cbc360129165c03.pdf ，instructions=先 web_fetch 一次 optional_url，无正文则保留失败，不重复请求；再 web_fetch 一次 primary_url，依据实际 PDF 提取上海人口、统计时点和来源，明确候选网页不可读不代表其他来源不可用，不编造数字；不用 web_search。节点一 state_input 必须使用路径映射 {optional_url:'test_sources.optional_url',primary_url:'test_sources.primary_url',instructions:'test_sources.instructions'}，不能把 URL 字面值当 state_input 路径，否则节点拿不到候选网址。节点二名为 synthesis，使用主会话的 Pro 模型，只通过 agent_dependency_result_read 读取节点一成果并整理正常中文结论，不再联网、不创建文件、不要求 JSON。等待我审批后实际执行；只汇总交付一次，不因已取得替代证据的探索性空网页错误要求重跑。"
  : webRecovery
  ? "真实联网多 Agent 回归：请调用 dag_propose 创建恰好两个节点的可审批 DAG。节点一使用 deepseek-flash，先用 web_search 搜索一次上海市2025年全国1%人口抽样调查主要数据公报；搜索无结果、超时或熔断不要反复重试，直接用 web_fetch 读取官方 PDF https://tjj.sh.gov.cn/cmsres/e1/e13781fcde1246beb5034aa91ffab8f2/6583f56408ca0d207cbc360129165c03.pdf 。从实际读取到的文档提取常住人口总量、性别比、年龄结构、统计时点和来源，允许引用式输出，不要用模型记忆补数。节点二依赖节点一，使用本会话的 Pro 模型，通过 agent_dependency_result_read 消费已验证成果，生成正常中文 Markdown 结论，不再次联网、不创建文件。取得有效官方证据后可保留旧搜索错误作审计，但不要因探索性搜索失败重复整轮调研；没有取得证据则诚实暂停。规划后等待审批，审批后实际执行。"
  : "真实多 Agent 回归：请调用 dag_propose 创建一个可审批、可编辑的最小两节点 DAG。节点一使用 deepseek-flash，调用一次 system_clock_read 验证工具可用，然后列出三条可靠 Agent loop 检查项。节点二依赖节点一，使用主会话的 Pro 模型，把结果整理成正常 Markdown 回复，不创建文件。仅这两个节点，无需联网、不修改工作区。规划后等待我审批，审批后实际执行，不要只描述计划。";
const targets = await (await fetch(`${cdpOrigin}/json/list`)).json();
const target = targets.find(item => item.type === "page" && item.url.startsWith(origin));
assert.ok(target, "The configured Studio browser or Electron window is required");
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { socket.addEventListener("open", resolve, { once: true }); socket.addEventListener("error", reject, { once: true }); });
let nextId = 0;
const pending = new Map();
socket.addEventListener("message", event => {
  const response = JSON.parse(event.data);
  const entry = pending.get(response.id);
  if (!entry) return;
  pending.delete(response.id);
  clearTimeout(entry.timer);
  response.error ? entry.reject(new Error(response.error.message)) : entry.resolve(response.result);
});
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 120_000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || "Renderer evaluation failed");
  return result.result?.value;
}
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}
async function waitFor(expression, label, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return;
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
async function visiblePoint(selector) {
  return evaluate(`(() => {const item=[...document.querySelectorAll(${JSON.stringify(selector)})].find(node=>node.checkVisibility({checkVisibilityCSS:true})&&!node.disabled);if(!item)return null;item.scrollIntoView({block:'center',behavior:'instant'});const r=item.getBoundingClientRect();const point={x:r.left+r.width/2,y:r.top+r.height/2};return item.contains(document.elementFromPoint(point.x,point.y))?point:null;})()`);
}
async function click(selector) {
  await send("Page.bringToFront");
  await send("Input.setIgnoreInputEvents", { ignore: false });
  assert.ok(await visiblePoint(selector), `No visible control: ${selector}`);
  await delay(250);
  const point = await visiblePoint(selector);
  assert.ok(point, `No visible control: ${selector}`);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
}
async function loadConversationHistoryUntil(selector) {
  const minimize = '.task-workspace-rail-header [data-action="toggle-task-rail"]';
  if (await visiblePoint(minimize)) await click(minimize);
  for (let historyPage = 0; historyPage < 12; historyPage += 1) {
    if (await evaluate(`!!document.querySelector(${JSON.stringify(selector)})`)) return;
    const point = await visiblePoint('[data-task-conversation-scroll]');
    assert.ok(point, "Conversation history must remain scrollable");
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", ...point, deltaX: 0, deltaY: -10000 });
    await delay(500);
  }
}
async function typeInto(selector, value) {
  await send("Page.bringToFront");
  await send("Input.setIgnoreInputEvents", { ignore: false });
  const point = await visiblePoint(selector);
  assert.ok(point, `No visible input: ${selector}`);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
  await send("Input.insertText", { text: value });
}
const output = path.resolve(optionalEmptySource ? "output/desktop-optional-empty-source-e2e" : childSourceFailure ? "output/desktop-child-source-failure-e2e" : normalCollaboration ? "output/desktop-normal-collaboration-e2e" : systemFanIn ? "output/desktop-system-fan-in-e2e" : reviewerFanIn ? "output/desktop-reviewer-fan-in-e2e" : webRecovery ? "output/desktop-web-dag-recovery-e2e" : "output/desktop-small-multiagent-e2e", new Date().toISOString().replaceAll(":", "-"));
await mkdir(output, { recursive: true });
const evidence = { task, output, origin, cdp_origin: cdpOrigin, scope: "Actual Studio window; physical CDP input; real configured Provider, no fixture responses" };
if (reviewerFanIn) evidence.reviewer_fan_in = { fixture_manifest: fanInManifest, expected_nodes: 6, legacy_evidence_limit_bytes: 48 * 1024 };
if (systemFanIn) evidence.system_fan_in = { expected_nodes: 6, pressure_48k_coverage: false, previous_reviewer_fan_in_failures_unchanged: true };
  try {
  await send("Page.bringToFront");
  await send("Input.setIgnoreInputEvents", { ignore: false });
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  if (resumeSession) {
    evidence.session_id = resumeSession;
    evidence.observation_only = !process.argv.includes("--followup-recovery") && !approveExistingPlan;
    evidence.samples = await evaluate("globalThis.__smallE2E ? {live:globalThis.__smallE2E.live,sample_count:globalThis.__smallE2E.samples.length} : null");
    await send("Page.navigate", { url: `${origin}?nav=orchestrator&session=${resumeSession}` });
    await waitFor("document.readyState==='complete' && !!document.querySelector('.orchestrator-chat-feed')", "existing task", 90_000);
    if (childToolTrace) {
      evidence.main_model = await evaluate(`fetch('/api/sessions/${resumeSession}').then(response=>response.json()).then(detail=>({connection:detail.session.metadata.conversation_provider_connection_id,model:detail.session.metadata.conversation_model}))`);
    }
  } else {
  assert.equal(await evaluate("!!document.querySelector('[data-conversation-stream-id]')"), false, "An existing task is still running");
  assert.equal(await evaluate("[...document.querySelectorAll('textarea')].some(item=>item.value.trim())"), false, "A user draft is present");
  await send("Page.navigate", { url: `${origin}?nav=orchestrator` });
  await waitFor("document.readyState==='complete' && !!document.querySelector('textarea[data-field=\"planner.intent\"]')", "new task composer", 90_000);
  await waitFor("document.querySelectorAll('[data-action=\"select-conversation-model\"]').length > 0", "verified model picker", 120_000);
  const models = await evaluate("[...document.querySelectorAll('[data-action=\"select-conversation-model\"]')].map(item=>({connection:item.dataset.connectionId,model:item.dataset.model}))");
  evidence.models = models;
  const main = models.find(item => /deepseek.*pro/i.test(item.model)) || models[0];
  const flash = models.find(item => /deepseek.*flash/i.test(item.model));
  assert.ok(main, "No verified Main Agent model was available");
  if (sixNodeFanIn) assert.match(main.model, /deepseek.*pro/iu, "Fan-in Main/Reviewer must use the real Pro model");
  assert.ok(flash, "No verified deepseek-flash model was available");
  await click('.task-chat-model-picker > summary');
  await waitFor(`!![...document.querySelectorAll('[data-action="select-conversation-model"][data-connection-id="${main.connection}"][data-model="${main.model}"]')].find(item=>item.getBoundingClientRect().width>0&&!item.disabled)`, "visible Main Agent model option");
  await click(`[data-action="select-conversation-model"][data-connection-id="${main.connection}"][data-model="${main.model}"]`);
  evidence.main_model = main;
  await click('[data-action="toggle-task-execution-options"]');
  await click('[data-action="select-task-route"][data-mode="workflow"]');
  await typeInto('textarea[data-field="planner.intent"]', task);
  await evaluate("globalThis.__smallE2E = { live:false, samples:[] }; globalThis.__smallE2EObserver = new MutationObserver(()=>{globalThis.__smallE2E.live ||= !!document.querySelector('[data-conversation-stream-id]'); globalThis.__smallE2E.samples.push({at:Date.now(),text:document.querySelector('[data-conversation-stream-text]')?.innerText||'',phase:document.querySelector('[data-conversation-phase]')?.innerText||''});}); globalThis.__smallE2EObserver.observe(document.body,{childList:true,subtree:true,characterData:true});");
  evidence.planning_started_at = new Date().toISOString();
  await click('[data-action="orchestrator-send-message"]');
  await waitFor("new URL(location.href).searchParams.get('session')", "new Session", 90_000);
  evidence.session_id = await evaluate("new URL(location.href).searchParams.get('session')");
  await waitFor("!!document.querySelector('[data-conversation-stream-id]') || document.querySelector('.task-decision-band,.proposal-workspace,.task-checkpoint-notice')", "task execution or decision", 120_000);
  evidence.first_state = await evaluate("({url:location.href,text:document.body.innerText.slice(-4500),live:!!document.querySelector('[data-conversation-stream-id]'),proposal:!!document.querySelector('[data-action=\"confirm-dag-proposal\"]')})");
  await waitFor("!!document.querySelector('[data-conversation-stream-id]') || !!document.querySelector('[data-agent-delegation-drawer]') || document.body.innerText.includes('Completed')", "started multi-agent execution", 120_000);
  }
  let deadline = sixNodeFanIn ? Date.parse(evidence.planning_started_at) + 300_000 : Date.now() + (webRecovery ? 600_000 : 480_000);
  let proposalCorrectionDeadline = null;
  while (Date.now() < deadline) {
    if ((!resumeSession || approveExistingPlan) && !evidence.approved && await evaluate("!document.querySelector('[data-conversation-stream-id]') && [...document.querySelectorAll('[data-action=\"review-task-plan\"]')].some(item=>item.getBoundingClientRect().width>0) && !document.querySelector('[data-action=\"confirm-dag-proposal\"]')")) {
      await click('[data-action="review-task-plan"]');
    }
    if ((!resumeSession || approveExistingPlan) && !evidence.approved && await evaluate("!document.querySelector('[data-conversation-stream-id]') && [...document.querySelectorAll('[data-action=\"confirm-dag-proposal\"]')].some(item=>!item.disabled&&item.getBoundingClientRect().width>0)")) {
      await click('[data-action="confirm-dag-proposal"]');
      await waitFor(`fetch('/api/sessions/${evidence.session_id}').then(response=>response.json()).then(detail=>!!detail.agent_dag)`, "persisted UI-approved DAG", 60_000);
      evidence.approved = true;
      deadline = Date.now() + (reviewerFanIn ? 1_800_000 : systemFanIn || webRecovery || normalCollaboration ? 600_000 : 240_000);
    }
    const state = await evaluate(`fetch('/api/sessions/${evidence.session_id}').then(response=>response.json()).then(detail=>({
      session_status:detail.session?.status,dag_id:detail.agent_dag?.dag_id,dag_status:detail.agent_dag?.status,
      token_ceiling:detail.agent_dag?.policy?.max_total_tokens,
      nodes:detail.agent_dag?.nodes?.map(node=>({id:node.node_id,name:node.name,status:node.status,model:node.binding_snapshot?.model,role:node.role,kind:node.kind,
        depends_on:node.depends_on,reviewer_node_id:node.reviewer_node_id,final_aggregate:node.metadata?.final_aggregate===true,review_input:node.metadata?.review_input,
        evidence_mode:node.metadata?.evidence_mode,requires_live_verification:node.metadata?.requires_live_verification})),
      live:!!document.querySelector('[data-conversation-stream-id]'),text:document.body.innerText.slice(-6000),paused:!!document.querySelector('.task-checkpoint-notice'),
      latest_proposal:${sixNodeFanIn} ? (()=>{const action=[...(detail.conversation_actions||[])].reverse().find(item=>item.tool_name==='dag_propose' && item.status==='succeeded');
        return action ? {action_id:action.action_id,reviewable:action.result?.reviewable ?? action.result?.proposal?.reviewable,
          intent_conformance:action.result?.intent_conformance,warnings:action.result?.proposal?.warnings} : null;})() : null
    }))`);
    evidence.last_state = state;
    if (sixNodeFanIn && !evidence.approved) {
      if (state.latest_proposal?.reviewable === false) {
        proposalCorrectionDeadline ??= Date.now() + 180_000;
        evidence.planning_blocker = { ...state.latest_proposal, correction_deadline: new Date(proposalCorrectionDeadline).toISOString() };
        if (Date.now() >= proposalCorrectionDeadline) throw new Error("Proposal remains reviewable=false after 3 minutes of normal Main Agent correction; see planning_blocker intent gaps and warnings");
      } else if (state.latest_proposal?.reviewable === true) {
        proposalCorrectionDeadline = null;
      }
    }
    if (state.dag_status === "completed" && state.session_status === "completed" && !state.live) break;
    if (["failed", "cancelled"].includes(state.dag_status)) throw new Error(`Real DAG ended with ${state.dag_status}`);
    await delay(1_000);
  }
  if (sixNodeFanIn && !evidence.approved) throw new Error("No reviewable proposal approved within the 5-minute planning deadline; see last_state and planning_blocker");
  evidence.samples ||= await evaluate("globalThis.__smallE2E ? {live:globalThis.__smallE2E.live,sample_count:globalThis.__smallE2E.samples.length} : null");
  assert.equal(evidence.last_state?.dag_status, "completed", `Real UI task did not complete before its deadline: ${evidence.last_state?.session_status || "unknown"}; plan approved=${evidence.approved === true}`);
  if (resumeSession) {
    await loadConversationHistoryUntil('[data-orchestration-summary="true"]');
  }
  await waitFor("document.querySelector('.task-header-title-row > .badge')?.innerText.trim() === 'Completed' && document.querySelectorAll('.orchestrator-chat-feed [data-orchestration-summary=\"true\"]').length === 1", "visible current-task completion and final delivery", 60_000);
  await evaluate("document.querySelector('.orchestrator-chat-feed [data-orchestration-summary=\"true\"]')?.scrollIntoView({block:'start',behavior:'instant'})");
  await delay(500);
  evidence.final = await evaluate("({url:location.href,text:document.body.innerText.slice(-7000),live:!!document.querySelector('[data-conversation-stream-id]'),paused:!!document.querySelector('.task-checkpoint-notice'),drawer:!!document.querySelector('[data-agent-delegation-drawer]')})");
  evidence.final.current_task_status = await evaluate("document.querySelector('.task-header-title-row > .badge')?.innerText.trim()");
  evidence.final.visible_deliveries = await evaluate("document.querySelectorAll('.orchestrator-chat-feed [data-orchestration-summary=\"true\"]').length");
  assert.equal(evidence.last_state.dag_status, "completed", "No completed real DAG was observed");
  assert.equal(evidence.last_state.nodes.length, sixNodeFanIn ? 6 : 2);
  if (!resumeSession) assert.equal(evidence.last_state.token_ceiling, undefined,
    "An ordinary DAG must not silently inherit a token ceiling");
  assert.ok(evidence.last_state.nodes.some(node=>/flash/i.test(node.model)));
  assert.ok(evidence.last_state.nodes.every(node=>node.status === "completed"));
  if (!normalCollaboration) assert.ok(evidence.last_state.nodes.some(node=>/pro/i.test(node.model)));
  evidence.delivery = await evaluate(`fetch('/api/sessions/${evidence.session_id}/messages?limit=500').then(response=>response.json()).then(data=>data.items.filter(item=>item.content?.orchestration_summary===true).map(item=>({id:item.message_id,text:item.content.text,contract:item.content.completion_contract?.status})))`);
  assert.equal(evidence.delivery.length, 1);
  assert.equal(evidence.delivery[0].contract, "satisfied");
  if (reviewerFanIn) assert.match(evidence.delivery[0].text, /测试数据[\s\S]*非业务数据/u, "Final delivery must identify the controlled test data");
  assert.equal(evidence.final.live, false, "Real multi-agent task did not reach a terminal UI state");
  assert.equal(evidence.final.paused, false, "Real multi-agent task ended at a recovery boundary");
  assert.equal(evidence.final.current_task_status, "Completed");
  assert.equal(evidence.final.visible_deliveries, 1);
  if (!resumeSession) assert.ok(evidence.samples?.live, "No live stream was observed");
  const activityMinimize = '.task-workspace-rail-header [data-action="toggle-task-rail"]';
  if (await visiblePoint(activityMinimize)) {
    await click(activityMinimize);
    await waitFor(`!document.querySelector(${JSON.stringify(activityMinimize)})?.checkVisibility({checkVisibilityCSS:true})`, "minimized Task activity before child inspection");
    evidence.minimized_task_activity_before_inspection = true;
  }
  const screenshot = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(path.join(output, "completed.png"), Buffer.from(screenshot.data, "base64"));
  evidence.children = await evaluate(`fetch('/api/sessions/${evidence.session_id}').then(response=>response.json()).then(async detail=>{
    return Promise.all(detail.agent_delegations.map(async item=>{
      const child=await(await fetch('/api/sessions/'+item.child_session_id)).json();
      const inspection=${sixNodeFanIn || normalCollaboration} ? await(await fetch('/api/agent-runs/'+item.agent_run_id+'/inspection?message_limit=100&action_limit=200&event_limit=500')).json() : null;
      return {node:item.node_id,name:item.node_name,task:item.task_id,session:item.child_session_id,model:item.model,status:child.session.status,
        result_id:item.latest_result_id,inspection,
        checkpoint:{status:child.task_checkpoint?.status,contract:child.task_checkpoint?.provider_state?.completion_contract?.status,next_action:child.task_checkpoint?.next_action},
        actions:(child.conversation_actions||[]).map(action=>({id:action.action_id,tool:action.tool_name,status:action.status,code:action.error_code,document_format:action.result?.document_format})),
        events:[...new Set((item.events||[]).map(event=>event.type))]};
    }));
  })`);
  if (normalCollaboration) {
    assert.match(evidence.main_model.model, /deepseek.*pro/iu);
    assert.deepEqual(evidence.children.map(child => child.name).sort(), ["clock-check", "loop-check"]);
    assert.equal(evidence.children.length, 2, "Normal collaboration must not create extra Reviewer or final workers");
    for (const child of evidence.children) {
      const node = evidence.last_state.nodes.find(item => item.id === child.node);
      assert.equal(node.role, "worker");
      assert.deepEqual(node.depends_on, []);
      assert.notEqual(node.final_aggregate, true);
      assert.match(child.model, /deepseek.*flash/iu);
      assert.ok(!child.inspection.messages.filter(message => message.role === "orchestrator")
        .some(message => String(message.content?.text || "").trim().startsWith("{")), "Workers must reply naturally rather than submit passing JSON");
      const assignment = child.inspection.messages.filter(message => message.role === "user").map(message => String(message.content?.text || "")).join("\n");
      assert.ok(!assignment.includes(child.name === "clock-check" ? "loop-check" : "clock-check"), "An independent worker must not inherit sibling instructions or the parent request");
      assert.ok(!assignment.includes("Inspect the produced result against this node's objective"), "A supplied task must not receive a default self-review instruction");
    }
    const clock = evidence.children.find(child => child.name === "clock-check");
    assert.equal(clock.actions.length, childSourceFailure ? 2 : 1);
    const clockReads = clock.actions.filter(action => action.tool === "system_clock_read");
    assert.equal(clockReads.length, 1);
    assert.equal(clockReads[0].status, "succeeded");
    if (childSourceFailure) {
      const failedReads = clock.actions.filter(action => action.tool === "web_fetch" && action.status === "failed");
      assert.equal(failedReads.length, 1);
      const contract = clock.inspection.messages.filter(message => message.role === "orchestrator" && message.content?.completion_contract).at(-1)?.content?.completion_contract;
      assert.equal(contract?.status, "satisfied");
      assert.ok(contract.evidence_warnings?.length);
      assert.ok(contract.failed_action_ids.includes(failedReads[0].id));
      assert.match(evidence.delivery[0].text, /未(?:取得|获取|获取到)|无法|失败|没有(?:取得|获取)/u);
      evidence.child_source_failure = { failed_action_id: failedReads[0].id, contract, reruns: 0 };
    }
    assert.equal(evidence.children.find(child => child.name === "loop-check").actions.length, 0);
    evidence.main_inspection = await evaluate(`fetch('/api/sessions/${evidence.session_id}').then(response=>response.json()).then(async detail=>{
      const id=detail.session.metadata.latest_agent_dag_aggregation_run_id;
      return id ? (await fetch('/api/agent-runs/'+id+'/inspection?message_limit=100&action_limit=100')).json() : null;
    })`);
    assert.ok(evidence.main_inspection, "Main must perform one final integration rather than create a synthesis subtask");
    const parentScope = await evaluate(`fetch('/api/sessions/${evidence.session_id}').then(response=>response.json()).then(detail=>({reduce:detail.session.metadata.orchestration_reduce,subagent:detail.session.metadata.subagent}))`);
    assert.notEqual(parentScope.reduce, true, "A completed Main integration must not turn later user messages into synthesis executions");
    assert.notEqual(parentScope.subagent, true, "The Main conversation must remain a Main Agent");
    evidence.parent_execution_scope = parentScope;
    const handoff = evidence.main_inspection.actions.find(action => action.tool_call_id === `dag-results-${evidence.main_inspection.agent_run_id}`);
    assert.ok(handoff?.turn_request_id?.startsWith(`dag-delivery:${evidence.last_state.dag_id}:`), "Main integration must have its own durable turn scope");
    evidence.main_integration_actions = evidence.main_inspection.actions.filter(action => action.turn_request_id === handoff.turn_request_id);
    const reads = evidence.main_integration_actions.filter(action => action.tool_name === "subagent_list" && action.arguments.include_context === true);
    if (!childSourceFailure && !childToolTrace) {
      assert.ok(reads.some(action => action.arguments.task_id === clock.task && action.status === "succeeded"), "Main must actually read its clock worker context");
      assert.ok(reads.some(action => action.result?.context && action.status === "succeeded"), "A small child context must reach Main directly rather than be reduced to a second-read locator");
    } else if (childSourceFailure) {
      const clockReceipt = clock.inspection.actions.find(action => action.tool_name === "system_clock_read").result;
      assert.ok(evidence.delivery[0].text.includes(clockReceipt.iso_utc), "Main must preserve the actual child clock receipt");
      assert.match(evidence.delivery[0].text, /web_dns_failed|ENOTFOUND/u);
      evidence.child_source_failure.main_context_reads = reads.length;
      evidence.child_source_failure.scope = "Natural completion and faithful Main delivery; explicit context-read capability is covered separately by normal collaboration";
    } else {
      const clockReceipt = clock.inspection.actions.find(action => action.tool_name === "system_clock_read").result;
      assert.ok(evidence.delivery[0].text.includes(clockReceipt.iso_utc.slice(0, 10)) && evidence.delivery[0].text.includes(clockReceipt.iso_utc.slice(11, 19)), "Main must preserve the actual child UTC date and time without requiring an ISO presentation format");
      evidence.child_tool_trace_scope = "Shared child UI tool rendering and normal Main integration; not a mandatory context-read tool-selection test";
    }
    const contextReadIds = new Set(reads.map(action => action.action_id));
    assert.ok(!evidence.main_integration_actions.some(action => action.tool_name === "tool_result_read" && contextReadIds.has(action.arguments.action_id)), "Small child contexts must reach Main without a required second tool-result read");
    assert.ok(evidence.main_integration_actions.every(action => ["dag_status", "subagent_list", "tool_result_read"].includes(action.tool_name) && action.status === "succeeded"));
    assert.ok(!evidence.delivery[0].text.trim().startsWith("{"));
    evidence.execution_runs = await evaluate(`fetch('/api/agent-runs?limit=100').then(response=>response.json()).then(data=>data.items.filter(run=>run.workflow_run_id===${JSON.stringify(evidence.last_state.dag_id)}).map(run=>({id:run.agent_run_id,node:run.node_run_id,purpose:run.metadata?.execution_purpose,status:run.status})))`);
    for (const child of evidence.children) assert.equal(evidence.execution_runs.filter(run => run.node === child.node).length, 1,
      "A completed worker must not be automatically rerun for review or presentation");
  }
  if (reviewerFanIn) {
    const nodes = evidence.last_state.nodes;
    const workers = evidence.children.filter(child => /flash/iu.test(child.model));
    const reviewerNode = nodes.filter(node => node.role === "reviewer" && node.kind === "reviewer");
    const finalNodes = nodes.filter(node => node.final_aggregate);
    assert.equal(workers.length, 4);
    assert.equal(reviewerNode.length, 1);
    assert.equal(finalNodes.length, 1);
    const reviewer = evidence.children.find(child => child.node === reviewerNode[0].id);
    assert.match(reviewer.model, /pro/iu);
    assert.match(evidence.children.find(child => child.node === finalNodes[0].id).model, /pro/iu);
    assert.deepEqual([...reviewerNode[0].depends_on].sort(), workers.map(child => child.node).sort());
    assert.deepEqual([...finalNodes[0].depends_on].sort(), [...workers.map(child => child.node), reviewer.node].sort());
    const receipts = [];
    for (const worker of workers) {
      const node = nodes.find(item => item.id === worker.node);
      assert.equal(node.role, "worker");
      assert.equal(node.reviewer_node_id, reviewer.node);
      assert.deepEqual(node.depends_on, []);
      const result = worker.inspection.result_output;
      const fixture = fanInManifest.files.find(file => file.worker_id === result?.worker_id);
      assert.ok(fixture, "Worker must identify its assigned fixture shard");
      assert.equal(result.test_data, true);
      assert.equal(result.head_marker, fixture.head);
      assert.equal(result.tail_marker, fixture.tail);
      assert.equal(result.common_marker, fixture.common);
      assert.equal(result.shard_value, fixture.shard_value);
      assert.equal(result.source_bytes, fixture.size_bytes);
      const clock = worker.inspection.actions.filter(action => action.tool_name === "system_clock_read");
      const reads = worker.inspection.actions.filter(action => action.tool_name === "workspace_read_text");
      assert.equal(clock.length, 1);
      assert.equal(clock[0].status, "succeeded");
      assert.equal(reads.length, 1);
      const receipt = reads[0];
      assert.equal(receipt.status, "succeeded");
      assert.equal(receipt.arguments.path, fixture.path);
      assert.equal(receipt.result.size_bytes, fixture.size_bytes);
      assert.equal(createHash("sha256").update(receipt.result.content).digest("hex"), fixture.sha256, "Actual workspace tool receipt must contain the complete fixture");
      assert.ok(!worker.inspection.actions.some(action => /^web_/u.test(action.tool_name)), "Fan-in workers must stay offline");
      const receiptBytes = Buffer.byteLength(JSON.stringify(receipt), "utf8");
      assert.ok(receiptBytes >= 8 * 1024 && receiptBytes <= 16 * 1024, "Each real workspace execution receipt must be 8–16 KiB");
      receipts.push({ node: worker.node, worker_id: result.worker_id, result_id: worker.result_id, action_id: receipt.action_id,
        path: fixture.path, bytes: receiptBytes, content_bytes: fixture.size_bytes,
        original_execution_bytes: Buffer.byteLength(JSON.stringify(worker.inspection.acceptance_result.evidence.execution), "utf8") });
    }
    assert.equal(new Set(receipts.map(receipt => receipt.worker_id)).size, 4);
    assert.equal(new Set(receipts.map(receipt => receipt.result_id)).size, 4);
    const totalReceiptBytes = receipts.reduce((sum, receipt) => sum + receipt.bytes, 0);
    assert.ok(totalReceiptBytes > 48 * 1024, "Raw upstream execution receipts must actually exceed the old 48 KiB total evidence ceiling");
    const originalExecution = workers.map(worker => ({ task_id: worker.task,
      result_id: worker.result_id, execution: worker.inspection.acceptance_result.evidence.execution }));
    for (const entry of originalExecution) {
      assert.equal(entry.execution.omitted_action_count, 0, "Persisted original execution must retain every action");
      const receipt = entry.execution.actions.find(action => action.tool_name === "workspace_read_text");
      const fixture = fanInManifest.files.find(file => file.path === receipt?.arguments.path);
      assert.ok(fixture);
      assert.equal(createHash("sha256").update(receipt.result.content).digest("hex"), fixture.sha256);
    }
    const legacyExecutionPayloadBytes = Buffer.byteLength(JSON.stringify({ dag_id: evidence.last_state.dag_id, execution: originalExecution }), "utf8");
    assert.ok(legacyExecutionPayloadBytes > 48 * 1024, "Original execution alone must exceed the old 48 KiB whole Reviewer payload limit, even before review_targets");
    evidence.reviewer_fan_in = { ...evidence.reviewer_fan_in, receipts, total_receipt_bytes: totalReceiptBytes,
      legacy_execution_payload_min_bytes: legacyExecutionPayloadBytes,
      legacy_payload_proof: "Read-only recomputation of original persisted execution; excludes review_targets, so this is a strict lower bound for the old full Reviewer payload",
      review_input: reviewerNode[0].review_input };
    await writeFile(path.join(output, "original-execution.json"), JSON.stringify(originalExecution, null, 2));
    assert.ok(reviewerNode[0].review_input.evidence_bytes > 0 && reviewerNode[0].review_input.evidence_bytes <= 48 * 1024,
      "Current bounded Reviewer input metadata must fit the real 48 KiB budget despite larger original receipts");
    assert.equal(reviewer.inspection.acceptance_result.status, "verified");
    const review = reviewer.inspection.acceptance_result.evidence.review;
    assert.equal(review.verdict, "accepted");
    assert.ok(review.criteria.length >= 4 && review.criteria.every(criterion => criterion.passed === true));
    for (const receipt of receipts) assert.ok(review.criteria.some(criterion => JSON.stringify(criterion).includes(receipt.worker_id)), "Independent Reviewer must report each worker's acceptance");
    assert.deepEqual([...reviewerNode[0].review_input.result_ids].sort(), workers.map(worker => worker.result_id).sort());
    const readResults = reviewer.inspection.actions.filter(action => action.tool_name === "agent_dependency_result_read" && action.status === "succeeded")
      .flatMap(action => action.result?.mode === "batch" ? action.result.results : [action.result]);
    const dependencyReads = [];
    for (const worker of workers) {
      const payload = canonicalJson(worker.inspection.result_output);
      const complete = readResults.find(result => result?.result_id === worker.result_id && result.field === "typed_output" &&
        result.complete === true && result.source_materialized_complete === true && result.path === undefined);
      if (complete) {
        assert.equal(complete.source_chars, payload.length);
        assert.equal(complete.source_bytes, Buffer.byteLength(payload, "utf8"));
        assert.equal(complete.source_ref.start, 0);
        assert.equal(complete.source_ref.end, payload.length);
        assert.equal(complete.source_ref.sha256, createHash("sha256").update(payload).digest("hex"));
        dependencyReads.push({ result_id: worker.result_id, mode: "complete", source_bytes: complete.source_bytes, sha256: complete.source_ref.sha256 });
      } else {
        const pages = [...new Map(readResults.filter(result => result?.result_id === worker.result_id && result.field === "typed_output" && Number.isInteger(result.page))
          .map(result => [result.page, result])).values()].sort((left, right) => left.page - right.page);
        assert.ok(pages.length && pages.length === pages[0].page_count, "Reviewer must actually read every dependency page, not just inspect references");
        let offset = 0;
        for (const [index, page] of pages.entries()) {
          assert.equal(page.page, index + 1);
          assert.equal(page.offset_bytes, offset);
          offset += Buffer.byteLength(page.content, "utf8");
        }
        assert.equal(pages.at(-1).next_offset_bytes, null);
        assert.equal(offset, pages[0].original_bytes);
        assert.deepEqual(JSON.parse(pages.map(page => page.content).join("")), worker.inspection.result_output);
        dependencyReads.push({ result_id: worker.result_id, mode: "pages", page_count: pages.length, source_bytes: offset });
      }
    }
    evidence.reviewer_fan_in = { ...evidence.reviewer_fan_in,
      reviewer_node: reviewer.node, reviewer_session: reviewer.session, review_input: reviewerNode[0].review_input, dependency_reads: dependencyReads, verdict: review };
    await writeFile(path.join(output, "reviewer-fan-in.json"), JSON.stringify(evidence.reviewer_fan_in, null, 2));
  }
  if (systemFanIn) {
    const nodes = evidence.last_state.nodes;
    assert.deepEqual(nodes.map(node => node.name).sort(), ["clock-1", "clock-2", "clock-3", "clock-4", "reviewer", "final"].sort());
    assert.equal(new Set(nodes.map(node => node.id)).size, 6);
    const byName = new Map(nodes.map(node => [node.name, node]));
    assert.equal(evidence.children.length, 6);
    for (const node of nodes) {
      assert.equal(node.evidence_mode, "mixed");
      assert.notEqual(node.requires_live_verification, true);
    }
    const workers = evidence.children.filter(child => /^clock-[1-4]$/u.test(child.name));
    const reviewer = evidence.children.find(child => child.node === byName.get("reviewer").id);
    const final = evidence.children.find(child => child.node === byName.get("final").id);
    assert.equal(workers.length, 4);
    assert.match(reviewer.model, /deepseek.*pro/iu);
    assert.match(final.model, /deepseek.*pro/iu);
    assert.equal(byName.get("reviewer").role, "reviewer");
    assert.equal(byName.get("reviewer").kind, "reviewer");
    assert.equal(byName.get("final").role, "worker");
    assert.equal(byName.get("final").kind, "agent_task");
    assert.equal(byName.get("final").final_aggregate, true);
    assert.deepEqual([...byName.get("reviewer").depends_on].sort(), workers.map(worker => worker.node).sort());
    assert.deepEqual([...byName.get("final").depends_on].sort(), [...workers.map(worker => worker.node), reviewer.node].sort());
    const readResults = reviewer.inspection.actions.filter(action => action.tool_name === "agent_dependency_result_read" && action.status === "succeeded")
      .flatMap(action => action.result?.mode === "batch" ? action.result.results : [action.result]);
    const clocks = [];
    for (const worker of workers) {
      assert.match(worker.model, /deepseek.*flash/iu);
      const node = nodes.find(item => item.id === worker.node);
      assert.equal(node.name, worker.name);
      assert.equal(node.role, "worker");
      assert.equal(node.kind, "agent_task");
      assert.deepEqual(node.depends_on, []);
      assert.equal(node.reviewer_node_id, reviewer.node);
      const actions = worker.inspection.actions;
      assert.equal(actions.length, 1, "Each local worker must execute exactly one clock tool and no other tools");
      const action = actions[0];
      assert.equal(action.tool_name, "system_clock_read");
      assert.equal(action.status, "succeeded");
      assert.equal(action.result.ok, true);
      assert.ok(Number.isFinite(Date.parse(action.result.iso_utc)));
      assert.ok(action.result.timezone);
      const frozenOutput = worker.inspection.result_output;
      let result = frozenOutput;
      if (typeof result.node_id !== "string") {
        assert.equal(typeof frozenOutput.text, "string", "Clock result must expose typed fields or one complete structured JSON report");
        const reports = frozenOutput.text.match(/\{[^{}]*\}/gu) || [];
        assert.equal(reports.length, 1, "Clock report must contain exactly one unambiguous JSON object");
        result = JSON.parse(reports[0]);
      }
      const schema = worker.inspection.output_contract?.schema || worker.inspection.output_contract;
      const identity = schema?.properties?.node_id;
      const pinnedId = identity?.const ?? (identity?.enum?.length === 1 ? identity.enum[0] : undefined);
      if (pinnedId !== undefined) {
        assert.ok([node.name, node.id].includes(pinnedId), "Frozen node identity must belong to this clock worker");
        assert.equal(result.node_id, pinnedId);
      } else {
        assert.ok([node.name, node.id].includes(result.node_id), "Clock node_id must identify this exact logical or runtime node");
        if (identity?.enum) assert.ok(identity.enum.includes(result.node_id));
      }
      for (const field of ["iso_utc", "timezone", "utc_offset"]) assert.equal(result[field], action.result[field], "Worker must return actual receipt time/zone, not model guesses");
      const read = readResults.find(item => item?.result_id === worker.result_id && item.field === "typed_output" &&
        item.complete === true && item.source_materialized_complete === true &&
        (item.path === undefined || typeof frozenOutput.text === "string" && JSON.stringify(item.path) === '["text"]'));
      assert.ok(read, "Reviewer must actually consume each complete frozen clock result");
      const text = read.path === undefined ? canonicalJson(frozenOutput) : frozenOutput.text;
      assert.equal(read.content, text, "Dependency read must return the complete persisted field, including intro and evidence text");
      assert.equal(read.source_chars, text.length);
      assert.equal(read.source_bytes, Buffer.byteLength(text, "utf8"));
      assert.equal(read.source_ref.sha256, createHash("sha256").update(text).digest("hex"));
      assert.equal(read.source_ref.start, 0);
      assert.equal(read.source_ref.end, text.length);
      assert.deepEqual(read.source_ref.path, read.path);
      clocks.push({ node: worker.node, name: node.name, session: worker.session, result_id: worker.result_id, action_id: action.action_id, status: action.status,
        report_source: result === frozenOutput ? "result_output" : "result_output.text.unique_flat_json", report: result, receipt: action.result,
        dependency_read_path: read.path || null, dependency_read_source_chars: read.source_chars, dependency_read_digest: read.source_ref.sha256 });
    }
    const review = reviewer.inspection.acceptance_result.evidence.review;
    assert.equal(reviewer.inspection.acceptance_result.status, "verified");
    assert.equal(review.verdict, "accepted");
    assert.ok(review.criteria.length >= 4 && review.criteria.every(criterion => criterion.passed === true));
    for (const worker of workers) assert.ok(review.criteria.some(criterion => JSON.stringify(criterion).includes(worker.name)));
    assert.deepEqual([...byName.get("reviewer").review_input.result_ids].sort(), workers.map(worker => worker.result_id).sort());
    for (const child of evidence.children) assert.ok(child.inspection.actions.every(action =>
      ["system_clock_read", "agent_dependency_result_read"].includes(action.tool_name) && action.status === "succeeded"), "System fan-in must stay local, file-free and successful");
    assert.ok(final.inspection.actions.some(action => action.tool_name === "agent_dependency_result_read"));
    assert.ok(!evidence.delivery[0].text.trim().startsWith("{"), "Final delivery must be normal Markdown, not a raw structured report");
    assert.match(evidence.delivery[0].text, /\p{Script=Han}/u);
    evidence.system_fan_in = { ...evidence.system_fan_in, clocks, node_ids_by_name: Object.fromEntries(nodes.map(node => [node.name, node.id])),
      reviewer_session: reviewer.session, review_input: byName.get("reviewer").review_input,
      verdict: review, final_session: final.session, final_delivery: evidence.delivery[0].id };
    await writeFile(path.join(output, "system-fan-in.json"), JSON.stringify(evidence.system_fan_in, null, 2));
  }
  for (const child of evidence.children) {
    assert.equal(child.status, "completed");
    assert.equal(child.checkpoint.status, "completed");
    assert.equal(child.checkpoint.contract, "satisfied");
    assert.equal(child.checkpoint.next_action, null);
    const activity = `.conversation-agent-activity-detail:has([data-action="open-agent-delegation-conversation"][data-node-id="${child.node}"])`;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (!await evaluate(`document.querySelector(${JSON.stringify(activity)})?.open === true`)) {
        await click(`${activity} > summary`);
        await delay(500);
      }
      const opened = await evaluate(`document.querySelector(${JSON.stringify(activity)})?.open === true`);
      console.log(`Opening ${child.model} work, attempt ${attempt + 1}: expanded=${opened}`);
      if (!opened) continue;
      await click(`[data-action="open-agent-delegation-conversation"][data-node-id="${child.node}"]`);
      await delay(500);
      if (await evaluate("!!document.querySelector('[data-agent-conversation-panel]')")) break;
    }
    await waitFor("document.querySelector('[data-agent-conversation-transcript]')?.innerText.includes('Final reply')", "child final reply", 30_000);
    await waitFor(`!document.querySelector('[data-agent-conversation-panel] .agent-live-empty[role="status"]') && (${child.actions.length === 0} || !!document.querySelector('.agent-delegation-actions'))`, "loaded child tools or a valid tool-free reply");
    console.log(`Inspecting completed ${child.model} child: ${child.session}`);
    child.drawer = await evaluate(`(() => {const panel=document.querySelector('[data-agent-conversation-transcript]');return {
      final_replies:[...panel.querySelectorAll('.agent-conversation-entry.agent header')].filter(item=>item.innerText.includes('Final reply')).length,
      text:panel.innerText,execution_record:!!document.querySelector('.agent-conversation-process'),
      tools:document.querySelector('.agent-delegation-actions')?.innerText || '',
      duplicated_result:!!panel.querySelector('.agent-readable-result')};})()`);
    assert.equal(child.drawer.final_replies, 1);
    assert.equal(child.drawer.execution_record, true);
    assert.equal(child.drawer.duplicated_result, false);
    assert.ok(child.actions.every(action => child.drawer.tools.includes(action.tool)));
    const structuredReports = await evaluate("[...document.querySelectorAll('[data-agent-conversation-transcript] .agent-conversation-entry.agent')].filter(item=>item.querySelector('.agent-readable-fields')).length");
    assert.ok(structuredReports <= 1, "The completed structured report must not repeat inside the conversation");
    await evaluate("[...document.querySelectorAll('[data-agent-conversation-transcript] .agent-conversation-entry.agent')].find(item=>item.querySelector('header')?.innerText.includes('Final reply'))?.scrollIntoView({block:'start'})");
    const drawerScreen = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(path.join(output, `${sixNodeFanIn || normalCollaboration ? `${child.node}-` : ""}${child.model}-drawer.png`), Buffer.from(drawerScreen.data, "base64"));
    await click('[data-action="open-agent-delegation-task"]');
    await waitFor(`location.search.includes('${child.session}') && !!document.querySelector('.subagent-task-feed')`, "full child conversation");
    await waitFor("!document.querySelector('[role=\"dialog\"][aria-modal=\"true\"]')", "closed inspection drawer");
    await delay(500);
    child.full_task = await evaluate(`(() => {const feed=document.querySelector('.subagent-task-feed');return {
      final_replies:[...feed.querySelectorAll('.agent-conversation-entry.agent header')].filter(item=>item.innerText.includes('Final reply')).length,
      text:feed.innerText,duplicated_result:!!feed.querySelector('.agent-readable-result'),
      paused:document.body.innerText.includes('Response paused')};})()`);
    assert.equal(child.full_task.final_replies, 1);
    assert.equal(child.full_task.duplicated_result, false);
    assert.equal(child.full_task.paused, false);
    child.header = await evaluate("document.querySelector('[data-task-header-context]')?.innerText || ''");
    assert.ok(child.header.includes(child.model));
    assert.ok(!child.header.includes('Main Agent') && !child.header.includes('Model not selected'));
    assert.ok(!child.full_task.text.includes('Node-local execution contract') && !child.full_task.text.includes('Return a JSON object matching'));
    if (normalCollaboration && child.actions.length) {
      await waitFor("!!document.querySelector('.subagent-task-feed .conversation-turn-timeline')", "persisted child tool trace");
      await click('.subagent-task-feed .conversation-turn-timeline > summary');
      child.tool_trace = await evaluate("[...document.querySelectorAll('.subagent-task-feed .conversation-turn-step')].map(step=>({title:step.querySelector('header')?.innerText,status:step.querySelector('.conversation-turn-step-status')?.innerText,result:step.querySelector('.conversation-turn-step-result')?.innerText}))");
      assert.ok(child.actions.every(action => child.tool_trace.some(step => step.title?.includes(action.tool) && step.status === '已完成')),
        "Flash child uses the same completed tool timeline as its Main Agent");
      if (childToolTrace && child.name === "clock-check") {
        const receipt = child.inspection.actions.find(action => action.tool_name === "system_clock_read").result;
        assert.ok(child.tool_trace.some(step => step.result?.includes(receipt.iso_utc)), "Child clock result must be directly visible, not only inside raw response details");
      }
      await evaluate("document.querySelector('.subagent-task-feed .conversation-turn-timeline')?.scrollIntoView({block:'start',behavior:'instant'})");
      const toolScreen = await send("Page.captureScreenshot", { format: "png" });
      await writeFile(path.join(output, `${child.node}-tool-trace.png`), Buffer.from(toolScreen.data, "base64"));
    }
    await evaluate("[...document.querySelectorAll('.subagent-task-feed .agent-conversation-entry.agent')].find(item=>item.querySelector('header')?.innerText.includes('Final reply'))?.scrollIntoView({block:'start'})");
    const childScreen = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(path.join(output, `${sixNodeFanIn ? `${child.node}-` : ""}${child.model}-conversation.png`), Buffer.from(childScreen.data, "base64"));
    await send("Page.navigate", { url: `${origin}?nav=orchestrator&session=${evidence.session_id}` });
    await waitFor(`document.readyState==='complete' && location.search.includes('${evidence.session_id}') && !!document.querySelector('.orchestrator-chat-feed')`, "parent task after child inspection");
    await loadConversationHistoryUntil('.orchestrator-chat-feed [data-action="open-agent-delegation-conversation"]');
    await waitFor("!!document.querySelector('.orchestrator-chat-feed [data-action=\"open-agent-delegation-conversation\"]')", "loaded historical child activity");
    await delay(1_000);
  }
  const flashChild = evidence.children.find(child=>/flash/i.test(child.model));
  if (webRecovery) {
    if (optionalEmptySource) {
      assert.ok(flashChild.actions.some(action => action.tool === "web_fetch" && action.status === "failed" && action.code === "web_fetch_empty_content"), "The real empty page failure must be reproduced, not just a successful source lookup");
      assert.equal(flashChild.actions.filter(action => action.tool === "web_fetch" && action.status === "failed").length, 1);
      assert.equal(flashChild.checkpoint.contract, "satisfied");
    } else assert.ok(flashChild.actions.some(action => action.tool === "web_search"));
    assert.ok(flashChild.actions.some(action => action.tool === "web_fetch" && action.status === "succeeded" && action.document_format === "pdf"));
  } else assert.equal(flashChild.actions.filter(action=>action.tool === "system_clock_read" && action.status === "succeeded").length, 1);
  assert.ok(flashChild.events.includes("tool.completed") && flashChild.events.includes("agent.message.delta"));
  if (process.argv.includes("--followup-recovery")) {
    const endpoint = `/api/sessions/${evidence.session_id}`;
    const before = await evaluate(`fetch(${JSON.stringify(endpoint)}).then(response=>response.json()).then(detail=>({dag:detail.agent_dag.dag_id,checkpoint:detail.task_checkpoint.checkpoint_id}))`);
    await click('[data-action="toggle-task-execution-options"]');
    await click('[data-action="select-task-route"][data-mode="direct"]');
    await typeInto('textarea[data-field="planner.intent"]', "请详细解释为什么可恢复的 DAG 不应重复执行已完成节点，以及主 Agent 和子 Agent 如何协作。分八段讲清楚，直接用中文回复，不调用工具、不创建文件、不创建新工作流。");
    await click('[data-action="orchestrator-send-message"]');
    await waitFor(`fetch(${JSON.stringify(endpoint)}).then(response=>response.json()).then(detail=>detail.task_checkpoint?.checkpoint_id!==${JSON.stringify(before.checkpoint)} && !!document.querySelector('[data-conversation-stream-text]')?.textContent.trim() && !document.querySelector('[data-conversation-stream-id]')?.dataset.conversationStreamId.startsWith('dag-delivery:') && !!document.querySelector('[data-action="interrupt-conversation"]:not(:disabled)'))`, "new followup checkpoint and partial streaming, not replayed DAG delivery", 180_000);
    const partialScreen = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(path.join(output, "followup-streaming.png"), Buffer.from(partialScreen.data, "base64"));
    await click('[data-action="interrupt-conversation"]');
    await waitFor(`!!document.querySelector('[data-action="respond-studio-dialog"][data-response="0"]')?.checkVisibility({checkVisibilityCSS:true})`, "Stop and save confirmation");
    await click('[data-action="respond-studio-dialog"][data-response="0"]');
    await waitFor(`fetch(${JSON.stringify(endpoint)}).then(response=>response.json()).then(detail=>detail.task_checkpoint?.status==='resumable')`, "durable manual interruption", 60_000);
    const paused = await evaluate(`fetch(${JSON.stringify(endpoint)}).then(response=>response.json()).then(detail=>({dag:detail.agent_dag.dag_id,dag_status:detail.agent_dag.status,checkpoint:detail.task_checkpoint.checkpoint_id,source_user:detail.task_checkpoint.source_user_message_id,status:detail.task_checkpoint.status,route:{connection:detail.session.metadata.conversation_provider_connection_id,model:detail.session.metadata.conversation_model},execution_profile:detail.task_checkpoint.route_profile}))`);
    evidence.followup_recovery = { paused };
    assert.equal(paused.dag, before.dag);
    assert.equal(paused.dag_status, "completed");
    assert.notEqual(paused.checkpoint, before.checkpoint);
    const previousOrigin = await evaluate("performance.timeOrigin");
    await send("Page.reload");
    await waitFor(`performance.timeOrigin!==${previousOrigin} && document.readyState==='complete' && !!document.querySelector('[data-action="resume-task-checkpoint"]:not(:disabled)') && !document.querySelector('[data-conversation-stream-id]')`, "actual reload exposes saved followup Continue", 60_000);
    assert.notEqual(await evaluate("document.querySelector('.task-header-title-row > .badge')?.innerText.trim()"), "Completed", "The old completed DAG must not mask the interrupted current turn");
    const pausedScreen = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(path.join(output, "followup-paused-after-reload.png"), Buffer.from(pausedScreen.data, "base64"));
    await click('[data-action="resume-task-checkpoint"]');
    await waitFor(`fetch(${JSON.stringify(endpoint)}).then(response=>response.json()).then(detail=>detail.task_checkpoint?.status==='completed' && detail.task_checkpoint?.resume_from_checkpoint_id===${JSON.stringify(paused.checkpoint)} && !document.querySelector('[data-conversation-stream-id]'))`, "new checkpoint attempt completes from the saved followup checkpoint", 240_000);
    const resumed = await evaluate(`fetch(${JSON.stringify(endpoint)}).then(response=>response.json()).then(detail=>({dag:detail.agent_dag.dag_id,dag_status:detail.agent_dag.status,checkpoint:detail.task_checkpoint.checkpoint_id,resume_from:detail.task_checkpoint.resume_from_checkpoint_id,source_user:detail.task_checkpoint.source_user_message_id,status:detail.task_checkpoint.status,route:{connection:detail.session.metadata.conversation_provider_connection_id,model:detail.session.metadata.conversation_model},execution_profile:detail.task_checkpoint.route_profile,receipt:(()=>{const content=[...detail.messages].reverse().find(message=>message.role==='orchestrator' && message.kind==='text' && message.content?.response_source==='provider')?.content;return {connection:content?.provider_connection_id,model:content?.requested_model};})(),summaries:detail.messages.filter(message=>message.content?.orchestration_summary===true).length}))`);
    evidence.followup_recovery.resumed = resumed;
    assert.equal(resumed.dag, before.dag);
    assert.equal(resumed.dag_status, "completed");
    assert.equal(resumed.status, "completed");
    assert.notEqual(resumed.checkpoint, paused.checkpoint);
    assert.equal(resumed.resume_from, paused.checkpoint);
    assert.equal(resumed.source_user, paused.source_user);
    assert.deepEqual(resumed.route, paused.route, "Resume silently changed the frozen model route");
    assert.deepEqual(resumed.receipt, paused.route, "Provider receipt does not match the selected connection and model");
    assert.deepEqual(resumed.execution_profile.discoverable_tool_names, paused.execution_profile.discoverable_tool_names);
    assert.equal(resumed.execution_profile.requires_web_evidence, paused.execution_profile.requires_web_evidence);
    assert.equal(resumed.execution_profile.orchestration_decision.requires_dag, paused.execution_profile.orchestration_decision.requires_dag);
    assert.equal(resumed.summaries, 1, "Resume duplicated the DAG delivery");
    assert.equal(await evaluate("!!document.querySelector('[data-action=\"resume-task-checkpoint\"]')"), false);
    await waitFor("document.querySelector('.task-header-title-row > .badge')?.innerText.trim() === 'Completed' && !document.querySelector('[data-action=\"interrupt-conversation\"]')", "terminal current-turn status after the durable workspace refresh", 60_000);
    const resumedScreen = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(path.join(output, "followup-resumed.png"), Buffer.from(resumedScreen.data, "base64"));
    evidence.followup_recovery = { paused, resumed, physical_ui_actions: ["select_main_agent_only", "send_followup", "interrupt", "confirm_stop_and_save", "reload", "continue"] };
  }
  evidence.ok = true;
} catch (error) {
  evidence.ok = false;
  evidence.error = error.stack || String(error);
  if (reviewerFanIn && evidence.session_id) {
    evidence.reviewer_fan_in.failure_inputs = await evaluate(`fetch('/api/sessions/${evidence.session_id}').then(response=>response.json()).then(async detail=>({
      review_input:detail.agent_dag?.nodes.find(node=>node.role==='reviewer')?.metadata?.review_input,
      original_execution:await Promise.all(detail.agent_delegations.filter(item=>/flash/i.test(item.model)&&item.agent_run_id).map(async item=>{
        const inspection=await(await fetch('/api/agent-runs/'+item.agent_run_id+'/inspection?message_limit=100&action_limit=200&event_limit=500')).json();
        return {task_id:item.task_id,result_id:item.latest_result_id,execution:inspection.acceptance_result?.evidence?.execution};
      }))
    }))`).catch(() => null);
    const originalExecution = evidence.reviewer_fan_in.failure_inputs?.original_execution;
    if (originalExecution) {
      evidence.reviewer_fan_in.failure_inputs.original_execution_bytes = Buffer.byteLength(JSON.stringify({ dag_id: evidence.last_state?.dag_id, execution: originalExecution }), "utf8");
      await writeFile(path.join(output, "original-execution.json"), JSON.stringify(originalExecution, null, 2));
    }
  }
  evidence.failure_ui = await evaluate("({url:location.href,text:document.body.innerText.slice(-12000)})").catch(() => null);
  const failureScreen = await send("Page.captureScreenshot", { format: "png" }).catch(() => null);
  if (failureScreen) await writeFile(path.join(output, "failure.png"), Buffer.from(failureScreen.data, "base64"));
  process.exitCode = 1;
} finally {
  await send("Emulation.setFocusEmulationEnabled", { enabled: false });
  socket.close();
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ output, ok: evidence.ok, error: evidence.error, session_id: evidence.session_id,
    main_model: evidence.main_model, live_seen: evidence.samples?.live,
    final: evidence.final ? { url:evidence.final.url,live:evidence.final.live,paused:evidence.final.paused } : null }, null, 2));
}
