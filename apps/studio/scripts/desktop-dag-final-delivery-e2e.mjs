import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const sessionId = process.argv.find(value => value.startsWith("--session="))?.slice(10);
assert.ok(sessionId, "An existing completed report Session is required (--session=...)");
const origin = process.env.MY_MATE_DESKTOP_STUDIO_URL || "http://127.0.0.1:6374/";
const port = Number(process.env.MY_MATE_DESKTOP_CDP_PORT || 9223);
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const target = targets.find(item => item.type === "page" && item.url.startsWith(new URL(origin).origin));
assert.ok(target, "The already-running Electron Studio window is required");
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});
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
async function waitFor(expression, description) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return;
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${description}`);
}
const output = path.resolve(import.meta.dirname, "../../../output/desktop-dag-final-delivery", new Date().toISOString().replace(/[:.]/g, "-"));
const evidence = { session_id: sessionId, scope: "Existing Electron window, persisted real DAG report; no new Provider or DAG execution" };
await mkdir(output, { recursive: true });
try {
  assert.equal(await evaluate("!!document.querySelector('[data-conversation-stream-id]')"), false, "Do not interrupt an active turn");
  assert.equal(await evaluate("[...document.querySelectorAll('textarea')].some(item => item.value.trim())"), false, "Do not discard a user draft");
  const messages = await evaluate(`fetch('/api/sessions/${sessionId}/messages?limit=500').then(response => response.json())`);
  const final = messages.items.filter(item => item.content?.orchestration_summary === true && item.content?.aggregation_mode === "final_result").at(-1);
  assert.ok(final, "The report must already be delivered");
  evidence.message_id = final.message_id;
  evidence.raw_report = JSON.parse(final.content.text);
  const comparison = evidence.raw_report.comparison;
  assert.ok(comparison?.comparison_table?.length, "This driver verifies a comparison contract");
  const previousTimeOrigin = await evaluate("performance.timeOrigin");
  await send("Page.navigate", { url: `${origin}?nav=orchestrator&session=${sessionId}` });
  await waitFor(`performance.timeOrigin !== ${previousTimeOrigin} && document.readyState === 'complete' && !!document.querySelector('[data-orchestration-summary] table')`, "reloaded report table");
  const summarySelector = `[data-orchestration-summary][data-agent-dag-id="${final.content.agent_dag_id}"]`;
  evidence.presentation = await evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(summarySelector)});
    return {summary_count:document.querySelectorAll(${JSON.stringify(summarySelector)}).length,
      text:element.innerText, rows:[...element.querySelectorAll('tbody tr')].map(row => [...row.cells].map(cell => cell.innerText)),
      headers:[...element.querySelectorAll('thead th')].map(cell => cell.innerText), live:!!document.querySelector('[data-conversation-stream-id]')};
  })()`);
  assert.equal(evidence.presentation.summary_count, 1);
  assert.equal(evidence.presentation.live, false);
  assert.equal(evidence.presentation.rows.length, comparison.comparison_table.length);
  for (const row of comparison.comparison_table) {
    for (const cell of Object.values(row)) assert.ok(evidence.presentation.text.includes(String(cell)), `Lost report cell: ${cell}`);
  }
  for (const text of [...comparison.conclusions, ...comparison.data_caveats, comparison.evidence_labeling]) {
    assert.ok(evidence.presentation.text.includes(text), `Lost conclusion or caveat: ${text}`);
  }
  assert.ok(!evidence.presentation.text.includes('"comparison_table"'), "Raw JSON leaked into the final report");
  const toggle = await evaluate(`(() => {
    const button = document.querySelector('[data-action="toggle-task-progress-float"][aria-expanded="true"]');
    if (!button) return null;
    const bounds = button.getBoundingClientRect();
    return {x:bounds.left+bounds.width/2,y:bounds.top+bounds.height/2};
  })()`);
  if (toggle) {
    for (const type of ["mousePressed", "mouseReleased"]) {
      await send("Input.dispatchMouseEvent", { type, ...toggle, button: "left", clickCount: 1 });
    }
  }
  for (const [name, selector] of [["comparison", "thead"], ["conclusions", "dl.nested > div:nth-child(2)"], ["caveats", "dl.nested > div:nth-child(3)"]]) {
    await evaluate(`document.querySelector(${JSON.stringify(summarySelector)})?.querySelector(${JSON.stringify(selector)})?.scrollIntoView({block:'center'})`);
    await delay(300);
    const screenshot = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(path.join(output, `${name}.png`), Buffer.from(screenshot.data, "base64"));
  }
  const after = await evaluate(`fetch('/api/sessions/${sessionId}/messages?limit=500').then(response => response.json())`);
  assert.equal(after.items.filter(item => item.content?.orchestration_summary === true).length,
    messages.items.filter(item => item.content?.orchestration_summary === true).length);
  assert.equal(after.items.find(item => item.message_id === final.message_id)?.content.text, final.content.text);
  await evaluate(`document.querySelector(${JSON.stringify(summarySelector)})?.querySelector('thead')?.scrollIntoView({block:'center'})`);
  evidence.ok = true;
} catch (error) {
  evidence.ok = false;
  evidence.error = error.stack || String(error);
  process.exitCode = 1;
} finally {
  socket.close();
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ output, ok: evidence.ok, error: evidence.error, session_id: sessionId, message_id: evidence.message_id,
    rows: evidence.presentation?.rows.length, columns: evidence.presentation?.headers.length }, null, 2));
}
