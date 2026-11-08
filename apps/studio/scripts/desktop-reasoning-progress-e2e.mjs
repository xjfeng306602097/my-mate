import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const port = Number(process.env.MY_MATE_DESKTOP_CDP_PORT || 9223);
const studioUrl = process.env.MY_MATE_DESKTOP_STUDIO_URL || "http://127.0.0.1:6374/";
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const target = targets.find(item => item.type === "page" && item.url.startsWith(new URL(studioUrl).origin));
assert.ok(target, "An already-running Desktop Studio window is required");
const socket = new WebSocket(target.webSocketDebuggerUrl);
const pending = new Map();
let nextId = 0;
socket.addEventListener("message", event => {
  const response = JSON.parse(event.data);
  const entry = pending.get(response.id);
  if (!entry) return;
  pending.delete(response.id);
  clearTimeout(entry.timer);
  response.error ? entry.reject(new Error(response.error.message)) : entry.resolve(response.result);
});
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 15_000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const response = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
  return response.result?.value;
}
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function waitFor(expression, label) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
async function click(selector) {
  await waitFor(`(() => {
    return [...document.querySelectorAll(${JSON.stringify(selector)})].some(item => {
      const bounds = item.getBoundingClientRect(), style = getComputedStyle(item);
      return bounds.width && bounds.height && style.display !== 'none' && style.visibility !== 'hidden' && !item.disabled;
    });
  })()`, `clickable ${selector}`);
  const point = await evaluate(`(() => {
    const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find(item => {
      const bounds = item.getBoundingClientRect(), style = getComputedStyle(item);
      return bounds.width && bounds.height && style.display !== 'none' && style.visibility !== 'hidden' && !item.disabled;
    });
    if (!element) return null;
    element.scrollIntoView({block:'center'});
    const bounds = element.getBoundingClientRect();
    return {x:bounds.left+bounds.width/2,y:bounds.top+bounds.height/2};
  })()`);
  assert.ok(point, `Missing clickable ${selector}`);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  }
}
const output = path.resolve(import.meta.dirname, "../../../output/desktop-reasoning-progress", new Date().toISOString().replace(/[:.]/g, "-"));
const evidence = { scope: "Existing Electron desktop, real selected provider, CDP mouse and keyboard actions", samples: [] };
try {
  const observeOnly = process.argv.includes("--observe");
  const submitDraft = process.argv.includes("--submit-draft");
  if (!observeOnly) {
    assert.equal(await evaluate("!!document.querySelector('[data-conversation-stream-id]')"), false, "Do not interrupt a running desktop task");
    const draft = await evaluate("document.querySelector('textarea[data-field=\"planner.intent\"]')?.value || ''");
    if (submitDraft) {
      assert.ok(draft.startsWith("桌面思考进度验收："), "Only submit this driver's own pending test draft");
    } else {
      assert.equal(draft, "", "Do not discard a user draft");
      const previousTimeOrigin = await evaluate("performance.timeOrigin");
      await send("Page.navigate", { url: `${studioUrl}?nav=orchestrator` });
      await waitFor(`performance.timeOrigin !== ${previousTimeOrigin} && document.readyState === 'complete' && !!document.querySelector('.task-start-button')`, "fresh desktop composer");
      await delay(1000);
      await click('textarea[data-field="planner.intent"]');
      await send("Input.insertText", { text: "桌面思考进度验收：六个人 A、B、C、D、E、F 排成一行，A 不能站两端，B 必须在 C 左侧，D 和 E 不相邻。请独立核算满足条件的排列数，简短说明计数方法，不联网、不调用工具、不创建文件。" });
      await delay(500);
    }
    await mkdir(output, { recursive: true });
    await click(".task-start-button");
    await waitFor("!!document.querySelector('[data-conversation-stream-id]')", "submitted desktop turn");
  }
  await mkdir(output, { recursive: true });
  let sawLive = false;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const sample = await evaluate(`(() => {
      const reasoning = document.querySelector('[data-conversation-reasoning]');
      const progress = reasoning?.querySelector('p');
      const bounds = progress?.getBoundingClientRect();
      const scroller = document.querySelector('.task-conversation-scroll')?.getBoundingClientRect();
      return {at:Date.now(),live:!!document.querySelector('[data-conversation-stream-id]'),
        reasoning:progress?.innerText || '',open:reasoning?.querySelector('details')?.open ?? null,
        visible:!!bounds && !!scroller && bounds.height>0 && bounds.bottom>Math.max(0,scroller.top) && bounds.top<Math.min(innerHeight,scroller.bottom),
        text:document.querySelector('[data-conversation-stream-text]')?.innerText || '',
        final:[...document.querySelectorAll('.orchestrator-message.orchestrator .conversation-markdown')].at(-1)?.innerText || ''};
    })()`);
    evidence.samples.push(sample);
    sawLive ||= sample.live;
    if (sample.reasoning && !evidence.reasoning_screenshot) {
      const screenshot = await send("Page.captureScreenshot", { format: "png" });
      await writeFile(path.join(output, "thinking.png"), Buffer.from(screenshot.data, "base64"));
      evidence.reasoning_screenshot = "thinking.png";
    }
    if (sawLive && !sample.live && sample.final) break;
    await delay(100);
  }
  evidence.session_url = await evaluate("location.href");
  const progressSamples = evidence.samples.filter(sample => sample.reasoning);
  evidence.first_reasoning_at = progressSamples[0]?.at;
  evidence.first_text_at = evidence.samples.find(sample => sample.text)?.at;
  assert.ok(progressSamples.length, "No reasoning progress was rendered");
  assert.ok(progressSamples.every(sample => sample.open && sample.visible), "Thinking progress was collapsed or outside the viewport");
  assert.ok(progressSamples.some(sample => !sample.text), "Thinking progress did not appear before answer text");
  assert.ok(!evidence.samples.at(-1).live && evidence.samples.at(-1).final, "Desktop task did not complete");
  const screenshot = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(path.join(output, "completed.png"), Buffer.from(screenshot.data, "base64"));
  evidence.ok = true;
} catch (error) {
  evidence.ok = false;
  evidence.error = error.stack || String(error);
  process.exitCode = 1;
} finally {
  socket.close();
  await mkdir(output, { recursive: true });
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ output, ...evidence, samples: evidence.samples.length }, null, 2));
}
