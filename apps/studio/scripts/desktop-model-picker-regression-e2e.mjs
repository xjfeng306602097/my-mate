import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";

const origin = process.env.MY_MATE_SMALL_E2E_STUDIO_URL;
const cdp = process.env.MY_MATE_SMALL_E2E_CDP_URL;
assert.ok(origin && cdp && process.env.MY_MATE_SMALL_E2E_ISOLATED_PROFILE, "Run through the isolated real-provider launcher");
const expectRegression = process.argv.includes("--expect-regression");
const sourceFailure = process.argv.includes("--source-failure");
const toolTrace = process.argv.includes("--tool-trace");
const webLookup = process.argv.includes("--web-lookup") || sourceFailure;
assert.ok(!webLookup || !expectRegression, "Web lookup is a separate real-provider test");
const output = path.resolve(toolTrace ? "output/desktop-tool-trace" : sourceFailure ? "output/desktop-source-failure" : webLookup ? "output/desktop-web-lookup-latency" : "output/desktop-model-picker-regression", new Date().toISOString().replaceAll(":", "-"));
await mkdir(output, { recursive: true });
const evidence = { scope: `Actual source Electron, physical UI input, real ${process.env.MY_MATE_TEST_PROVIDER_CONNECTION_ID || "DeepSeek"}; isolated data`, expect_regression: expectRegression, cases: [], ok: false };
const targets = await (await fetch(`${cdp}/json/list`)).json();
const target = targets.find(item => item.type === "page" && item.url.startsWith(origin));
assert.ok(target, "Source Electron Studio window is required");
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
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 30_000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function wait(read, label, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
async function click(selector) {
  const point = await evaluate(`(() => { const element=[...document.querySelectorAll(${JSON.stringify(selector)})].find(item=>item.checkVisibility({checkVisibilityCSS:true})&&!item.disabled); if(!element)return null; element.scrollIntoView({block:'center',behavior:'instant'}); const bounds=element.getBoundingClientRect(); const point={x:bounds.left+bounds.width/2,y:bounds.top+bounds.height/2}; return element.contains(document.elementFromPoint(point.x,point.y))?point:null; })()`);
  assert.ok(point, `No enabled visible control: ${selector}`);
  await send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
}
async function screenshot(name) {
  const result = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(path.join(output, `${name}.png`), Buffer.from(result.data, "base64"));
}
async function pickerOptions() {
  return evaluate("[...document.querySelectorAll('[data-action=\"select-conversation-model\"]')].map(item=>({model:item.dataset.model,connection_id:item.dataset.connectionId,disabled:item.disabled}))");
}
async function selectModel(model) {
  await click(".task-chat-model-picker > summary");
  await click(`[data-action="select-conversation-model"][data-model="${model}"]`);
  await wait(() => evaluate(`document.querySelector('.task-chat-model-picker > summary strong')?.textContent === ${JSON.stringify(model)}`), `selected ${model}`);
}
async function workspace(sessionId) {
  return evaluate(`fetch('/api/sessions/${sessionId}').then(async response => { if(!response.ok)throw new Error('Read-only session inspection: '+response.status); return response.json(); })`);
}
async function completed(sessionId) {
  return wait(async () => {
    const detail = await workspace(sessionId);
    return detail.task_checkpoint?.status === "completed" ? detail : null;
  }, `completed real-provider task ${sessionId}`, 240_000);
}
try {
  await send("Page.bringToFront");
  await send("Input.setIgnoreInputEvents", { ignore: false });
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await wait(() => evaluate("!!document.querySelector('.task-start-button') && !!document.querySelector('.task-chat-model-picker')"), "new task composer");
  if (toolTrace) {
    await selectModel("deepseek-v4-pro");
    await evaluate(`(() => {
      globalThis.__toolTrace = [];
      const seen = new Set();
      const read = () => {
        for (const timeline of document.querySelectorAll('.conversation-turn-timeline.is-live')) {
          for (const step of timeline.querySelectorAll('article.conversation-turn-step')) {
            const record = { open: timeline.open, title: step.querySelector('header')?.innerText,
              preview: step.querySelector('.conversation-turn-step-preview')?.innerText || '',
              result: step.querySelector('.conversation-turn-step-result')?.innerText || '',
              error: step.querySelector('.conversation-turn-step-error')?.innerText || '',
              status: step.querySelector('.conversation-turn-step-status')?.innerText,
              running: step.classList.contains('is-running'),
              detail_open: step.querySelector('details')?.open || false };
            const key = JSON.stringify(record);
            if (!seen.has(key)) { seen.add(key); globalThis.__toolTrace.push(record); }
          }
        }
      };
      const observer = new MutationObserver(read);
      observer.observe(document.body, { childList: true, subtree: true });
    })()`);
    evidence.prompt = "真实工具过程 UI 回归。请按顺序实际调用工具：1. web_search 查询 earendil works pi agent loop。2. web_fetch 一次读取 https://my-mate-e2e-outage.invalid/source，这是故意失败的测试地址，不重试、不换浏览器，明确报告未获得此来源。3. workspace_run_command 在本地 Workspace 用 command=node、args=[\"-e\",\"setTimeout(()=>console.log('TOOL_TRACE_COMMAND_OK'),3000)\"]，network=none，使用稳定 idempotency_key。这个无副作用命令仅验证实际工具过程。完成后简短说明搜索、失败来源与命令真实结果，不创建 DAG、不返工。";
    await click('textarea[data-field="planner.intent"]');
    await send("Input.insertText", { text: evidence.prompt });
    await click('[data-action="orchestrator-send-message"]');
    const sessionId = await wait(() => evaluate("new URL(location.href).searchParams.get('session')"), "tool trace session");
    evidence.session_id = sessionId;
    const captured = new Set();
    const detail = await wait(async () => {
      const running = await evaluate("[...document.querySelectorAll('.conversation-turn-timeline.is-live[open] article.is-running')].map(step=>({title:step.querySelector('header')?.innerText,preview:step.querySelector('.conversation-turn-step-preview')?.innerText}))");
      for (const record of running) {
        const tool = ["web_search", "web_fetch", "workspace_run_command"].find(name => record.title?.includes(name));
        if (tool && !captured.has(tool)) { captured.add(tool); await screenshot(`running-${tool}`); }
      }
      const pendingApproval = await evaluate("!![...document.querySelectorAll('.conversation-turn-step-status')].find(element=>element.innerText==='待批准')");
      if (pendingApproval && !evidence.native_approval_clicked) {
        const desktopPid = Number(process.env.MY_MATE_SMALL_E2E_DESKTOP_PID);
        assert.ok(Number.isSafeInteger(desktopPid) && desktopPid > 0, "Native UI approval must target only the isolated desktop");
        const nativeResult = execFileSync("pwsh.exe", ["-NoProfile", "-Command", `
          $ErrorActionPreference='Stop';
          Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes;
          $condition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty,${desktopPid});
          $windows=[System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children,$condition);
          foreach($window in $windows){
            if($window.Current.Name -ne 'Allow isolated workspace changes'){continue};
            $buttons=$window.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition);
            foreach($button in $buttons){
              if($button.Current.Name -ne 'Allow for this task' -or $button.Current.ControlType -ne [System.Windows.Automation.ControlType]::Button){continue};
              $pattern=$null;
              if($button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)){$pattern.Invoke();Write-Output 'native-button-invoked';break}
            }
          }
        `], { windowsHide: true, encoding: "utf8", timeout: 15_000 });
        evidence.native_approval_clicked = nativeResult.includes("native-button-invoked");
        if (evidence.native_approval_clicked) console.log("Actual isolated native Workspace approval button invoked");
      }
      const snapshot = await workspace(sessionId);
      return ["completed", "resumable", "waiting_human", "failed"].includes(snapshot.task_checkpoint?.status) ? snapshot : null;
    }, "real tool sequence", 240_000);
    await wait(() => evaluate("!document.querySelector('[data-action=\"interrupt-conversation\"]')"), "tool trace terminal UI");
    evidence.live_trace = await evaluate("globalThis.__toolTrace");
    evidence.actions = (detail.conversation_actions || []).map(action => ({ tool: action.tool_name, status: action.status, arguments: action.arguments, error: action.error_code }));
    evidence.checkpoint_status = detail.task_checkpoint?.status;
    await screenshot("completed-tool-trace");
    for (const tool of ["web_search", "web_fetch", "workspace_run_command"]) {
      const records = evidence.live_trace.filter(record => record.title.includes(tool));
      assert.ok(records.some(record => record.running && record.open && record.preview && !record.detail_open), `${tool}: visible arguments before execution ends without disclosure clicks`);
      assert.ok(records.some(record => !record.running && ["已完成", "失败"].includes(record.status)), `${tool}: real terminal tool status visible`);
    }
    assert.ok(evidence.live_trace.some(record => record.error && record.status === "失败"));
    assert.ok(evidence.live_trace.some(record => record.result.includes("TOOL_TRACE_COMMAND_OK")), "Actual command stdout must be visible");
    assert.equal(evidence.checkpoint_status, "completed");
    const historical = await wait(() => evaluate("(() => { const turns=[...document.querySelectorAll('.conversation-turn-timeline:not(.is-live)')]; return turns.length ? turns.map(turn=>({key:turn.dataset.conversationTurnKey,open:turn.open})) : null; })()"), "history takes over live tool receipts");
    assert.ok(historical.length && historical.every(turn => !turn.open), "History stays compact");
    await click('.conversation-turn-timeline:not(.is-live) > summary');
    await evaluate("document.querySelector('.conversation-turn-timeline:not(.is-live)')?.scrollIntoView({block:'start',behavior:'instant'})");
    await screenshot("expanded-history");
    const priorOrigin = await evaluate("performance.timeOrigin");
    await send("Page.reload");
    await wait(() => evaluate(`performance.timeOrigin !== ${priorOrigin} && document.readyState === 'complete' && !!document.querySelector('.conversation-turn-timeline:not(.is-live)')`), "persisted tool history after reload");
    await click('.conversation-turn-timeline:not(.is-live) > summary');
    const historyText = await evaluate("document.querySelector('.conversation-turn-timeline[open]')?.innerText");
    assert.match(historyText, /earendil works pi agent loop/u);
    assert.match(historyText, /TOOL_TRACE_COMMAND_OK/u);
    assert.match(historyText, /my-mate-e2e-outage\.invalid/u);
    await evaluate("document.querySelector('.conversation-turn-timeline:not(.is-live)')?.scrollIntoView({block:'start',behavior:'instant'})");
    await screenshot("reloaded-history");
    evidence.cases.push("Real search, failed source read, and command show live parameters/status/stdout; complete naturally; persisted history survives reload");
    evidence.ok = true;
  } else if (webLookup) {
    const lookupModel = process.env.MY_MATE_WEB_LOOKUP_MODEL || "deepseek-v4-pro";
    await selectModel(lookupModel);
    await evaluate(`(() => {
      window.lookupEvents = [];
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        constructor(...args) { super(...args); this.addEventListener('message', event => {
          try { window.lookupEvents.push({ at: Date.now(), payload: JSON.parse(event.data) }); } catch {}
        }); }
      };
    })()`);
    await click('textarea[data-field="planner.intent"]');
    evidence.prompt = sourceFailure
      ? "真实故障回归：实际调用 web_fetch 一次读取 https://my-mate-e2e-outage.invalid/source（这是故意不存在的公网域名）。不要搜索或调用浏览器，不要重复访问。如果工具失败，用自然中文明确说明没有取得来源、不能给出可验证的数据，不要编造来源内容。然后正常结束，不要求审批、JSON 或返工。"
      : process.env.MY_MATE_WEB_LOOKUP_PROMPT || "广州今天的天气如何？适合做什么";
    await send("Input.insertText", { text: evidence.prompt });
    const startedAt = Date.now();
    evidence.ui_started_at_ms = startedAt;
    await click('[data-action="orchestrator-send-message"]');
    const sessionId = await wait(() => evaluate("new URL(location.href).searchParams.get('session')"), "actual weather task");
    evidence.session_id = sessionId;
    let lookupWaitError;
    const detail = await wait(async () => {
      const snapshot = await workspace(sessionId);
      return ["completed", "resumable", "waiting_human", "failed"].includes(snapshot.task_checkpoint?.status) ? snapshot : null;
    }, "lookup task terminal checkpoint", 300_000).catch(async error => {
      lookupWaitError = error;
      evidence.observation_limit_ms = 300_000;
      return workspace(sessionId);
    });
    evidence.ui_elapsed_ms = Date.now() - startedAt;
    evidence.checkpoint = { status: detail.task_checkpoint.status, next_action: detail.task_checkpoint.next_action };
    evidence.long_task_runtime = detail.task_checkpoint.long_task_runtime;
    evidence.stream_events = await evaluate("window.lookupEvents");
    evidence.provider_messages = detail.messages.filter(message => message.content?.response_source === "provider")
      .map(message => ({ message_id: message.message_id, ...message.content }));
    const reply = [...detail.messages].reverse().find(message => message.content?.response_source === "provider");
    evidence.web_actions = (detail.conversation_actions || []).filter(action => ["web_search", "web_fetch"].includes(action.tool_name))
      .map(action => ({ tool: action.tool_name, status: action.status, arguments: action.arguments,
        title: action.result?.title, action_id: action.action_id, error_code: action.error_code,
        cache_hit: action.result?.cache_hit, original_action_id: action.result?.original_action_id,
        created_at: action.created_at, completed_at: action.completed_at,
        network_timings: action.result?.network_timings, attempts: action.result?.attempts,
        find_match_kind: action.result?.find_match_kind, find: action.result?.find, find_match: action.result?.find_match, find_offset: action.result?.find_offset,
        find_excerpt: action.result?.find_excerpt, find_source_chars: action.result?.find_source_chars,
        find_source_truncated: action.result?.find_source_truncated, find_representation: action.result?.find_representation,
        source_url: action.result?.url, fetched_at: action.result?.fetched_at,
        content_excerpt: typeof action.result?.content === "string" ? action.result.content.slice(0, 3000) : undefined }));
    evidence.native_search_actions = (detail.conversation_actions || []).filter(action => action.result?.native_search === true)
      .map(action => ({ status: action.status, calls: action.result.native_search_call_count, results: action.result.results, completed: action.result.native_search_completed }));
    evidence.tool_result_reads = (detail.conversation_actions || []).filter(action => action.tool_name === "tool_result_read")
      .map(action => ({ action_id: action.action_id, status: action.status, arguments: action.arguments }));
    if (lookupWaitError) { await screenshot("lookup-timeout"); throw lookupWaitError; }
    assert.ok(reply, "Actual Provider reply required");
    evidence.reply = { model: reply.content.model, text: reply.content.text, contract: reply.content.completion_contract,
      first_visible_output_ms: reply.content.first_visible_output_ms, provider_elapsed_ms: reply.content.provider_elapsed_ms,
      context_preparation_ms: reply.content.context_preparation_ms,
      round_timings: reply.content.round_timings, usage: reply.content.usage };
    await wait(() => evaluate("!document.querySelector('[data-action=\"interrupt-conversation\"]')"), "terminal weather UI");
    await screenshot("weather-result");
    assert.equal(reply.content.model, lookupModel);
    assert.equal(detail.task_checkpoint.status, "completed", sourceFailure ? "A terminal source-error explanation must finish the turn" : "The actual sourced weather turn must finish");
    assert.equal(reply.content.completion_contract.status, "satisfied");
    if (sourceFailure) {
      const failures = evidence.web_actions.filter(action => action.tool === "web_fetch" && action.status === "failed");
      assert.equal(failures.length, 1, "A failed source read must not trigger automatic repeats");
      assert.equal(evidence.web_actions.length, 1);
      assert.ok(reply.content.completion_contract.evidence_warnings?.length > 0);
      assert.equal(detail.task_checkpoint.next_action, null);
      assert.match(reply.content.text, /无法|未能|未取得|没有|失败/u);
      const finalText = await evaluate("document.body.innerText");
      assert.match(finalText, /Response complete with source limitations/u);
      assert.doesNotMatch(finalText, /Model response interrupted|Response paused|Action required/u);
      await click('textarea[data-field="planner.intent"]');
      await wait(() => evaluate("document.activeElement?.matches('textarea[data-field=\"planner.intent\"]')"), "follow-up composer focus");
      await send("Input.insertText", { text: "故障已记录。这一轮仅回复 SOURCE_FAILURE_FOLLOWUP_OK，不要调用工具。" });
      await wait(() => evaluate("!document.querySelector('[data-action=\"orchestrator-send-message\"]')?.disabled && document.querySelector('textarea[data-field=\"planner.intent\"]')?.value.includes('SOURCE_FAILURE_FOLLOWUP_OK')"), "follow-up send enabled");
      await click('[data-action="orchestrator-send-message"]');
      const followup = await wait(async () => {
        const current = await workspace(sessionId);
        return current.messages.some(message => message.content?.text === "SOURCE_FAILURE_FOLLOWUP_OK") && current.task_checkpoint?.status === "completed" ? current : null;
      }, "normal follow-up after source failure");
      assert.equal((followup.conversation_actions || []).filter(action => action.tool_name === "web_fetch").length, 1);
      await wait(() => evaluate("!document.querySelector('[data-action=\"interrupt-conversation\"]')"), "source failure follow-up finished");
      await screenshot("source-failure-followup");
      evidence.followup = { status: followup.task_checkpoint.status, repeated_source_reads: 0 };
      evidence.cases.push("A real failed source read ends with audited warnings, no forced resume/approval, and a normal subsequent reply");
    } else if (process.env.MY_MATE_WEB_LOOKUP_VALIDATION === "find") {
      const matches = evidence.web_actions.filter(action => action.tool === "web_fetch" && action.status === "succeeded" &&
        action.find === "requires-python" && action.find_match === true && action.find_excerpt?.includes("requires-python"));
      assert.ok(matches.length > 0, "Find must return actual evidence beyond the preview");
      assert.ok(matches.some(action => action.find_offset >= 1000 && new URL(action.arguments.url).pathname.includes("/v2.14.2/pyproject.toml")), "Read the pinned release, beyond the 1000 character preview");
      assert.match(reply.content.text, /3\.10/u);
      assert.match(reply.content.text, /https?:\/\//u);
      evidence.cases.push("Actual pinned release metadata found beyond the preview and cited in the reply");
    } else if (process.env.MY_MATE_WEB_LOOKUP_VALIDATION === "harnesses") {
      const repositories = ["openai/codex", "earendil-works/pi", "anomalyco/opencode", "NousResearch/hermes-agent", "openai/openai-agents-python", "anthropics/claude-agent-sdk-python"];
      evidence.harness_checks = repositories.map(repository => ({ repository,
        source_read: evidence.web_actions.some(action => action.tool === "web_fetch" && action.status === "succeeded" &&
          ["github.com", "raw.githubusercontent.com"].includes(new URL(action.arguments.url).hostname) &&
          (new URL(action.arguments.url).pathname.toLowerCase().replace(/\/$/u, "") === `/${repository.toLowerCase()}` ||
            new URL(action.arguments.url).pathname.toLowerCase().startsWith(`/${repository.toLowerCase()}/`)) &&
          action.content_excerpt?.length > 200),
      }));
      assert.ok(evidence.harness_checks.every(check => check.source_read), "All six harnesses require actual official README receipts");
      evidence.cases.push("Six harness source reads continue past the former short-question budget");
    } else if (process.env.MY_MATE_WEB_LOOKUP_VALIDATION === "packages") {
      const packages = ["requests", "httpx", "aiohttp", "urllib3", "tenacity", "pydantic"];
      evidence.package_checks = packages.map(name => ({ name,
        source_read: evidence.web_actions.some(action => action.tool === "web_fetch" && action.status === "succeeded" && action.title !== "Client Challenge" &&
          new URL(action.arguments.url).hostname === "pypi.org" && new URL(action.arguments.url).pathname.replace(/\/$/u, "") === `/project/${name}`),
        mentioned: reply.content.text.toLowerCase().includes(name),
      }));
      assert.ok(evidence.package_checks.every(check => check.source_read && check.mentioned), "All six packages require actual source receipts and a result entry");
      evidence.cases.push("Six package requirements read through real tools with a natural terminal reply");
    } else {
    assert.ok(evidence.web_actions.some(action => action.tool === "web_fetch" && action.status === "succeeded" && action.content_excerpt) ||
      evidence.native_search_actions.some(action => action.status === "succeeded" && action.completed && action.results?.length),
      "Weather lookup must read a source page rather than returning search links alone");
    if (process.env.MY_MATE_TEST_NATIVE_WEB_SEARCH === "1") assert.ok(evidence.native_search_actions.some(action => action.status === "succeeded" && action.completed && action.results?.length), "Provider must actually execute native search with cited sources");
    assert.match(reply.content.text, /\d+(?:\.\d+)?\s*(?:℃|°\s*C|摄氏度)/u, "Actual reply must contain sourced weather values");
    assert.doesNotMatch(reply.content.text, /无法(?:从[^。\n]{0,60})?(?:确认|提供)|没能取到|没有包含实时/u,
      "A weather evidence-gap reply is not a successful weather lookup");
    assert.match(reply.content.text, /https?:\/\//u, "Actual reply must cite its source");
    evidence.weather_answer_requires_manual_verification = true;
    evidence.cases.push("Original prompt completed through physical UI input with a source-page read, weather values and source citation; forecast-date accuracy requires manual verification");
    }
    evidence.ok = true;
  } else {
  await selectModel("deepseek-flash");
  await click('textarea[data-field="planner.intent"]');
  await send("Input.insertText", { text: "这是模型选择器回归测试。仅逐行打印从1到300，每行格式为 MODEL_PICKER_BACKGROUND_编号。不要调用工具，不要创建文件，不要解释，直接回复这300行。" });
  await click('[data-action="orchestrator-send-message"]');
  const backgroundSession = await wait(() => evaluate("new URL(location.href).searchParams.get('session') && document.querySelector('[data-action=\"interrupt-conversation\"]') ? new URL(location.href).searchParams.get('session') : null"), "active real Flash task");
  evidence.background_session_id = backgroundSession;
  assert.ok((await pickerOptions()).every(item => item.disabled), "In-flight model route must be locked");
  await click('[data-action="new-task"]');
  await wait(() => evaluate("!new URL(location.href).searchParams.get('session') && !!document.querySelector('.task-start-button')"), "new draft while another task runs");
  await click(".task-chat-model-picker > summary");
  evidence.background_picker = await pickerOptions();
  await screenshot("new-task-with-background-turn");
  if (expectRegression) {
    assert.ok(evidence.background_picker.every(item => item.disabled), "Expected pre-fix model picker regression was not reproduced");
    evidence.regression_reproduced = true;
    evidence.cases.push("Pre-fix new task model picker locked by background turn");
    await completed(backgroundSession);
  } else {
    assert.ok(evidence.background_picker.every(item => !item.disabled), "Background task must not lock the new task model picker");
    await click(`[data-action="select-session"][data-session-id="${backgroundSession}"]`);
    await wait(() => evaluate(`new URL(location.href).searchParams.get('session') === '${backgroundSession}' && !!document.querySelector('[data-action="interrupt-conversation"]')`), "return to running Flash task", 20_000);
    await click(".task-chat-model-picker > summary");
    assert.ok((await pickerOptions()).every(item => item.disabled), "Rehydrated running task must still lock its own model route");
    evidence.cases.push("Returning to an active task preserves its route lock");
    await screenshot("active-task-route-frozen");
    await click('[data-action="new-task"]');
    await wait(() => evaluate("!!document.querySelector('.task-start-button')"), "new task again");
    await selectModel("deepseek-v4-pro");
    await selectModel("deepseek-flash");
    await selectModel("deepseek-v4-pro");
    evidence.cases.push("Flash → Pro → Flash → Pro while background task continues");
    await screenshot("selected-pro");
    await click('textarea[data-field="planner.intent"]');
    await send("Input.insertText", { text: "仅回复 MODEL_PICKER_PRO_OK，不调用工具，不创建文件。" });
    await click('[data-action="orchestrator-send-message"]');
    const proSession = await wait(() => evaluate(`new URL(location.href).searchParams.get('session') && new URL(location.href).searchParams.get('session') !== '${backgroundSession}' ? new URL(location.href).searchParams.get('session') : null`), "real Pro session created from selection");
    evidence.pro_session_id = proSession;
    const proDetail = await completed(proSession);
    const replies = proDetail.messages.filter(item => item.role === "orchestrator" && item.content?.model);
    assert.ok(replies.some(item => item.content.model === "deepseek-v4-pro"), "Actual Provider reply must use the selected Pro model");
    assert.equal(proDetail.session.metadata.conversation_model, "deepseek-v4-pro");
    evidence.actual_reply_models = replies.map(item => item.content.model);
    evidence.cases.push("Selected Pro is used by the actual provider task");
    const flashDetail = await completed(backgroundSession);
    assert.equal(flashDetail.session.metadata.conversation_model, "deepseek-flash");
    evidence.cases.push("Background Flash task finishes without being cancelled or changing route");
    await wait(() => evaluate("!document.querySelector('[data-action=\"interrupt-conversation\"]')"), "terminal UI");
    await selectModel("deepseek-flash");
    evidence.cases.push("Completed task model picker unlocks");
    await screenshot("completed-picker-unlocked");
    evidence.ok = true;
  }
  }
} catch (error) {
  evidence.error = error.stack || String(error);
  await screenshot("failed").catch(() => {});
  process.exitCode = 1;
} finally {
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ output, ...evidence }, null, 2));
  socket.close();
}
