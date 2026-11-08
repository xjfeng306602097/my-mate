import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import readline from "node:readline/promises";
import { resetTestRoot } from "../test/helpers.js";
import { getMcpHost } from "../src/mcp-host.js";
import { expandMcpConnectorPreset } from "../src/mcp-connector-presets.js";
import { upsertMcpServer } from "../src/mcp-server-store.js";
import { createSession } from "../src/session-store.js";
import { listSessionAttachments } from "../src/session-attachment-store.js";

resetTestRoot();
const host = getMcpHost();
const session = createSession({ initial_message: "Disposable desktop UI smoke", created_by: "test" });
const output = path.resolve("../../output/automation-foundation-20261020");
fs.mkdirSync(output, { recursive: true });
const input = readline.createInterface({ input: process.stdin, output: process.stdout });
const evidence: Record<string, unknown> = { started_at: new Date().toISOString(), paid_model_calls: 0, production_session_modified: false, actions: [] };
try {
  upsertMcpServer("default", { ...expandMcpConnectorPreset("windows-desktop"), enabled: true });
  await host.connect("windows-desktop", "default");
  host.grantCurrentToolScopes("windows-desktop", "default", "isolated-smoke");
  const call = (tool: string, args: Record<string, unknown>) => host.callTool("default", "windows-desktop", tool, args, { sessionId: session.session_id });
  const observe = async () => {
    const result = await call("Snapshot", { use_vision: false, use_dom: false });
    const raw = String(result.content);
    const text = raw.startsWith("[") ? (JSON.parse(raw) as string[]).join("\n") : raw;
    assert.match(text, /My Mate Desktop Input Smoke/u);
    const section = text.split('window "My Mate Desktop Input Smoke"')[1]?.split("├── window")[0] || text.slice(-2_000);
    console.log(section);
  };
  await observe();
  for await (const line of input) {
    if (line === "stop") break;
    const command = JSON.parse(line) as { tool: string; args: Record<string, unknown> };
    assert.ok(["Snapshot", "Click", "Type"].includes(command.tool));
    const result = await call(command.tool, command.args);
    (evidence.actions as unknown[]).push({ at: new Date().toISOString(), tool: command.tool, args: command.args, ok: result.ok });
    console.log(JSON.stringify(result));
    if (command.tool !== "Snapshot") await observe();
    const images = listSessionAttachments(session.session_id).filter((item) => item.mime_type === "image/png");
    if (images.length) fs.writeFileSync(path.join(output, "desktop-interactive.png"), Buffer.from(String(images.at(-1)!.metadata.generated_binary_content_base64), "base64"));
  }
} finally {
  input.close();
  await host.shutdown();
  evidence.finished_at = new Date().toISOString();
  fs.writeFileSync(path.join(output, "desktop-interactive.json"), JSON.stringify(evidence, null, 2));
}
