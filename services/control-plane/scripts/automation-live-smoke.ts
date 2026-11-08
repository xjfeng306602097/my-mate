import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { postJson, resetTestRoot, startTestServer } from "../test/helpers.js";
import { expandMcpConnectorPreset } from "../src/mcp-connector-presets.js";
import { upsertMcpServer } from "../src/mcp-server-store.js";
import { getMcpHost } from "../src/mcp-host.js";
import { createSession } from "../src/session-store.js";
import { listSessionAttachments } from "../src/session-attachment-store.js";
import { executeConversationTool, getConversationToolDefinitions, type ConversationDesktopCapabilityRequest } from "../src/conversation-tools.js";
import { getSession } from "../src/session-store.js";

resetTestRoot();
const host = getMcpHost();
const evidence: Record<string, unknown> = { started_at: new Date().toISOString(), paid_model_calls: 0, production_session_modified: false, approval_mode: "isolated_test_attestation_not_native_human_approval" };
const output = path.resolve(process.env.MY_MATE_AUTOMATION_EVIDENCE_DIR || "../../output/automation-foundation-20261020");
fs.mkdirSync(output, { recursive: true });
const server = http.createServer((_request, response) => {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.end(fs.readFileSync("test/fixtures/automation-preview.html"));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const desktopBridgeToken = `isolated-automation-${Date.now()}`;
const controlPlane = await startTestServer({ desktopBridgeToken });
try {
  const first = createSession({ initial_message: "Browser live smoke A", created_by: "automation-smoke" });
  const second = createSession({ initial_message: "Browser live smoke B", created_by: "automation-smoke" });
  upsertMcpServer("default", { ...expandMcpConnectorPreset("playwright"), enabled: true });
  const startup = performance.now();
  let ready = await host.connect("playwright", "default");
  const startupTimes = [Math.round(performance.now() - startup)];
  for (let trial = 1; trial < 3; trial += 1) {
    const started = performance.now();
    ready = await host.connect("playwright", "default");
    startupTimes.push(Math.round(performance.now() - started));
  }
  evidence.browser_connection_ms = startupTimes;
  evidence.browser_discovered = ready.discovered_tools.map((tool) => tool.tool_name);
  host.grantCurrentToolScopes("playwright", "default", "isolated-smoke");
  let sequence = 0;
  const toolTimings: Array<{ tool: string; elapsed_ms: number }> = [];
  evidence.tool_timings = toolTimings;
  const approveFixtureAction = async (request: ConversationDesktopCapabilityRequest) => {
    const response = await postJson(`${controlPlane.baseUrl}/api/internal/desktop/sessions/${encodeURIComponent(request.session_id)}/conversation-actions/${encodeURIComponent(request.action_id)}/result`, { status: "approved", capability_id: request.capability_id }, { authorization: `Bearer ${desktopBridgeToken}` });
    assert.equal(response.status, 200);
  };
  const call = async (sessionId: string, tool: string, args: Record<string, unknown>) => {
    const capability = ready.discovered_tools.find((item) => item.tool_name === tool);
    assert.ok(capability);
    assert.ok(getConversationToolDefinitions("default", undefined, sessionId).some((definition) => definition.name === capability.capability_id));
    const session = getSession(sessionId);
    assert.ok(session);
    const started = performance.now();
    const result = await executeConversationTool({ session, call: { id: `live-${++sequence}`, name: capability.capability_id, arguments: { ...args, ...(capability.risk_level !== "T1" ? { idempotency_key: `live-${sessionId}-${sequence}` } : {}) } }, onDesktopCapability: approveFixtureAction });
    toolTimings.push({ tool, elapsed_ms: Math.round(performance.now() - started) });
    assert.equal(result.is_error, false, JSON.stringify(result));
    return result.content;
  };
  const address = server.address() as { port: number };
  await call(first.session_id, "browser_navigate", { url: `http://127.0.0.1:${address.port}` });
  const snapshot = await call(first.session_id, "browser_snapshot", {});
  const text = String(snapshot.content);
  const inputRef = text.match(/textbox "Task title"[^\n]*\[ref=([^\]]+)\]/u)?.[1];
  const buttonRef = text.match(/button "Create task"[^\n]*\[ref=([^\]]+)\]/u)?.[1];
  assert.ok(inputRef, text);
  assert.ok(buttonRef, text);
  await call(first.session_id, "browser_type", { element: "Task title", target: inputRef, text: "Verified through My Mate MCP Host" });
  await call(first.session_id, "browser_click", { element: "Create task", target: buttonRef });
  const completed = await call(first.session_id, "browser_snapshot", {});
  assert.match(String(completed.content), /Verified through My Mate MCP Host/u);
  await call(second.session_id, "browser_navigate", { url: `http://127.0.0.1:${address.port}` });
  const isolated = await call(second.session_id, "browser_snapshot", {});
  assert.match(String(isolated.content), /No task/u);
  assert.doesNotMatch(String(isolated.content), /Verified through My Mate MCP Host/u);
  evidence.browser = { status: "passed", agent_tool_boundary: true, desktop_approval_attestation: true, navigate: true, snapshot: true, type: true, click: true, session_isolation: true, final_snapshot: completed.content };
  const screenshot = await call(first.session_id, "browser_take_screenshot", { scale: "css", type: "png" });
  assert.equal((screenshot.image_evidence as unknown[]).length, 1);
  const image = listSessionAttachments(first.session_id).find((attachment) => attachment.mime_type === "image/png");
  assert.ok(image?.metadata.generated_binary_content_base64);
  fs.writeFileSync(path.join(output, "browser-live-smoke.png"), Buffer.from(String(image.metadata.generated_binary_content_base64), "base64"));
  evidence.screenshot = { persisted_attachment: image.attachment_id, path: path.join(output, "browser-live-smoke.png") };
  await call(first.session_id, "browser_close", {});
  await call(second.session_id, "browser_close", {});
  await host.releaseSession(first.session_id);
  await host.releaseSession(second.session_id);
  if (process.argv.includes("--desktop")) {
    upsertMcpServer("default", { ...expandMcpConnectorPreset("windows-desktop"), enabled: true });
    const desktopReady = await host.connect("windows-desktop", "default");
    host.grantCurrentToolScopes("windows-desktop", "default", "isolated-smoke");
    const state = await host.callTool("default", "windows-desktop", "Snapshot", { use_vision: false, use_ui_tree: false }, { sessionId: first.session_id });
    assert.equal(state.ok, true);
    evidence.desktop = { status: "snapshot_passed", discovered_tools: desktopReady.discovered_tools.map((tool) => tool.tool_name), returned_text_chars: String(state.content).length, interactive_actions_tested: false };
    await host.releaseSession(first.session_id);
  }
  evidence.status = "passed";
} catch (error) {
  evidence.status = "failed";
  evidence.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  await host.shutdown();
  await controlPlane.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  evidence.finished_at = new Date().toISOString();
  fs.writeFileSync(path.join(output, "live-smoke.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
}
