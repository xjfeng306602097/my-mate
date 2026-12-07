import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { getHarnessCapabilities } from "/app/services/runtime-worker/dist/src/harness/factory.js";
import { runRuntimeWorkerJob } from "/app/services/runtime-worker/dist/src/worker-runtime.js";

const job = JSON.parse(readFileSync(0, "utf8"));
const text = "The verified synthetic result is 42.";
let calls = 0;
const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (request.method !== "POST" || request.url !== "/v1/chat/completions" ||
      request.headers.authorization !== "Bearer mixed-dag-fixture-key" ||
      input.model !== "fixture-model" || input.stream !== true || input.tools?.length) {
    response.writeHead(400).end("Unexpected model request.");
    return;
  }
  calls++;
  const base = { id: "chatcmpl-mixed", object: "chat.completion.chunk", created: 1700000000, model: input.model };
  const choice = (delta, finish_reason = null) => ({ ...base, choices: [{ index: 0, delta, finish_reason }] });
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const event of [
    choice({ role: "assistant", content: "" }),
    choice({ content: text }),
    choice({}, "stop"),
    { ...base, choices: [], usage: { prompt_tokens: 23, completion_tokens: 9, total_tokens: 32 } },
  ]) response.write(`data: ${JSON.stringify(event)}\n\n`);
  response.end("data: [DONE]\n\n");
});

try {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(48441, "127.0.0.1", resolve);
  });
  const result = await runRuntimeWorkerJob(job, { workerId: "mixed-dag-dsh" });
  process.stdout.write(JSON.stringify({ ...result, calls, capabilities: getHarnessCapabilities()["deepseek-harness"] }));
} finally {
  server.closeAllConnections();
  server.close();
}
