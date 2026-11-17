import http from "node:http";
import path from "node:path";

const dataDir = process.env.MY_MATE_STREAM_E2E_DATA_DIR;
if (!dataDir) throw new Error("An isolated MY_MATE_STREAM_E2E_DATA_DIR is required.");
process.env.MY_MATE_DATA_DIR = path.resolve(dataDir);
process.env.MY_MATE_ALLOW_DEV_IDENTITY = "1";
process.env.MY_MATE_STORAGE_BACKEND = "file-json";
process.env.MY_MATE_PROVIDER_SECRET_KEY = "stream-continuity-fixture-secret-key-32";
const { overrideDataDir } = await import("../../../services/control-plane/src/config.js");
const { createJsonStorageBackend, setJsonStorageBackend } = await import("../../../services/control-plane/src/storage-backend.js");
const { createApp } = await import("../../../services/control-plane/src/app.js");
const { ConversationWebSocketHub } = await import("../../../services/control-plane/src/conversation-websocket.js");
const { upsertProviderConnection, recordProviderConnectionVerification } = await import("../../../services/control-plane/src/provider-connection-store.js");
overrideDataDir(path.resolve(dataDir));
setJsonStorageBackend(createJsonStorageBackend("file-json"), "legacy_file_json");
let text = "";
let calls = 0;
const replaySession = process.env.MY_MATE_STREAM_E2E_REPLAY_SESSION;
const replayRequest = process.env.MY_MATE_STREAM_E2E_REPLAY_REQUEST;
let replayFrames: Array<{ delay: number; delta: { content?: string; reasoning_content?: string } }> | null = null;
if (replaySession && replayRequest) {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(path.resolve(import.meta.dirname, "../../../services/control-plane/data/_storage/control-plane.sqlite3"), { readOnly: true });
  try {
    const events = database.prepare("select json_text from json_records where parent_path=?").all(`conversation-events/${replaySession}`)
      .map(row => JSON.parse(String(row.json_text)))
      .filter(event => event.payload?.request_id === replayRequest && ["conversation.delta", "conversation.reasoning"].includes(event.payload?.type))
      .sort((left, right) => left.sequence - right.sequence);
    if (!events.some(event => event.payload.type === "conversation.delta")) throw new Error("Replay request has no persisted deltas.");
    const startedAt = Date.parse(events[0].created_at);
    replayFrames = events.map(event => ({ delay: Date.parse(event.created_at) - startedAt,
      delta: event.payload.type === "conversation.delta" ? { content: event.payload.delta } : { reasoning_content: event.payload.progress },
    }));
  } finally { database.close(); }
}
const fetchImpl: typeof fetch = async (_url, init) => {
  calls += 1;
  const body = JSON.parse(String(init?.body || "{}"));
  if (!body.stream) return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }));
  const responseText = replayFrames ? replayFrames.map(frame => frame.delta.content || "").join("")
    : `STREAM_TURN_${calls} ` + "Streaming response stays visible. ".repeat(32) + "STREAM_COMPLETE";
  text = responseText;
  let offset = 0;
  let timer: ReturnType<typeof setInterval>;
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      if (replayFrames) {
        let index = 0;
        const emit = () => {
          const frame = replayFrames?.[index];
          if (!frame) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model: "stream-model", choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 64, completion_tokens: 128 } })}\n\ndata: [DONE]\n\n`));
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model: "stream-model", choices: [{ delta: frame.delta, finish_reason: null }] })}\n\n`));
          index += 1;
          timer = setTimeout(emit, Math.max(0, (replayFrames?.[index]?.delay ?? frame.delay) - frame.delay));
        };
        timer = setTimeout(emit, 150);
        return;
      }
      timer = setInterval(() => {
        if (offset < responseText.length) {
          const content = responseText.slice(offset, offset + 32);
          offset += content.length;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model: "stream-model", choices: [{ delta: { content }, finish_reason: null }] })}\n\n`));
        } else {
          clearInterval(timer);
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ model: "stream-model", choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 64, completion_tokens: 128 } })}\n\ndata: [DONE]\n\n`));
          controller.close();
        }
      }, 150);
    },
    cancel() { clearTimeout(timer); clearInterval(timer); },
  }), { headers: { "content-type": "text/event-stream" } });
};
const connection = upsertProviderConnection({
  connection_id: "stream-provider", name: "Stream continuity fixture", agent_runtime: "codex", provider: "fixture",
  protocol: "openai-compatible", base_url: "http://127.0.0.1:1/v1", models: ["stream-model"], default_model: "stream-model",
  api_key: "fixture-key", credential_source: "managed", credential_env: "OPENAI_API_KEY", status: "active", metadata: {},
});
recordProviderConnectionVerification(connection.connection_id, {
  status: "verified", tested_at: new Date().toISOString(), detail: "Isolated local streaming fixture", duration_ms: 1, model: "stream-model",
});
const app = createApp({ conversation: { fetchImpl } });
app.get("/__e2e/state", (_req, res) => res.json({ text, calls, pid: process.pid, data_dir: path.resolve(dataDir) }));
const server = http.createServer(app);
const hub = new ConversationWebSocketHub({ security: app.locals.conversationSecurity, turnHandler: app.locals.streamConversationTurn });
hub.attach(server);
server.listen(Number(process.env.MY_MATE_STREAM_E2E_PORT), "127.0.0.1", () => console.log("stream fixture ready"));
