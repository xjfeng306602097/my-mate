import http from "node:http";
import { createApp } from "../../src/app.js";
import { ConversationWebSocketHub } from "../../src/conversation-websocket.js";
import { createSessionMessage } from "../../src/session-message-store.js";
import { getSession } from "../../src/session-store.js";

const sessionId = process.argv[2];
if (!sessionId) throw new Error("Usage: conversation-websocket-process.ts <session-id>");
const app = createApp();
const server = http.createServer(app);
const hub = new ConversationWebSocketHub({
  security: app.locals.conversationSecurity,
  turnHandler: async (input) => {
    const response = await fetch(process.env.MY_MATE_RECEIPT_PROBE_URL!);
    if (!response.ok) throw new Error(`Probe failed: ${response.status}`);
    const session = getSession(input.sessionId);
    if (!session) throw new Error("Missing session");
    const userMessage = createSessionMessage({ session_id: input.sessionId, role: "user", kind: "text", content: { text: input.content || "" } });
    await input.onStarted?.({ userMessage, providerConnectionId: "loopback", model: "loopback", checkpointId: "process-checkpoint" });
    const assistantMessage = createSessionMessage({ session_id: input.sessionId, role: "orchestrator", kind: "text", content: { text: "loopback complete" } });
    return { session, assistantMessage };
  },
});
hub.attach(server);
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No address");
  process.stdout.write(`${JSON.stringify({ port: address.port })}\n`);
});
const close = () => { hub.close(); server.close(() => process.exit(0)); };
process.on("SIGTERM", close);
process.on("SIGINT", close);
