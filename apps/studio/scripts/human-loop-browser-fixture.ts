import http from "node:http";
import path from "node:path";
import fs from "node:fs";
const dataDir = process.env.MY_MATE_HUMAN_LOOP_DATA_DIR;
if (!dataDir) throw new Error("An isolated Human Loop data directory is required.");
process.env.MY_MATE_DATA_DIR = path.resolve(dataDir);
process.env.MY_MATE_ALLOW_DEV_IDENTITY = "1";
process.env.MY_MATE_STORAGE_BACKEND = "file-json";
process.env.MY_MATE_PROVIDER_SECRET_KEY = "human-loop-fixture-secret-key-32";
const { seedHumanLoopFixture, humanLoopFixtureProvider } = await import("../../../services/control-plane/test/human-loop-fixture.js");
const { streamingProviderFetch } = await import("../../../services/control-plane/test/helpers.js");
const { createApp } = await import("../../../services/control-plane/src/app.js");
const { listAgentDagGates, getAgentDag, listAgentResults } = await import("../../../services/control-plane/src/agent-orchestration-store.js");
const { listConversationActions } = await import("../../../services/control-plane/src/conversation-action-store.js");
const { ConversationWebSocketHub } = await import("../../../services/control-plane/src/conversation-websocket.js");
const { acquireConversationTurnLease } = await import("../../../services/control-plane/src/conversation-turn-lease-store.js");
const manifestPath = path.join(dataDir, "browser-fixture.json");
const saved = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : null;
const fixture = saved ? { ...saved, ...humanLoopFixtureProvider(saved.frontend.node.node_id) } : seedHumanLoopFixture({ autoResume: process.env.MY_MATE_HUMAN_LOOP_AUTO_RESUME !== "0" });
if (!saved) fs.writeFileSync(manifestPath, JSON.stringify({ session: fixture.session, dag: fixture.dag, frontend: fixture.frontend, backend: fixture.backend, review: fixture.review }));
const app = createApp({ conversation: { fetchImpl: streamingProviderFetch(fixture.fetchImpl) } });
if (!saved) await app.locals.runAgentDag("default", fixture.dag.dag_id);
app.get("/api/__e2e/human-state", (_req, res) => {
  const dag = getAgentDag("default", fixture.dag.dag_id)!;
  res.json({ session_id: fixture.session.session_id, dag_id: dag.dag_id, status: dag.status,
    counts: { frontend: listAgentResults(fixture.frontend.task.task_id).length, backend: listAgentResults(fixture.backend.task.task_id).length,
      review: listAgentResults(fixture.review.task.task_id).length },
    gates: listAgentDagGates("default", fixture.dag.dag_id).map(gate => ({ id: gate.gate_id, status: gate.status })),
    jobs: listConversationActions(fixture.session.session_id).filter(action => action.human_review_job).map(action => ({ state: action.human_review_job!.state, intent: action.human_review_job!.intent, error: action.human_review_job!.error })),
    calls: fixture.requests.map(item => item.mode),
  });
});
const server = http.createServer(app);
if (process.env.MY_MATE_HUMAN_LOOP_FAULT === "after-reply") server.prependListener("request", (req, res) => {
  if (req.method !== "POST" || !req.url?.endsWith("/respond")) return;
  res.once("finish", () => acquireConversationTurnLease({ workspaceId: "default", sessionId: fixture.session.session_id,
    requestId: "fault-injection-crash-before-consume", ttlMs: 1000 }));
});
setInterval(() => { void app.locals.recoverHumanLoop().catch(error => console.error(error)); }, 500).unref();
const hub = new ConversationWebSocketHub({ security: app.locals.conversationSecurity, turnHandler: app.locals.streamConversationTurn });
hub.attach(server);
server.listen(Number(process.env.MY_MATE_HUMAN_LOOP_PORT), "127.0.0.1", () => console.log("Human Loop fixture ready"));
