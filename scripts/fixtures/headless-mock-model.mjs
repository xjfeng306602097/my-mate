import http from "node:http";

// Scripted OpenAI-compatible chat-completions server for scripts/headless-smoke.mjs.
// Round 1 (no tool results yet) -> tool calls; round 2 -> final text. Records every request body.

export const PATCH_TEXT = [
  "*** Begin Patch",
  "*** Update File: src/greeting.txt",
  "@@",
  "-hello world",
  "+hello patched world",
  "*** End Patch",
].join("\n");

export const FINAL_TEXT = "SMOKE_DONE: searched, globbed, patched src/greeting.txt and read it back.";

export function scriptedToolCalls() {
  const call = (name, args) => ({ id: `call_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } });
  return [
    call("workspace_search", { pattern: "hel+o[ ]+wor.d", output_mode: "content" }),
    call("workspace_glob", { pattern: "**/*.txt" }),
    call("workspace_apply_patch", { idempotency_key: "headless-smoke-patch", patch: PATCH_TEXT }),
    call("workspace_read_text", { path: "src/greeting.txt" }),
  ];
}

export function chooseReply(payload) {
  const offered = (payload.tools || []).map((t) => t.function?.name);
  const hasResults = (payload.messages || []).some((m) => m.role === "tool");
  if (offered.includes("my_mate_connection_probe")) {
    return { phase: "probe", reply: hasResults ? { content: "Probe OK." } : { tool_calls: [{ id: "probe", type: "function", function: { name: "my_mate_connection_probe", arguments: "{}" } }] } };
  }
  if (!hasResults) return { phase: "tools", reply: { tool_calls: scriptedToolCalls() } };
  return { phase: "final", reply: { content: FINAL_TEXT } };
}

export async function startMockModel() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let payload = {};
      try { payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { /* keep empty */ }
      if (req.method === "GET") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "smoke-model", object: "model" }] })); return; }
      const { phase, reply } = chooseReply(payload);
      requests.push({ phase, url: req.url, body: payload });
      // Failure-path drill: HEADLESS_SMOKE_MOCK_FAIL=1 makes every non-probe call return HTTP 500.
      if (process.env.HEADLESS_SMOKE_MOCK_FAIL === "1" && phase !== "probe") { res.writeHead(500, { "content-type": "application/json" }).end('{"error":{"message":"scripted failure"}}'); return; }
      const finish = reply.tool_calls ? "tool_calls" : "stop";
      const usage = { prompt_tokens: 100, completion_tokens: 20 };
      const model = payload.model || "mock";
      if (payload.stream) {
        const delta = reply.tool_calls ? { tool_calls: reply.tool_calls.map((t, index) => ({ index, ...t })) } : reply;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ model, choices: [{ delta, finish_reason: null }] })}\n\n`);
        res.end(`data: ${JSON.stringify({ model, choices: [{ delta: {}, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`);
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ model, choices: [{ message: { role: "assistant", ...reply }, finish_reason: finish }], usage }));
      }
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return { port: server.address().port, requests, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}
