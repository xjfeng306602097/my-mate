import assert from "node:assert/strict";
import test from "node:test";
import { strToU8, zipSync } from "fflate";

import { getCapabilityRegistry } from "../src/capability-registry.js";
import { listConversationActions } from "../src/conversation-action-store.js";
import { generateProviderConversationReply } from "../src/conversation-provider.js";
import { createConversationWebTurnState, executeConversationTool } from "../src/conversation-tools.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession } from "../src/session-store.js";
import { listSessionMessages } from "../src/session-message-store.js";
import { setWebRequestForTests } from "../src/web-capabilities.js";
import { resetTestRoot } from "./helpers.js";

const directoryUrl = "https://official.example/growth/";
const workbookUrl = "https://official.example/growth/files/official-growth-table.xlsx";

function xlsxFixture(): Uint8Array {
  return zipSync({
    "xl/workbook.xml": strToU8('<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Official table" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    "xl/_rels/workbook.xml.rels": strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
    "xl/worksheets/sheet1.xml": strToU8('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Age months</t></is></c><c r="B1" t="inlineStr"><is><t>P50 height cm</t></is></c></row><row r="2"><c r="A2"><v>48</v></c><c r="B2"><v>101.2</v></c></row></sheetData></worksheet>'),
  });
}

function webResponse(url: string, contentType: string, body: string | Uint8Array) {
  return Promise.resolve({
    url,
    status: 200,
    headers: { "content-type": contentType },
    body: typeof body === "string" ? new TextEncoder().encode(body) : body,
  });
}

// Integration test: the real Provider loop drives the real Web tool executor;
// no HTTP server, Desktop application, or GUI is started.
test("web research loop follows an extracted official workbook link to document evidence", async () => {
  resetTestRoot();
  const host = getCapabilityPluginHost();
  const registry = getCapabilityRegistry();
  host.resetForTests();
  registry.clear();
  const webRequests: string[] = [];
  const providerRequests: Array<Record<string, unknown>> = [];
  setWebRequestForTests(async (input) => {
    const url = String(input.url);
    webRequests.push(url);
    if (url === directoryUrl) {
      return await webResponse(url, "text/html", '<main><h1>Official growth references</h1><a href="files/official-growth-table.xlsx">Download official XLSX table</a></main>');
    }
    if (url === workbookUrl) {
      return await webResponse(url, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xlsxFixture());
    }
    throw new Error(`Unexpected web URL: ${url}`);
  });
  try {
    host.discover();
    const connection = upsertProviderConnection({
      connection_id: "web-research-loop-provider",
      name: "web-research-loop-provider",
      agent_runtime: "codex",
      provider: "openai-compatible",
      protocol: "openai-compatible",
      base_url: "https://provider.example",
      models: ["web-research-loop-model"],
      default_model: "web-research-loop-model",
      credential_source: "managed",
      credential_env: "OPENAI_API_KEY",
      api_key: "test-secret",
      status: "active",
      metadata: {},
    });
    recordProviderConnectionVerification(connection.connection_id, {
      status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "web-research-loop-model",
    });
    const userRequest = "Read the official growth table and report the 48 month P50 height.";
    const session = createSession({ initial_message: userRequest, provider_connection_id: connection.connection_id, model: "web-research-loop-model" });
    const webTurnState = createConversationWebTurnState();
    let providerRound = 0;
    const reply = await generateProviderConversationReply({
      session,
      messages: listSessionMessages(session.session_id),
      allowedToolNames: ["web_fetch"],
      capabilityProjection: {
        profile: "general_direct",
        confidence: "high",
        allowed_tool_names: ["web_fetch"],
        max_tool_rounds: 3,
        max_tool_calls: 3,
        finalization_mode: "agent_loop",
        reason: "isolated document evidence integration test",
      },
      completionContext: {
        schema_version: 1,
        source_user_request: userRequest,
        capability_projection: {
          profile: "general_direct",
          confidence: "high",
          allowed_tool_names: ["web_fetch"],
          finalization_mode: "agent_loop",
          reason: "isolated document evidence integration test",
        },
      },
      fetchImpl: async (_url, init) => {
        providerRound += 1;
        providerRequests.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
        const tool = providerRound === 1
          ? { id: "read-directory", type: "function", function: { name: "web_fetch", arguments: JSON.stringify({ url: directoryUrl, format: "html", max_chars: 10_000 }) } }
          : providerRound === 2
            ? { id: "read-workbook", type: "function", function: { name: "web_fetch", arguments: JSON.stringify({ url: workbookUrl, format: "text", max_chars: 10_000 }) } }
            : null;
        return Response.json({
          model: "web-research-loop-model",
          choices: [{
            message: tool ? { role: "assistant", content: null, tool_calls: [tool] } : { role: "assistant", content: `The official workbook reports 48 months P50 height as 101.2 cm: ${workbookUrl}` },
            finish_reason: tool ? "tool_calls" : "stop",
          }],
        });
      },
      toolExecutor: async (input) => await executeConversationTool({ ...input, webTurnState }),
    });

    const actions = listConversationActions(session.session_id).filter((action) => action.tool_name === "web_fetch");
    const directory = actions.find((action) => action.arguments.url === directoryUrl)!;
    const workbook = actions.find((action) => action.arguments.url === workbookUrl)!;
    assert.equal(providerRound, 3);
    assert.deepEqual(webRequests, [directoryUrl, workbookUrl]);
    assert.equal(directory.status, "succeeded");
    assert.deepEqual((directory.result?.links as Array<{ url: string }>).map((link) => link.url), [workbookUrl]);
    assert.equal(workbook.status, "succeeded");
    assert.equal(workbook.result?.evidence_kind, "document");
    assert.equal(workbook.result?.document_format, "xlsx");
    assert.match(String(workbook.result?.content), /P50 height cm|101\.2/u);
    assert.match(JSON.stringify(providerRequests[1]?.messages || []), new RegExp(workbookUrl.replace(/[.?]/gu, "\\$&"), "u"));
    assert.equal(reply.evidence.completion_contract.status, "satisfied");
    assert.match(reply.text, /101\.2 cm/u);
  } finally {
    setWebRequestForTests(null);
    host.resetForTests();
    registry.clear();
  }
});
