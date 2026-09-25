import assert from "node:assert/strict";
import { completeConversationAction, createConversationAction } from "../../src/conversation-action-store.js";
import { readConversationToolResultPage } from "../../src/conversation-tool-result-reader.js";
import { dependencyResultFieldDigest } from "../../src/dependency-result-content.js";
import { createSession, getSession } from "../../src/session-store.js";

const [mode, payload] = process.argv.slice(2);
if (mode === "write") {
  const session = createSession({ title: "cross-process result reader" });
  const result = { ok: true, results: Array.from({ length: 300 }, (_, id) => ({ id, fact: id === 150 ? "CRITICAL_PROCESS_RESTART_FACT" : "normal" })) };
  const action = completeConversationAction({
    action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "restart-large-result", toolName: "workspace_search", arguments: { query: "fact" }, riskLevel: "T0" }),
    result,
  });
  process.stdout.write(JSON.stringify({ session_id: session.session_id, action_id: action.action_id, digest: dependencyResultFieldDigest(result) }));
} else if (mode === "read") {
  const locator = JSON.parse(payload || "{}") as { session_id: string; action_id: string; digest: string };
  const session = getSession(locator.session_id);
  assert.ok(session, "Persisted Session is unavailable after restart.");
  let content = "";
  for (let page = 1; page <= 20; page += 1) {
    const result = readConversationToolResultPage({ session, actionId: locator.action_id, digest: locator.digest, page, pageBytes: 2048 });
    content += String(result.content || "");
    if (content.includes("CRITICAL_PROCESS_RESTART_FACT")) break;
  }
  const other = createSession({ title: "cross-session reader denial" });
  let denied = false;
  try { readConversationToolResultPage({ session: other, actionId: locator.action_id, digest: locator.digest, page: 1 }); }
  catch (error) { denied = (error as { code?: string }).code === "tool_result_not_authorized"; }
  process.stdout.write(JSON.stringify({ recovered: content.includes("CRITICAL_PROCESS_RESTART_FACT"), cross_session_denied: denied }));
} else throw new Error("mode must be write or read");
