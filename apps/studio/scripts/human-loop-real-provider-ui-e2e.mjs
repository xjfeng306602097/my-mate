import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { CdpWebSocket } from "./cdp-websocket.mjs";
import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const origin = process.env.MY_MATE_SMALL_E2E_STUDIO_URL;
const cdp = process.env.MY_MATE_SMALL_E2E_CDP_URL;
const profile = process.env.MY_MATE_SMALL_E2E_ISOLATED_PROFILE;
assert.ok(origin && cdp && profile, "Use the isolated real-provider launcher");
const output = path.resolve("output/human-loop-real-provider-ui-e2e", new Date().toISOString().replace(/[:.]/gu, "-"));
await mkdir(output, { recursive: true });
const evidence = { ok: false, scope: "Actual Studio UI, real configured models, empty isolated workspace; original session read-only; human decisions simulated by the test", output, origin, profile, samples: [], checks: [], exceptions: [] };
const resumeEvidence = process.env.MY_MATE_HUMAN_E2E_RESUME_EVIDENCE;
const resumeStarted = process.env.MY_MATE_HUMAN_E2E_RESUME_STARTED === "1";
const explicitApproval = process.env.MY_MATE_HUMAN_E2E_EXPLICIT_APPROVAL === "1";
const rejectButtonMode = process.env.MY_MATE_HUMAN_E2E_REJECT_BUTTON === "1";
let resumeDagId;
if (resumeEvidence) {
  const previous = JSON.parse(await readFile(resumeEvidence, "utf8"));
  assert.equal(path.resolve(previous.profile), path.resolve(profile));
  if (!previous.proposal_id && previous.session_id && rejectButtonMode) {
    const proposals = await (await fetch(`${origin}api/sessions/${previous.session_id}/dag-proposals`)).json();
    previous.proposal_id = proposals.items.find(item => ["draft", "review_ready"].includes(item.status))?.proposal_id;
    evidence.planning_recovery = { prior_error: previous.error, proposal_id: previous.proposal_id, mode: "Existing saved plan revalidated by normal UI approval; no replan or manual graph edits" };
  }
  resumeDagId = previous.failure_state?.dag_id || previous.samples?.findLast(sample => sample.dag_id)?.dag_id;
  assert.ok(previous.proposal_id && (!resumeDagId || resumeStarted), "Started workflows require explicit resume authorization");
  assert.ok(!previous.human_steps || previous.initial && previous.initial_hashes, "Human Loop recovery requires the original result and source baselines");
  if (resumeStarted) assert.ok(resumeDagId, "Started resume requires a recorded DAG ID");
  Object.assign(evidence, { session_id: previous.session_id, proposal_id: previous.proposal_id, original_session_id: previous.original_session_id,
    prompt: previous.prompt, started_at: previous.started_at, previous_evidence: path.resolve(resumeEvidence), checks: [...previous.checks],
    samples: [...previous.samples], native_permission: previous.native_permission, approved_at: previous.approved_at });
  for (const field of ["source_root", "planning_recovery", "technical_recovery", "technical_recoveries", "initial", "initial_hashes", "discussed", "frontend_submitted", "frontend_revision", "frontend_hashes", "backend_submitted", "backend_revision", "backend_hashes", "approval_submitted", "explicit_approval", "natural_language_approval_failure", "human_steps", "budget_maintenance", "budget_maintenance_history", "historical_end_ui_resume", "resolved_gate_ui_continuation"]) {
    if (previous[field] !== undefined) evidence[field] = previous[field];
  }
}
const target = (await (await fetch(`${cdp}/json/list`)).json()).find(item => item.type === "page" && item.url.startsWith(origin));
assert.ok(target, "The isolated Studio window must be running");
let socket = new CdpWebSocket(target.webSocketDebuggerUrl);
const pending = new Map();
let nextId = 0;
function receivePacket(raw) {
  const packet = JSON.parse(String(raw));
  if (packet.method === "Runtime.exceptionThrown") evidence.exceptions.push(packet.params.exceptionDetails.exception?.description || packet.params.exceptionDetails.text);
  const entry = pending.get(packet.id);
  if (!entry) return;
  pending.delete(packet.id);
  clearTimeout(entry.timer);
  packet.error ? entry.reject(new Error(packet.error.message)) : entry.resolve(packet.result);
}
socket.on("message", receivePacket);
await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
async function reconnect() {
  socket.close();
  socket = new CdpWebSocket(target.webSocketDebuggerUrl);
  socket.on("message", receivePacket);
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  await send("Runtime.enable");
  await send("Page.enable");
}
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 20000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function until(read, label, timeout = 60000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    let value;
    try { value = await read(); }
    catch (error) {
      if (!/Failed to fetch|Execution context was destroyed|Cannot find context with specified id|Observation HTTP (?:5\d\d|408|429)/iu.test(error.message)) throw error;
    }
    if (value) return value;
    await delay(500);
  }
  throw new Error(`Timed out: ${label}`);
}
async function click(selector, attempt = 0) {
  assert.ok(attempt < 20, `UI target did not stabilize: ${selector}`);
  const point = await until(() => evaluate(`(() => {for(const element of document.querySelectorAll(${JSON.stringify(selector)})){if(!element.checkVisibility()||element.disabled)continue;element.scrollIntoView({block:'center',behavior:'instant'});const rect=element.getBoundingClientRect();const point={x:rect.x+rect.width/2,y:rect.y+rect.height/2};if(element.contains(document.elementFromPoint(point.x,point.y)))return point;}return null;})()`), selector, 15000);
  await delay(350);
  const stable = await evaluate(`(() => {const element=document.elementFromPoint(${point.x},${point.y});return !!element?.closest(${JSON.stringify(selector)});})()`);
  if (!stable) return click(selector, attempt + 1);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...point, ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) });
}
async function type(selector, value) {
  await click(selector);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers: 2 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2 });
  await send("Input.insertText", { text: value });
}
async function screenshot(name) {
  const result = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(path.join(output, `${name}.png`), Buffer.from(result.data, "base64"));
  evidence.screenshots ||= [];
  evidence.screenshots.push({ name, at: new Date().toISOString(), file: `${name}.png` });
}
async function save() { await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2)); }
const checked = message => { evidence.checks.push(message); console.log(JSON.stringify({ check: message })); };
async function state() {
  return evaluate(`(async()=>{const response=await fetch('/api/sessions/${evidence.session_id}');if(!response.ok)throw new Error('Observation HTTP '+response.status);const detail=await response.json();const interactionsResponse=await fetch('/api/sessions/${evidence.session_id}/human-interactions');if(!interactionsResponse.ok)throw new Error('Human Loop observation HTTP '+interactionsResponse.status);const interactions=await interactionsResponse.json();const dag=detail.agent_dag;const actions=detail.conversation_actions||[];return {at:new Date().toISOString(),session_status:detail.session.status,dag_id:dag?.dag_id,dag_status:dag?.status,budget:dag?.budget_usage,
    checkpoint:detail.task_checkpoint?{status:detail.task_checkpoint.status,reason:detail.task_checkpoint.reason}:null,
    workspace_change_review:detail.workspace_change_set?{id:detail.workspace_change_set.change_set_id,status:detail.workspace_change_set.status,file_count:detail.workspace_change_set.changes?.length,blocked_reason:detail.workspace_change_set.blocked_reason}:null,
    nodes:dag?.nodes.map(node=>({id:node.node_id,definition_id:node.definition_node_id||node.metadata.definition_node_id,name:node.name,status:node.status,task_id:node.task_id,model:node.binding_snapshot?.model,connection:node.binding_snapshot?.provider_connection_id,generation:node.metadata.execution_generation,result_id:node.metadata.completed_result_id,error:node.error,metadata:{blocked_reason:node.metadata.blocked_reason,rework_history:node.metadata.rework_history}})),
    gates:(detail.agent_dag_gates||[]).map(gate=>({id:gate.gate_id,node_id:gate.node_id,status:gate.status,category:gate.category,prompt:gate.prompt,response:gate.response})),
    delegations:(detail.agent_delegations||[]).map(item=>({node_id:item.node_id,run_id:item.agent_run_id,session_id:item.child_session_id,status:item.status,model:item.model})),
    human_jobs:(interactions.requests||[]).filter(item=>item.source==='workflow_review').map(item=>({id:item.request_id,job:{state:item.state,intent:item.messages?.filter(message=>message.role==='user').at(-1)?.intent,gate_id:item.request_id,error:item.error}})),
    recent_actions:actions.slice(-5).map(action=>({tool:action.tool_name,status:action.status,error:action.error_code})),
    proposals:(await(await fetch('/api/sessions/${evidence.session_id}/dag-proposals')).json()).items||[]};})()`);
}
async function observe() {
  const current = await state();
  const signature = JSON.stringify([current.dag_status,current.checkpoint,current.nodes,current.gates,current.human_jobs]);
  if (signature !== evidence.last_signature) {
    evidence.last_signature = signature;
    evidence.samples.push(current);
    const name = `transition-${String(evidence.samples.length).padStart(3, "0")}`;
    await screenshot(name);
    current.screenshot = `${name}.png`;
    if (current.dag_id && await evaluate("!!document.querySelector('[data-action=open-task-workflow-progress]')")) {
      if (await evaluate("!!document.querySelector('.human-loop-panel')")) await click(".human-loop-panel [data-human-close]");
      await click('[data-action="open-task-workflow-progress"]');
      await until(() => evaluate("!!document.querySelector('[data-action=select-workflow-progress-node]')"), "live workflow graph");
      await screenshot(`${name}-workflow`);
      current.workflow_screenshot = `${name}-workflow.png`;
      await click('[data-action="return-from-workflow-preview"]');
    }
    await save();
    console.log(JSON.stringify({ at: current.at, status: current.dag_status || current.session_status, nodes: current.nodes?.map(node => `${node.id}:${node.status}`), gates: current.gates.map(gate => `${gate.node_id}:${gate.status}:${gate.category || "business"}`), jobs: current.human_jobs.map(item => `${item.job.intent}:${item.job.state}`) }));
  }
  return current;
}
function assertHealthy(current, allowApprovalTimeout = false) {
  assert.ok(!["failed", "cancelled"].includes(current.dag_status), `DAG ended ${current.dag_status}`);
  const failed = current.nodes?.filter(node => node.status === "failed") || [];
  assert.equal(failed.length, 0, `Failed workflow nodes: ${JSON.stringify(failed)}`);
  const technical = current.gates.filter(gate => gate.status === "pending" && gate.category);
  assert.equal(technical.length, 0, `Technical gate blocks actual execution: ${JSON.stringify(technical)}`);
  const failedJob = current.human_jobs.find(item => item.job.state === "failed");
  if (failedJob && allowApprovalTimeout) {
    assert.ok(evidence.approval_submitted && evidence.backend_revision, "Explicit approval recovery requires completed selective rework");
    assert.equal(failedJob.id, evidence.backend_revision.gates.find(gate => gate.status === "pending")?.id);
    assert.match(failedJob.job.error, /^Provider did not return a response within 60 seconds /u);
    evidence.natural_language_approval_failure = failedJob;
    return;
  }
  assert.ok(!failedJob, `Human decision failed: ${JSON.stringify(failedJob)}`);
}
async function waitGate(previousIds = []) {
  return until(async () => {
    const current = await observe();
    assertHealthy(current);
    const ready = current.gates.some(gate => gate.status === "pending" && !gate.category && !previousIds.includes(gate.id));
    const runLimit = Number(process.env.MY_MATE_HUMAN_E2E_TEST_RUN_LIMIT || 0);
    if (ready && runLimit && (!evidence.budget_maintenance || Number(evidence.budget_maintenance.after || evidence.budget_maintenance.before) < runLimit)) {
      assert.ok(Number.isSafeInteger(runLimit) && runLimit > 0 && runLimit <= 36, "Explicit test run extension must remain bounded");
      assert.ok(!current.nodes.some(node => node.status === "running"), "Extend the test budget only at an idle Human Gate");
      const maintenance = await evaluate(`(async()=>{const endpoint='/api/agent-dags/${current.dag_id}';const before=await(await fetch(endpoint)).json();if(before.dag.policy.max_total_agent_runs>=${runLimit})return {changed:false,before:before.dag.policy.max_total_agent_runs};for(const [action,body] of [['pause',{reason:'Isolated E2E infrastructure maintenance: explicitly extend test run ceiling for two human rework rounds; not a business decision.'}],['resume',{reason:'Resume unchanged pending Human Gate after audited test budget extension.',budget:{max_total_agent_runs:${runLimit}}}]]){const response=await fetch(endpoint+'/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});if(!response.ok)throw new Error('Test budget maintenance '+action+' failed: '+response.status);}return {changed:true,before:before.dag.policy.max_total_agent_runs,after:${runLimit},at:new Date().toISOString(),scope:'Operator infrastructure API, not UI business acceptance'};})()`);
      evidence.budget_maintenance_history ||= evidence.budget_maintenance ? [evidence.budget_maintenance] : [];
      evidence.budget_maintenance_history.push(maintenance);
      evidence.budget_maintenance = maintenance;
      await save();
      const restored = await state();
      for (const node of current.nodes) assert.equal(restored.nodes.find(candidate => candidate.id === node.id)?.result_id, node.result_id, "Budget extension changed completed work");
      assert.deepEqual(restored.gates.filter(gate => gate.status === "pending").map(gate => gate.id), current.gates.filter(gate => gate.status === "pending").map(gate => gate.id), "Budget extension replaced the business Human Gate");
      checked("Audited operator test-budget extension retained all results and the same pending business Gate; not counted as UI business coverage");
    }
    return ready ? current : null;
  }, "actual workers and Review reach a new Human Gate", 2400000);
}
async function sourceHashes() {
  const database = new DatabaseSync(path.join(profile, "runtime/_storage/control-plane.sqlite3"), { readOnly: true });
  let root;
  try {
    const row = database.prepare("select json_text from json_records where path = ?").get(`conversation-coding-workspaces/${evidence.session_id}/current.json`);
    const transaction = row ? JSON.parse(row.json_text) : JSON.parse(await readFile(path.join(profile, "runtime/conversation-coding-workspaces", evidence.session_id, "current.json"), "utf8"));
    root = path.resolve(transaction.sandbox_root);
    assert.ok(root.startsWith(`${path.resolve(profile)}${path.sep}`), "Test transaction escaped the isolated profile");
    evidence.source_root = root;
  } finally { database.close(); }
  const result = {};
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (["node_modules", ".git", ".venv", "__pycache__", "dist", ".pytest_cache"].includes(entry.name)) continue;
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(filename);
      else if (/\.(?:tsx?|jsx?|css|html|py|json|toml|txt|md)$/iu.test(entry.name)) result[path.relative(root, filename).replaceAll("\\", "/")] = createHash("sha256").update(await readFile(filename)).digest("hex");
    }
  }
  await visit(root);
  return result;
}
function branch(current, id) { return current.nodes.find(node => node.definition_id === id); }
async function respond(text, intent) {
  if (!await evaluate("!!document.querySelector('.human-loop-panel')")) await click("[data-human-open]");
  await until(() => evaluate("!!document.querySelector('.human-loop-panel [data-human-draft]')"), "Human panel opened");
  await screenshot(`human-${evidence.human_steps || 0}-${intent}-opened`);
  await type("[data-human-draft]", text);
  await screenshot(`human-${evidence.human_steps || 0}-${intent}`);
  evidence.human_steps = (evidence.human_steps || 0) + 1;
  await click(`[data-human-intent="${intent}"]`);
}
try {
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.bringToFront");
  await send("Emulation.setDeviceMetricsOverride", { width: 2300, height: 1200, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  if (!resumeEvidence) {
  const originalId = "sess_20261017T100950938Z_000_k3m2bg";
  const original = await (await fetch(`http://127.0.0.1:6374/api/sessions/${originalId}`)).json();
  const brief = original.messages.find(message => message.role === "user").content.text;
  evidence.original_session_id = originalId;
  const task = `${brief}\n\n这是同一业务需求的真实隔离E2E，不是只输出方案，先创建可审批DAG，等待我在界面审批后再实际写文件和执行检查。以下修正优先于上面的旧描述：人工反馈交给主Agent选择frontend/backend直接返工，改完进Review，再次人工验收；不能为了派工先多跑一次Review。\n使用恰好7个稳定节点ID：ux_design、architecture、frontend、backend、review、human_acceptance、testing_passed。ux_design与architecture没有依赖并发；frontend仅依赖ux_design；backend仅依赖architecture；review仅依赖frontend和backend；human_acceptance依赖review；testing_passed依赖human_acceptance且只在人工approved时结束。模型不得替换：UX deepseek Connection/deepseek-v4-pro，架构及Review quya-api Connection/gpt-6.1-sol，前后端 deepseek Connection/deepseek-flash。Review是普通agent_task，按真实成果选择approved或revise；只在revise时选frontend/backend返工，返回review；human_acceptance是human_gate，auto_resume=false，允许主Agent按自然语言选择同样的返工范围，返回review。不要自动代表人工通过，测试过程中我会实际提交意见。\n从空工作区创建可运行的React+TypeScript+Vite前端以及FastAPI+SQLite数据库后端。先在两个设计节点分别将UI规范及API契约写入docs/下，明确对齐接口基线，再由开发节点写真实代码和测试。每个节点只做自己的任务，不重复生成完整报告；不要求子Agent统一JSON，不添加额外Reviewer或质量关卡，不以mock替代后端数据库。开发与Review需要workspace_run_command运行检查；使用足够工具轮次（每个执行节点max_tool_rounds=80），不要添加token产出限制或因成本替换模型。允许联网安装必需依赖；如需权限按正式授权流程处理。所有修改仅限本次隔离工作区，不修改my-mate仓库。`;
  const actualTask = rejectButtonMode ? `真实多Agent E2E：从空工作区做一个可运行的团队任务看板，不是只写方案。保留原流程：UX与API架构并行→前后端实现→Review→人工验收→最终Testing。必须支持注册登录、创建编辑卡片、TODO/DOING/DONE三列拖拽和列内排序、REST前后端分离、SQLite持久化。测试中我会实际按Reject只要求前端改进，主Agent应理解意见、只派前端、保留后端、回Review再人工验收；不要先额外跑Review派工。
实现选择简单可运行方案：frontend/原生HTML+CSS+JS，不依赖打包；backend/Python3标准库http.server+sqlite3，密码使用加盐哈希、登录会话，真实接口和数据，不用mock。服务兼容从同一端口提供frontend页面；同一workspace中的文件以相对路径连接。API契约先明确响应结构、鉴权、任务字段和排序。每个节点只做职责范围，产物写实际文件，自然语言交付，不要求统一JSON，不加质量关卡、不限制产出。允许workspace读写和sh命令执行检查，不需要联网安装或访问任何真实密钥，不修改my-mate仓库。
先生成可审批DAG，等待界面确认后再执行。恰好7个稳定ID：ux_design、architecture、frontend、backend、review、human_acceptance、testing_passed。ux_design和architecture无依赖；frontend依赖ux_design和architecture；backend依赖architecture；review依赖frontend和backend；human_acceptance依赖review；testing_passed依赖human_acceptance仅人工approved才执行。模型冻结：ux_design和testing_passed用deepseek Connection/deepseek-v4-pro；architecture和review用quya-api Connection/gpt-6.1-sol；frontend和backend用deepseek Connection/deepseek-flash。review是普通agent_task，审核真实文件和检查结果，需要修改才选择frontend或backend返工回review。human_acceptance是human_gate，auto_resume=false，rejected支持主Agent选frontend/backend返工回review，再开新人工门。testing_passed是agent_task，人工approved后运行真实注册/登录/创建/编辑/移动/刷新持久化检查并保存测试报告。UX和architecture分别写docs/简洁规范与API契约，其余写真实代码。工具权限含workspace_apply_operations、text_file_create、workspace_run_command、workspace_read_text、agent_dependency_result_read。节点工具预算80轮、共享工具预算256轮、总运行预算24次与7200秒，保持可恢复，不静默换模型。` : task;
  evidence.prompt = actualTask;
  await until(() => evaluate("document.querySelectorAll('[data-action=select-conversation-model]').length>0"), "available actual model routes", 120000);
  await click(".task-chat-model-picker > summary");
  await click('[data-action="select-conversation-model"][data-connection-id="quya-api"][data-model="gpt-6.1-sol"]');
  await click('[data-action="toggle-task-execution-options"]');
  await click('[data-action="select-task-route"][data-mode="workflow"]');
  await type('textarea[data-field="planner.intent"]', actualTask);
  evidence.started_at = new Date().toISOString();
  await screenshot("00-original-brief-entered");
  await click('[data-action="orchestrator-send-message"]');
  evidence.session_id = await until(() => evaluate("new URL(location.href).searchParams.get('session')"), "UI-created isolated business task");
  evidence.url = `${origin}?nav=orchestrator&session=${evidence.session_id}`;
  await save();
  console.log(JSON.stringify({ phase: "actual_planning", session: evidence.session_id, url: evidence.url, output }));
  const proposal = await until(async () => {
    const current = await observe();
    assert.ok(current.checkpoint?.status !== "failed", "Actual planning turn failed");
    assert.ok(current.checkpoint?.status !== "resumable", `Actual planning paused: ${current.checkpoint?.reason}`);
    const ready = current.proposals.find(item => item.status === "review_ready");
    if (!ready || await evaluate("!!document.querySelector('[data-conversation-stream-id]')")) return null;
    return evaluate(`fetch('/api/sessions/${evidence.session_id}/dag-proposals/${ready.proposal_id}').then(response=>response.json()).then(value=>value.proposal)`);
  }, "real main Agent creates reviewable plan", 600000);
  evidence.proposal_id = proposal.proposal_id;
  await writeFile(path.join(output, "approved-proposal.json"), JSON.stringify(proposal, null, 2));
  const expected = { ux_design: [], architecture: [], frontend: ["ux_design"], backend: ["architecture"], review: ["frontend", "backend"], human_acceptance: ["review"], testing_passed: ["human_acceptance"] };
  if (rejectButtonMode) expected.frontend.push("architecture");
  assert.equal(proposal.dag_definition.nodes.length, 7);
  for (const node of proposal.dag_definition.nodes) {
    assert.deepEqual([...node.depends_on].sort(), expected[node.node_id]?.toSorted(), `Wrong dependency for ${node.node_id}`);
    if (["human_acceptance", "testing_passed"].includes(node.node_id)) continue;
    const model = node.node_id === "ux_design" ? "deepseek-v4-pro" : ["frontend", "backend"].includes(node.node_id) ? "deepseek-flash" : "gpt-6.1-sol";
    assert.equal(node.model_requirement.model, model, `Wrong model for ${node.node_id}`);
  }
  checked("Real model planning preserved all seven nodes, exact models and required dependency topology");
  } else {
    const previousDocument = await evaluate("performance.timeOrigin");
    await send("Page.navigate", { url: `${origin}?nav=orchestrator&session=${evidence.session_id}` });
    await until(() => evaluate(`performance.timeOrigin !== ${previousDocument} && document.readyState === 'complete'`), "restored task document loaded");
    if (resumeStarted) {
      await click(`[data-action="select-session"][data-session-id="${evidence.session_id}"]`);
      await until(() => evaluate("!!document.querySelector('[data-action=open-task-rail-tab]')"), "existing business task restored");
      let restored = await observe();
      assert.equal(restored.dag_id, resumeDagId, "Refuse to resume a different workflow");
      if (rejectButtonMode && process.env.MY_MATE_HUMAN_E2E_RETRY_RECOVERY === "1") {
        const recoveryGate = restored.gates.find(item => item.status === "pending" && item.category === "completion_contract");
        const recoveryNode = process.env.MY_MATE_HUMAN_E2E_RETRY_NODE || "frontend";
        assert.ok(["frontend", "review", "testing_passed"].includes(recoveryNode));
        assert.ok(recoveryGate && recoveryGate.node_id === branch(restored, recoveryNode).id, "Retry only the observed technical failure");
        const before = await (await fetch(`${origin}api/agent-dags/${restored.dag_id}`)).json();
        assert.ok(!before.agent_runs.some(run => run.status === "running"));
        await click('[data-action="open-task-rail-tab"][data-tab="task"]');
        await screenshot("technical-pagination-block-before-retry");
        await click(`[data-action="resolve-task-agent-dag-gate"][data-gate-id="${recoveryGate.id}"][data-decision="continue"]`);
        const receipt = { gate_id: recoveryGate.id, node: recoveryNode, at: new Date().toISOString(), reason: process.env.MY_MATE_HUMAN_E2E_RETRY_REASON || "Corrected completion classification of a non-existent tool result page; retry from the saved frontend checkpoint, not accept_partial", policy_before: before.dag.policy };
        evidence.technical_recoveries ||= evidence.technical_recovery ? [evidence.technical_recovery] : [];
        evidence.technical_recoveries.push(receipt);
        evidence.technical_recovery ||= receipt;
        await save();
        restored = await until(async () => { const current = await state(); return !current.gates.some(item => item.id === recoveryGate.id && item.status === "pending") ? current : null; }, "actual Retry resolves technical Gate");
        checked(`Retried the exact saved ${recoveryNode} failure through its actual UI button after the recorded code fix; no partial acceptance or budget extension`);
      }
      assertHealthy(restored, explicitApproval);
      if (restored.dag_status === "paused") {
        await click('[data-action="open-task-rail-tab"][data-tab="task"]');
        if (evidence.explicit_approval) {
          assert.ok(restored.nodes.every(node => node.status === "completed" || node.definition_id === "testing_passed" && node.status === "queued"));
          await screenshot("08-repaired-end-before-explicit-ui-resume");
          evidence.historical_end_ui_resume = { at: new Date().toISOString(), gate_id: evidence.explicit_approval.gate_id, scope: "Resume only the deterministically requeued End after audited historical condition repair; no new human approval" };
        }
        await click('[data-action="resume-agent-dag"]');
      } else {
        const recordedGate = evidence.explicit_approval && evidence.historical_end_ui_resume
          ? await (await fetch(`${origin}api/agent-dags/${restored.dag_id}`)).json() : null;
        const resumedEnd = evidence.explicit_approval && evidence.historical_end_ui_resume &&
          ["ready", "completed"].includes(restored.dag_status) && !restored.gates.some(gate => gate.status === "pending") &&
          !recordedGate.gates.some(gate => gate.status === "pending") &&
          recordedGate.gates.some(gate => gate.gate_id === evidence.explicit_approval.gate_id && gate.status === "approved") &&
          restored.nodes.every(node => node.status === "completed" || node.definition_id === "testing_passed" && node.status === "queued");
        const approvedCompletion = evidence.explicit_approval && restored.dag_status === "completed" && restored.nodes.every(node => node.status === "completed");
        assert.ok(["running", "waiting_human"].includes(restored.dag_status) || resumedEnd || approvedCompletion, "Existing workflow must be active or have recorded UI approval and End continuation");
      }
      checked(restored.dag_status === "paused" ? "Resumed the same persisted business DAG through the actual UI, without replanning or reapproving design work"
        : "Reattached to the same active persisted business DAG without dispatching duplicate work");
    } else {
    await until(() => evaluate("!!document.querySelector('[data-action=review-task-plan]') || !!document.querySelector('[data-action=confirm-dag-proposal]')"), "saved real plan restored in the UI");
    assert.ok(!(await state()).dag_id, "Saved real plan was already started; refuse duplicate approval");
    checked("Restored the existing unstarted real-model plan from persisted data without replanning");
    }
  }
  if (!resumeStarted) {
  if (!await evaluate("!![...document.querySelectorAll('[data-action=confirm-dag-proposal]')].find(item=>item.checkVisibility()&&!item.disabled)")) await click('[data-action="review-task-plan"]');
  await delay(1500);
  await screenshot("01-real-plan-before-approval");
  await click('[data-action="confirm-dag-proposal"]');
  const approval = await promisify(execFile)("pwsh.exe", ["-NoProfile", "-File", path.resolve("apps/studio/scripts/native-isolated-workspace-approval.ps1"),
    "-DesktopProcessId", process.env.MY_MATE_SMALL_E2E_DESKTOP_PID, "-ScreenshotPath", path.join(output, "native-workspace-permission.png")], { windowsHide: true, timeout: 45000 });
  evidence.native_permission = approval.stdout.trim();
  evidence.approved_at = new Date().toISOString();
  }
  const initial = evidence.initial || await waitGate();
  evidence.initial = initial;
  evidence.initial_hashes ||= await sourceHashes();
  await save();
  assert.ok(Object.keys(evidence.initial_hashes).some(filename => filename.startsWith("frontend/")), "No actual frontend files");
  assert.ok(Object.keys(evidence.initial_hashes).some(filename => filename.startsWith("backend/")), "No actual backend files");
  checked("Actual design, architecture, frontend, backend and Review reached first Human Gate");
  if (!evidence.frontend_submitted) await screenshot("02-first-human-gate");
  if (!rejectButtonMode) {
  if (!evidence.discussed && !(await state()).human_jobs.some(item => item.job.intent === "discuss")) {
    await respond("这是测试中的人工意见：看板视觉层级需要调整，只修改前端。把看板主标题改成“团队协作工作台 · 验收修订一”，三列间距至少24px；后端API、数据库和认证保持不变。请先讨论影响范围，暂时不要派工。", "discuss");
  }
  const discussed = evidence.discussed || await until(async () => {
    const current = await observe();
    assertHealthy(current);
    return current.human_jobs.find(item => item.job.intent === "discuss" && item.job.state === "waiting") ? current : null;
  }, "actual Main Agent discusses without dispatch", 180000);
  for (const id of ["frontend", "backend", "review"]) assert.equal(branch(discussed,id).result_id, branch(initial,id).result_id, "Discussion reran a task");
  evidence.discussed = discussed;
  await save();
  checked("Natural-language discussion dispatches no development or Review work");
  if (!evidence.frontend_submitted) await screenshot("03-discussion-no-dispatch");
  }
  if (!evidence.frontend_revision && !evidence.frontend_submitted) {
  if (rejectButtonMode) {
    const gate = initial.gates.find(item => item.status === "pending" && !item.category);
    assert.ok(gate);
    await click('[data-action="review-task-gate"]');
    await type(`[data-task-gate-response="${gate.id}"]`, "本次测试人工拒绝：只调整前端，将看板主标题改为“团队协作工作台 · 验收修订一”，三列间距至少24px，并添加清晰的空列状态提示。后端API、数据库和认证保持不变。请直接指派前端修改，改好再Review并让我重新验收。");
    await screenshot("03-real-reject-button-with-frontend-feedback");
    await click(`[data-action="resolve-task-agent-dag-gate"][data-gate-id="${gate.id}"][data-decision="stop"]`);
    checked("Pressed the actual Reject button with frontend-only guidance; no direct API gate mutation");
  } else {
  await until(() => evaluate("!!document.querySelector('[data-human-open]:not([hidden])')"), "pending review restored after UI reload");
  await respond("按刚才的意见继续，只调整前端主标题为“团队协作工作台 · 验收修订一”并优化三列间距，后端保持不变。", "continue");
  }
  evidence.frontend_submitted = true;
  await save();
  }
  const captureFrontendGate = !evidence.frontend_revision;
  const frontendRevision = evidence.frontend_revision || await waitGate(initial.gates.map(gate => gate.id));
  assert.equal(branch(frontendRevision,"backend").result_id, branch(initial,"backend").result_id, "Frontend request reran backend");
  assert.notEqual(branch(frontendRevision,"frontend").result_id, branch(initial,"frontend").result_id, "Frontend was not revised");
  evidence.frontend_revision = frontendRevision;
  evidence.frontend_hashes ||= await sourceHashes();
  assert.deepEqual(Object.entries(evidence.frontend_hashes).filter(([filename]) => filename.startsWith("backend/")), Object.entries(evidence.initial_hashes).filter(([filename]) => filename.startsWith("backend/")), "Backend files changed during frontend-only rework");
  checked("Human feedback actually revised frontend, preserved backend result/files, reran Review and opened a fresh Human Gate");
  if (captureFrontendGate) await screenshot("04-frontend-rework-new-human-gate");
  await save();
  if (rejectButtonMode) evidence.backend_revision = frontendRevision;
  if (!evidence.backend_revision && !evidence.backend_submitted) {
  await respond("这是第二轮测试意见：前端不再修改。请只让后端增加只读 GET /api/health，返回JSON {status:'ok',service:'team-task-board'}，补上该接口的自动测试，保留既有认证、任务接口和数据。完成后重新Review，再让我验收。", "continue");
  evidence.backend_submitted = true;
  await save();
  }
  const captureBackendGate = !evidence.backend_revision;
  const backendRevision = evidence.backend_revision || await waitGate(frontendRevision.gates.map(gate => gate.id));
  assert.equal(branch(backendRevision,"frontend").result_id, branch(frontendRevision,"frontend").result_id, "Backend request reran frontend");
  if (!rejectButtonMode) assert.notEqual(branch(backendRevision,"backend").result_id, branch(frontendRevision,"backend").result_id, "Backend was not revised");
  evidence.backend_revision = backendRevision;
  evidence.backend_hashes ||= await sourceHashes();
  assert.deepEqual(Object.entries(evidence.backend_hashes).filter(([filename]) => filename.startsWith("frontend/")), Object.entries(evidence.frontend_hashes).filter(([filename]) => filename.startsWith("frontend/")), "Frontend files changed during backend-only rework");
  if (!rejectButtonMode) checked("Second human feedback actually revised backend only and returned through Review to another Human Gate");
  if (captureBackendGate) await screenshot("05-backend-rework-new-human-gate");
  await save();
  if (evidence.historical_end_ui_resume) {
    checked("Explicit UI resume continues only the repaired End after a previously recorded human approval");
  } else if (explicitApproval && evidence.explicit_approval) {
    const current = await state();
    assertHealthy(current);
    const persisted = await (await fetch(`${origin}api/agent-dags/${current.dag_id}`)).json();
    assert.ok(persisted.gates.some(gate => gate.gate_id === evidence.explicit_approval.gate_id && gate.status === "approved"));
    assert.ok(!current.gates.some(gate => gate.status === "pending"));
    if (["running", "completed"].includes(current.dag_status)) {
      checked("Recorded real human approval is retained; only observing final Testing, without duplicate dispatch");
    } else {
    assert.equal(current.dag_status, "waiting_human");
    const previousDocument = await evaluate("performance.timeOrigin");
    await send("Page.navigate", { url: `${origin}?nav=agents` });
    await until(() => evaluate(`performance.timeOrigin !== ${previousDocument} && document.readyState === 'complete'`), "workflow activity document loaded");
    await reconnect();
    await until(() => evaluate("Number(document.querySelector('[data-action=switch-agent-tab][data-tab=runs] small')?.textContent) > 0"), "persisted workflow activity loaded");
    await until(async () => {
      if (await evaluate("!!document.querySelector('#agent-panel-runs')")) return true;
      await click('[data-action="switch-agent-tab"][data-tab="runs"]');
      return evaluate("!!document.querySelector('#agent-panel-runs')");
    }, "workflow activity tab selected");
    await click(`[data-action="select-agent-dag"][data-dag-id="${current.dag_id}"]`);
    await screenshot("07-resolved-human-gate-before-ui-continuation");
    await click(`[data-action="run-agent-dag"][data-dag-id="${current.dag_id}"]`);
    evidence.resolved_gate_ui_continuation = { gate_id: evidence.explicit_approval.gate_id, at: new Date().toISOString(), mode: "Physical Continue workflow button after persisted approval; no new business decision" };
    const activityDocument = await evaluate("performance.timeOrigin");
    await send("Page.navigate", { url: `${origin}?nav=orchestrator&session=${evidence.session_id}` });
    await until(() => evaluate(`performance.timeOrigin !== ${activityDocument} && document.readyState === 'complete'`), "conversation document loaded");
    await reconnect();
    await click(`[data-action="select-session"][data-session-id="${evidence.session_id}"]`);
    await until(() => evaluate("!!document.querySelector('[data-action=open-task-rail-tab]')"), "conversation restored after explicit continuation");
    await save();
    }
  } else if (explicitApproval) {
    const gate = backendRevision.gates.find(item => item.status === "pending" && !item.category);
    assert.ok(gate, "Explicit approval requires the fresh business Human Gate");
    assert.equal(branch(backendRevision, "human_acceptance").id, gate.node_id);
    if (await evaluate("!!document.querySelector('.human-loop-panel')")) await click(".human-loop-panel [data-human-close]");
    await click('[data-action="review-task-gate"]');
    await type(`[data-task-gate-response="${gate.id}"]`, rejectButtonMode ? "隔离E2E模拟人工验收：前端定向调整及Review已通过，明确批准进入最终Testing节点；不代表原业务验收。" : "隔离E2E模拟人工验收：两轮定向调整及Review已通过，明确批准进入最终Testing节点；不代表原业务验收。");
    await screenshot("06-explicit-human-approval-before-submit");
    await click(`[data-action="resolve-task-agent-dag-gate"][data-gate-id="${gate.id}"][data-decision="continue"]`);
    await until(async () => !(await state()).gates.some(item => item.id === gate.id && item.status === "pending"), "explicit UI approval resolves the same business Gate");
    evidence.explicit_approval = { gate_id: gate.id, at: new Date().toISOString(), mode: "Physical UI Approve button; no model interpretation or direct API decision" };
    evidence.approval_submitted = true;
    await save();
  } else if (!evidence.approval_submitted) {
  await respond("本条是隔离E2E的模拟人工验收：上述两轮定向调整已通过，继续进入testing_passed结束节点。", "continue");
  evidence.approval_submitted = true;
  await save();
  }
  evidence.final = await until(async () => {
    const current = await observe();
    assertHealthy(current);
    return current.dag_status === "completed" ? current : null;
  }, "explicit test approval reaches End", 600000);
  assert.ok(evidence.final.nodes.every(node => node.status === "completed"));
  assert.ok(!await evaluate("!![...document.querySelectorAll('[data-action=retry-task-summary]')].find(element=>element.checkVisibility())"), "A recovered final summary must not offer an obsolete retry");
  assert.deepEqual(evidence.exceptions, []);
  await screenshot("05-complete");
  checked(rejectButtonMode ? "Real Reject → main Agent selective frontend dispatch → Review → fresh Human Gate → actual UI Approve → Testing completed" : "Explicit simulated human acceptance completed the actual DAG after both selective rework loops");
  evidence.ok = true;
} catch (error) {
  evidence.error = error.stack || String(error);
  if (evidence.session_id) evidence.failure_state = await state().catch(() => null);
  if (evidence.failure_state?.delegations) {
    evidence.child_failures = await Promise.all(evidence.failure_state.delegations.filter(item => item.session_id).map(async item => {
      const actions = await (await fetch(`${origin}api/sessions/${item.session_id}/conversation-actions`)).json();
      return { node_id: item.node_id, child_session_id: item.session_id, actions: (actions.items || []).map(action => ({ tool: action.tool_name,
        status: action.status, error_code: action.error_code, error_message: action.error_message, created_at: action.created_at, completed_at: action.completed_at,
        command: action.tool_name === "workspace_run_command" ? action.arguments.command : undefined })) };
    }));
  }
  evidence.visible_failure = await evaluate("document.body.innerText.slice(-7000)").catch(() => null);
  await screenshot("failure").catch(() => {});
  process.exitCode = 1;
} finally {
  delete evidence.last_signature;
  evidence.finished_at = new Date().toISOString();
  await save();
  socket.close();
  console.log(JSON.stringify({ ok: evidence.ok, session_id: evidence.session_id, output, error: evidence.error }));
}
