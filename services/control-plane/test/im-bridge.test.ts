import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import {
  FeishuApiClient,
  buildFeishuApprovalCard,
  buildFeishuDeliverableCard,
  computeFeishuSignature,
  decryptFeishuPayload,
  encryptFeishuPayload,
  parseFeishuWebhookEvent,
  verifyFeishuSignature,
} from "../src/im/feishu-adapter.js";
import { ImBridgeCore } from "../src/im/im-bridge-core.js";
import type { ImBridgeCallbacks, ImDeliverableSummary } from "../src/im/im-types.js";
import {
  WeComApiClient,
  buildWeComApprovalCard,
  buildWeComDeliverableMarkdown,
  buildWeComMarkdownMessage,
  computeWeComSignature,
  decryptWeComMessage,
  encryptWeComMessage,
  parseWeComInboundEvent,
  parseWeComXmlMessage,
  verifyWeComSignature,
} from "../src/im/wecom-adapter.js";
import {
  registerImAdapterRoutes,
  type ImOutboundDispatchInput,
} from "../src/routes/im-adapter-routes.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWeComEncodingAesKey(): string {
  return crypto.randomBytes(32).toString("base64").replace(/=+$/u, "");
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("ImBridgeCore enforces deny-by-default pairing, single-use expiry, dispatch, persistence, and revocation", async (t) => {
  const tempDir = createTempDir("im-bridge-pairing-");
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  let nowMs = Date.parse("2026-12-01T08:00:00.000Z");
  const dispatched: Array<{ session_id: string; text: string; user: string }> = [];
  let createdSessionSeq = 0;

  const deliverables: ImDeliverableSummary = {
    session_id: "sess_im_1",
    title: "Weekly Report",
    status: "completed",
    summary: "Generated weekly engineering digest.",
    deliverables: [
      { name: "report.md", kind: "document", path: "docs/report.md", summary: "Markdown report" },
    ],
  };

  const callbacks: ImBridgeCallbacks = {
    onCreateSession: async (input) => {
      createdSessionSeq += 1;
      return { session_id: `sess_im_${createdSessionSeq}`, title: input.title || "IM Chat" };
    },
    onDispatchMessage: async (input) => {
      dispatched.push({ session_id: input.session_id, text: input.text, user: input.external_user_id });
      return {
        reply_text: `Handled: ${input.text}`,
        session_id: input.session_id,
        deliverable_summary: deliverables,
      };
    },
  };

  const bridge = new ImBridgeCore({
    dataDir: tempDir,
    callbacks,
    now: () => nowMs,
  });

  // Unauthorized user rejected politely without leaking workspace name.
  const denied = await bridge.handleInboundMessage({
    platform: "feishu",
    workspace_id: "secret-workspace-alpha",
    message_id: "msg_unauth_1",
    external_user_id: "ou_stranger",
    text: "hello there",
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.kind, "unauthorized");
  assert.equal(denied.text.includes("secret-workspace-alpha"), false);
  assert.equal(dispatched.length, 0);

  // Generate 6-char uppercase alphanumeric pairing code with 5-minute TTL.
  const pairing = bridge.issuePairingCode("secret-workspace-alpha", "feishu");
  assert.match(pairing.code, /^[A-Z0-9]{6}$/u);
  assert.equal(Date.parse(pairing.expires_at) - Date.parse(pairing.created_at), 5 * 60_000);

  // User sends raw code -> paired!
  const paired = await bridge.handleInboundMessage({
    platform: "feishu",
    workspace_id: "secret-workspace-alpha",
    message_id: "msg_pair_1",
    external_user_id: "ou_alice",
    display_name: "Alice",
    chat_id: "oc_chat_1",
    text: pairing.code.toLowerCase(),
  });
  assert.equal(paired.ok, true);
  assert.equal(paired.kind, "paired");

  // Single-use: second user attempting the same code is rejected.
  const reused = await bridge.handleInboundMessage({
    platform: "feishu",
    workspace_id: "secret-workspace-alpha",
    message_id: "msg_pair_reuse",
    external_user_id: "ou_bob",
    text: `/pair ${pairing.code}`,
  });
  assert.equal(reused.ok, false);
  assert.equal(reused.kind, "unauthorized");

  // Expired code is rejected.
  const expiringCode = bridge.issuePairingCode("secret-workspace-alpha", "feishu");
  nowMs += 5 * 60_000 + 1_000;
  const expiredReply = await bridge.handleInboundMessage({
    platform: "feishu",
    workspace_id: "secret-workspace-alpha",
    message_id: "msg_pair_expired",
    external_user_id: "ou_bob",
    text: `/pair ${expiringCode.code}`,
  });
  assert.equal(expiredReply.ok, false);
  assert.equal(expiredReply.kind, "unauthorized");

  // Paired user's message is dispatched and includes deliverable summary.
  const reply = await bridge.handleInboundMessage({
    platform: "feishu",
    workspace_id: "secret-workspace-alpha",
    message_id: "msg_work_1",
    external_user_id: "ou_alice",
    chat_id: "oc_chat_1",
    text: "Generate weekly report",
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.kind, "reply");
  assert.equal(reply.session_id, "sess_im_1");
  assert.match(reply.text, /Handled: Generate weekly report/u);
  assert.match(reply.text, /Weekly Report/u);
  assert.match(reply.text, /report\.md/u);
  assert.deepEqual(reply.deliverable_summary, deliverables);
  assert.equal(dispatched.length, 1);

  // Verify persistence across a new ImBridgeCore instance & secret redaction.
  bridge.configureChannel("secret-workspace-alpha", "feishu", {
    enabled: true,
    app_id: "cli_test_app",
    app_secret: "SUPER_SECRET_FEISHU_VALUE",
    verification_token: "SUPER_SECRET_VERIFY_TOKEN",
    encrypt_key: "SUPER_SECRET_ENCRYPT_KEY",
  });

  const reloaded = new ImBridgeCore({ dataDir: tempDir, callbacks, now: () => nowMs });
  const publicStatus = reloaded.getPublicChannelStatus("secret-workspace-alpha", "feishu");
  const serializedPublic = JSON.stringify(publicStatus);
  assert.equal(publicStatus.config.has_app_secret, true);
  assert.equal(publicStatus.config.has_verification_token, true);
  assert.equal(publicStatus.config.has_encrypt_key, true);
  assert.equal(serializedPublic.includes("SUPER_SECRET_FEISHU_VALUE"), false);
  assert.equal(serializedPublic.includes("SUPER_SECRET_VERIFY_TOKEN"), false);
  assert.equal(serializedPublic.includes("SUPER_SECRET_ENCRYPT_KEY"), false);
  assert.equal(publicStatus.bindings.length, 1);
  assert.equal(publicStatus.bindings[0].external_user_id, "ou_alice");
  assert.equal(publicStatus.bindings[0].active_session_id, "sess_im_1");

  // Revoke binding -> user is rejected again!
  assert.equal(reloaded.revokeBinding("secret-workspace-alpha", "feishu", "ou_alice"), true);
  assert.equal(reloaded.revokeBinding("secret-workspace-alpha", "feishu", "ou_alice"), false);

  const afterRevoke = await reloaded.handleInboundMessage({
    platform: "feishu",
    workspace_id: "secret-workspace-alpha",
    message_id: "msg_after_revoke",
    external_user_id: "ou_alice",
    text: "still here?",
  });
  assert.equal(afterRevoke.ok, false);
  assert.equal(afterRevoke.kind, "unauthorized");
  assert.equal(dispatched.length, 1);
});

test("ImBridgeCore deduplicates messages with bounded LRU and TTL", async (t) => {
  const tempDir = createTempDir("im-bridge-dedup-");
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  let nowMs = Date.parse("2026-12-01T09:00:00.000Z");
  let dispatchCount = 0;

  const bridge = new ImBridgeCore({
    dataDir: tempDir,
    dedupMaxEntries: 2,
    dedupTtlMs: 60_000,
    now: () => nowMs,
    callbacks: {
      onDispatchMessage: async (input) => {
        dispatchCount += 1;
        return { reply_text: `ok:${dispatchCount}:${input.text}`, session_id: input.session_id };
      },
    },
  });
  bridge.configureChannel("default", "wecom", {
    enabled: true,
    allowed_user_ids: ["zhangsan"],
  });

  const first = await bridge.handleInboundMessage({
    platform: "wecom",
    message_id: "m1",
    external_user_id: "zhangsan",
    text: "first",
  });
  assert.equal(first.kind, "reply");
  assert.equal(dispatchCount, 1);

  const dup = await bridge.handleInboundMessage({
    platform: "wecom",
    message_id: "m1",
    external_user_id: "zhangsan",
    text: "first",
  });
  assert.equal(dup.kind, "duplicate");
  assert.equal(dup.deduplicated, true);
  assert.equal(dispatchCount, 1);

  // Fill LRU capacity (max 2): m2 and m3 evict m1.
  await bridge.handleInboundMessage({
    platform: "wecom",
    message_id: "m2",
    external_user_id: "zhangsan",
    text: "second",
  });
  await bridge.handleInboundMessage({
    platform: "wecom",
    message_id: "m3",
    external_user_id: "zhangsan",
    text: "third",
  });
  assert.equal(dispatchCount, 3);

  // After TTL expires, m3 can be processed again.
  nowMs += 61_000;
  const afterTtl = await bridge.handleInboundMessage({
    platform: "wecom",
    message_id: "m3",
    external_user_id: "zhangsan",
    text: "third-again",
  });
  assert.equal(afterTtl.kind, "reply");
  assert.equal(dispatchCount, 4);
});

test("ImBridgeCore executes all slash commands through injected callbacks", async (t) => {
  const tempDir = createTempDir("im-bridge-commands-");
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const resolvedApprovals: Array<{ id: string; decision: string; reason?: string }> = [];
  const stoppedSessions: string[] = [];
  let sessionCounter = 0;

  const bridge = new ImBridgeCore({
    dataDir: tempDir,
    callbacks: {
      onCreateSession: async (input) => {
        sessionCounter += 1;
        return { session_id: `sess_cmd_${sessionCounter}`, title: input.title || "Untitled" };
      },
      onGetSessionStatus: async (input) => ({
        session_id: input.session_id,
        title: "Sprint Review",
        status: "running",
        pending_approvals: 2,
        summary: "Waiting for deployment sign-off",
      }),
      onListApprovals: async () => [
        {
          approval_id: "apr_101",
          title: "Deploy release",
          tool_name: "deploy_prod",
          risk_level: "T3",
          summary: "Push v2.4.0 to production",
        },
      ],
      onResolveApproval: async (input) => {
        resolvedApprovals.push({
          id: input.approval_id,
          decision: input.decision,
          reason: input.reason,
        });
        return { ok: true, status: input.decision === "approve" ? "approved" : "rejected" };
      },
      onStopSession: async (input) => {
        stoppedSessions.push(input.session_id);
        return { ok: true, message: `Stopped ${input.session_id}` };
      },
    },
  });

  bridge.configureChannel("ws1", "feishu", {
    enabled: true,
    allowed_user_ids: ["ou_admin"],
  });

  const send = (id: string, text: string) =>
    bridge.handleInboundMessage({
      platform: "feishu",
      workspace_id: "ws1",
      message_id: id,
      external_user_id: "ou_admin",
      text,
    });

  const help = await send("c1", "/help");
  assert.equal(help.ok, true);
  assert.equal(help.command, "/help");
  assert.match(help.text, /\/approvals/u);
  assert.match(help.text, /\/allow/u);

  const created = await send("c2", "/new Sprint Review");
  assert.equal(created.ok, true);
  assert.equal(created.command, "/new");
  assert.equal(created.session_id, "sess_cmd_1");
  assert.match(created.text, /Sprint Review/u);

  const status = await send("c3", "/status");
  assert.equal(status.ok, true);
  assert.match(status.text, /sess_cmd_1/u);
  assert.match(status.text, /Pending approvals: 2/u);

  const approvals = await send("c4", "/approvals");
  assert.equal(approvals.ok, true);
  assert.match(approvals.text, /apr_101/u);
  assert.match(approvals.text, /Deploy release/u);

  const allowed = await send("c5", "/allow apr_101");
  assert.equal(allowed.ok, true);
  assert.equal(allowed.kind, "approval_resolved");

  const denied = await send("c6", "/deny apr_102 wrong target");
  assert.equal(denied.ok, true);
  assert.equal(denied.kind, "approval_resolved");
  assert.deepEqual(resolvedApprovals, [
    { id: "apr_101", decision: "approve", reason: undefined },
    { id: "apr_102", decision: "reject", reason: "wrong target" },
  ]);

  const missingArg = await send("c7", "/allow");
  assert.equal(missingArg.ok, false);
  assert.match(missingArg.text, /Usage: \/allow/u);

  const stopped = await send("c8", "/stop");
  assert.equal(stopped.ok, true);
  assert.deepEqual(stoppedSessions, ["sess_cmd_1"]);
});

test("Feishu adapter verifies signatures, decrypts AES-256-CBC, parses events, builds cards, and caches tokens", async () => {
  const encryptKey = "feishu-encrypt-key-secret";
  const verificationToken = "feishu-verify-token-123";

  // Signature verification
  const rawBody = JSON.stringify({ encrypt: "abc123" });
  const timestamp = "1733011200";
  const nonce = "nonce-xyz";
  const signature = computeFeishuSignature({ timestamp, nonce, encryptKey, rawBody });
  assert.equal(
    verifyFeishuSignature({ timestamp, nonce, encryptKey, rawBody, signature }),
    true,
  );
  assert.equal(
    verifyFeishuSignature({ timestamp, nonce, encryptKey, rawBody: `${rawBody} `, signature }),
    false,
  );

  // Encrypt/decrypt round-trip + challenge
  const challengePayload = {
    type: "url_verification",
    token: verificationToken,
    challenge: "challenge_token_999",
  };
  const encryptedChallenge = encryptFeishuPayload(encryptKey, challengePayload);
  assert.deepEqual(decryptFeishuPayload(encryptKey, encryptedChallenge), challengePayload);
  assert.throws(() => decryptFeishuPayload("wrong-key", encryptedChallenge));

  const parsedChallenge = parseFeishuWebhookEvent(
    { encrypt: encryptedChallenge },
    { encryptKey, verificationToken },
  );
  assert.deepEqual(parsedChallenge, { kind: "challenge", challenge: "challenge_token_999" });

  const badToken = parseFeishuWebhookEvent(
    { encrypt: encryptedChallenge },
    { encryptKey, verificationToken: "different-token" },
  );
  assert.equal(badToken.kind, "invalid_token");

  // im.message.receive_v1 with mention stripping
  const msgEvent = {
    schema: "2.0",
    header: {
      event_id: "evt_feishu_1",
      event_type: "im.message.receive_v1",
      token: verificationToken,
    },
    event: {
      sender: { sender_id: { open_id: "ou_user_42" } },
      message: {
        message_id: "om_msg_100",
        chat_id: "oc_group_7",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1   /status  " }),
      },
    },
  };
  const parsedMsg = parseFeishuWebhookEvent(
    { encrypt: encryptFeishuPayload(encryptKey, msgEvent) },
    { encryptKey, verificationToken },
  );
  assert.equal(parsedMsg.kind, "message");
  if (parsedMsg.kind === "message") {
    assert.equal(parsedMsg.message.external_user_id, "ou_user_42");
    assert.equal(parsedMsg.message.message_id, "om_msg_100");
    assert.equal(parsedMsg.message.chat_id, "oc_group_7");
    assert.equal(parsedMsg.message.chat_type, "group");
    assert.equal(parsedMsg.message.text, "/status");
  }

  // card.action.trigger approval resolution
  const cardTrigger = {
    header: {
      event_id: "evt_card_1",
      event_type: "card.action.trigger",
      token: verificationToken,
    },
    event: {
      operator: { open_id: "ou_user_42" },
      context: { open_chat_id: "oc_group_7", open_message_id: "om_card_1" },
      action: { value: { approval_id: "apr_55", decision: "approve" } },
    },
  };
  const parsedCard = parseFeishuWebhookEvent(cardTrigger, { verificationToken });
  assert.equal(parsedCard.kind, "approval_action");
  if (parsedCard.kind === "approval_action") {
    assert.equal(parsedCard.action.approval_id, "apr_55");
    assert.equal(parsedCard.action.decision, "approve");
    assert.equal(parsedCard.action.external_user_id, "ou_user_42");
  }

  // Card builders
  const approvalCard = buildFeishuApprovalCard({
    approval_id: "apr_55",
    session_id: "sess_9",
    title: "Run Migration",
    tool_name: "db_migrate",
    risk_level: "T3",
    summary: "Apply schema migration #12",
    details: { database: "primary" },
  });
  assert.equal(approvalCard.header.template, "red");
  assert.equal(approvalCard.header.title.content, "Run Migration");
  const actionBlock = approvalCard.elements.find((el) => el.tag === "action");
  assert.ok(actionBlock && Array.isArray(actionBlock.actions) && actionBlock.actions.length === 2);

  const deliverableCard = buildFeishuDeliverableCard({
    session_id: "sess_9",
    title: "Migration Done",
    status: "completed",
    summary: "Schema updated cleanly.",
    deliverables: [{ name: "migration.log", kind: "log", path: "logs/migration.log" }],
  });
  assert.equal(deliverableCard.header.template, "green");

  // FeishuApiClient token caching + API calls + secret redaction
  let nowMs = 1_700_000_000_000;
  let tokenCalls = 0;
  const apiCalls: Array<{ url: string; method: string; body: string }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method || "GET";
    const body = typeof init?.body === "string" ? init.body : "";
    apiCalls.push({ url, method, body });
    if (url.endsWith("/auth/v3/tenant_access_token/internal")) {
      tokenCalls += 1;
      return jsonResponse({ code: 0, tenant_access_token: `t_token_${tokenCalls}`, expire: 120 });
    }
    if (url.includes("/im/v1/messages")) {
      return jsonResponse({ code: 0, data: { message_id: "om_sent_1" } });
    }
    return jsonResponse({ code: 99999, msg: "unexpected" }, 500);
  };

  const client = new FeishuApiClient({
    appId: "cli_app_1",
    appSecret: "FEISHU_TOP_SECRET",
    baseUrl: "https://feishu.test/open-apis",
    fetchImpl: fakeFetch,
    now: () => nowMs,
  });

  assert.equal(await client.getTenantAccessToken(), "t_token_1");
  assert.equal(await client.getTenantAccessToken(), "t_token_1");
  assert.equal(tokenCalls, 1);

  const sentText = await client.sendTextMessage({ receiveId: "ou_1", text: "hi" });
  assert.equal(sentText.message_id, "om_sent_1");
  await client.sendInteractiveCard({ receiveId: "ou_1", card: approvalCard });
  await client.updateInteractiveCard({ messageId: "om_sent_1", card: deliverableCard });
  assert.equal(tokenCalls, 1);

  // Advance clock past cache window (120 - 60 = 60s) -> token refreshes.
  nowMs += 65_000;
  assert.equal(await client.getTenantAccessToken(), "t_token_2");
  assert.equal(tokenCalls, 2);

  // testConnection never leaks appSecret on error
  const failingClient = new FeishuApiClient({
    appId: "cli_app_1",
    appSecret: "FEISHU_SECRET_DO_NOT_LEAK",
    fetchImpl: async () => {
      throw new Error("Upstream failed with FEISHU_SECRET_DO_NOT_LEAK");
    },
  });
  const failTest = await failingClient.testConnection();
  assert.equal(failTest.ok, false);
  assert.equal(failTest.message.includes("FEISHU_SECRET_DO_NOT_LEAK"), false);
});

test("WeCom adapter performs SHA-1 signature, AES-256-CBC 32-byte PKCS#7 round-trip, XML parsing, cards, and API client", async () => {
  const token = "wecom_callback_token";
  const encodingAesKey = makeWeComEncodingAesKey();
  const corpId = "ww1234567890abcdef";

  // Round-trip across multiple lengths including exact 32-byte block alignment
  for (const plaintext of ["echo_challenge_ok", "a".repeat(12), "<xml><Content><![CDATA[hello 世界 & Co.]]></Content></xml>"]) {
    const encrypted = encryptWeComMessage(encodingAesKey, plaintext, corpId);
    const sig = computeWeComSignature({
      token,
      timestamp: "1733011200",
      nonce: "987654",
      encrypt: encrypted,
    });
    assert.equal(
      verifyWeComSignature({
        token,
        timestamp: "1733011200",
        nonce: "987654",
        encrypt: encrypted,
        signature: sig,
      }),
      true,
    );
    assert.equal(
      verifyWeComSignature({
        token,
        timestamp: "1733011200",
        nonce: "987654",
        encrypt: encrypted,
        signature: "0".repeat(40),
      }),
      false,
    );

    const decrypted = decryptWeComMessage(encodingAesKey, encrypted, corpId);
    assert.equal(decrypted.message, plaintext);
    assert.equal(decrypted.receiveId, corpId);
    assert.throws(() => decryptWeComMessage(encodingAesKey, encrypted, "ww_wrong_corp"));
  }

  // XML parsing for text and template_card_event
  const textXml = `<xml>
    <ToUserName><![CDATA[${corpId}]]></ToUserName>
    <FromUserName><![CDATA[lisi]]></FromUserName>
    <CreateTime>1733011200</CreateTime>
    <MsgType><![CDATA[text]]></MsgType>
    <Content><![CDATA[Summarize Q4 metrics]]></Content>
    <MsgId>1234567890123456</MsgId>
    <AgentID>1000002</AgentID>
  </xml>`;
  const parsedXml = parseWeComXmlMessage(textXml);
  assert.equal(parsedXml.FromUserName, "lisi");
  assert.equal(parsedXml.MsgId, "1234567890123456");

  const textEvent = parseWeComInboundEvent(textXml);
  assert.equal(textEvent.kind, "message");
  if (textEvent.kind === "message") {
    assert.equal(textEvent.message.external_user_id, "lisi");
    assert.equal(textEvent.message.text, "Summarize Q4 metrics");
  }

  const cardEventXml = `<xml>
    <ToUserName><![CDATA[${corpId}]]></ToUserName>
    <FromUserName><![CDATA[lisi]]></FromUserName>
    <CreateTime>1733011250</CreateTime>
    <MsgType><![CDATA[event]]></MsgType>
    <Event><![CDATA[template_card_event]]></Event>
    <EventKey><![CDATA[reject:apr_77]]></EventKey>
    <TaskId><![CDATA[approval_apr_77]]></TaskId>
  </xml>`;
  const cardEvent = parseWeComInboundEvent(cardEventXml);
  assert.equal(cardEvent.kind, "approval_action");
  if (cardEvent.kind === "approval_action") {
    assert.equal(cardEvent.action.approval_id, "apr_77");
    assert.equal(cardEvent.action.decision, "reject");
    assert.equal(cardEvent.action.external_user_id, "lisi");
  }

  // Builders
  const wecomCard = buildWeComApprovalCard({
    approval_id: "apr_77",
    title: "Delete Staging DB",
    tool_name: "db_drop",
    risk_level: "T3",
    summary: "Drop temporary staging schema",
  });
  assert.equal(wecomCard.msgtype, "template_card");
  assert.equal(wecomCard.template_card.card_type, "button_interaction");
  assert.equal(wecomCard.template_card.button_list[0].key, "approve:apr_77");
  assert.equal(wecomCard.template_card.button_list[1].key, "reject:apr_77");

  const markdown = buildWeComMarkdownMessage("**Done**");
  assert.deepEqual(markdown, { msgtype: "markdown", markdown: { content: "**Done**" } });
  const delivMd = buildWeComDeliverableMarkdown({
    title: "Build Report",
    status: "completed",
    summary: "All tests passed.",
    deliverables: [{ name: "bundle.zip", kind: "artifact" }],
  });
  assert.match(delivMd.markdown.content, /Build Report/u);
  assert.match(delivMd.markdown.content, /bundle\.zip/u);

  // WeComApiClient caching + send + secret redaction
  let nowMs = 1_700_000_000_000;
  let tokenFetches = 0;
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/gettoken")) {
      tokenFetches += 1;
      return jsonResponse({ errcode: 0, errmsg: "ok", access_token: `wc_tok_${tokenFetches}`, expires_in: 120 });
    }
    if (url.includes("/message/send")) {
      return jsonResponse({ errcode: 0, errmsg: "ok", msgid: "wc_msg_1" });
    }
    return jsonResponse({ errcode: 40001, errmsg: "unexpected" }, 500);
  };

  const client = new WeComApiClient({
    corpId,
    appSecret: "WECOM_SECRET_XYZ",
    agentId: "1000002",
    baseUrl: "https://wecom.test/cgi-bin",
    fetchImpl: fakeFetch,
    now: () => nowMs,
  });

  assert.equal(await client.getAccessToken(), "wc_tok_1");
  assert.equal(await client.getAccessToken(), "wc_tok_1");
  assert.equal(tokenFetches, 1);

  const sendResult = await client.sendMessage({ toUser: "lisi", payload: wecomCard });
  assert.equal(sendResult.msgid, "wc_msg_1");

  nowMs += 70_000;
  assert.equal(await client.getAccessToken(), "wc_tok_2");
  assert.equal(tokenFetches, 2);

  const leakyFetch: typeof fetch = async (input) => {
    throw new Error(`connect ECONNREFUSED ${String(input)}`);
  };
  const failingClient = new WeComApiClient({
    corpId,
    appSecret: "WECOM_SECRET_NEVER_EXPOSE+/",
    fetchImpl: leakyFetch,
  });
  const failResult = await failingClient.testConnection();
  assert.equal(failResult.ok, false);
  assert.equal(failResult.message.includes("WECOM_SECRET_NEVER_EXPOSE"), false);
  assert.equal(failResult.message.includes(encodeURIComponent("WECOM_SECRET_NEVER_EXPOSE+/")), false);
});

test("registerImAdapterRoutes serves IM config, secret isolation, pairing, Feishu & WeCom webhooks, and tests", async (t) => {
  const tempDir = createTempDir("im-routes-");
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const outboundLog: ImOutboundDispatchInput[] = [];
  const approvalLog: Array<{ approval_id: string; decision: string; platform: string }> = [];

  const app = express();
  app.use(express.json({ limit: "4mb" }));

  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/tenant_access_token/internal")) {
      return jsonResponse({ code: 0, tenant_access_token: "live_feishu_tok", expire: 7200 });
    }
    if (url.includes("/gettoken")) {
      return jsonResponse({ errcode: 0, errmsg: "ok", access_token: "live_wecom_tok", expires_in: 7200 });
    }
    return jsonResponse({ code: 0, errcode: 0 });
  };

  registerImAdapterRoutes(app, {
    dataDir: tempDir,
    fetchImpl: fakeFetch,
    sendOutboundReply: async (item) => {
      outboundLog.push(item);
    },
    callbacks: {
      onCreateSession: async (input) => ({
        session_id: `sess_${input.platform}_1`,
        title: input.title || "Remote IM",
      }),
      onDispatchMessage: async (input) => ({
        reply_text: `Echo(${input.platform}): ${input.text}`,
        session_id: input.session_id,
      }),
      onResolveApproval: async (input) => {
        approvalLog.push({
          approval_id: input.approval_id,
          decision: input.decision,
          platform: input.platform,
        });
        return { ok: true, status: input.decision === "approve" ? "approved" : "rejected" };
      },
    },
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsHeaders = { "x-my-mate-workspace-id": "ws-enterprise" };

  // 1. Configure Feishu with secrets -> verify NO secrets are echoed in PUT or GET!
  const feishuSecret = "FS_APP_SECRET_999";
  const feishuVerifyToken = "FS_VERIFY_TOKEN_888";
  const feishuEncryptKey = "FS_ENCRYPT_KEY_777";

  const putFeishuRes = await fetch(`${baseUrl}/api/im/channels/feishu`, {
    method: "PUT",
    headers: { ...wsHeaders, "content-type": "application/json" },
    body: JSON.stringify({
      enabled: false,
      app_id: "cli_enterprise_feishu",
      app_secret: feishuSecret,
      verification_token: feishuVerifyToken,
      encrypt_key: feishuEncryptKey,
    }),
  });
  assert.equal(putFeishuRes.status, 200);
  const putFeishuRaw = await putFeishuRes.text();
  assert.equal(putFeishuRaw.includes(feishuSecret), false);
  assert.equal(putFeishuRaw.includes(feishuVerifyToken), false);
  assert.equal(putFeishuRaw.includes(feishuEncryptKey), false);
  const putFeishuJson = JSON.parse(putFeishuRaw) as {
    channel: { config: { has_app_secret: boolean; has_verification_token: boolean; has_encrypt_key: boolean } };
  };
  assert.equal(putFeishuJson.channel.config.has_app_secret, true);
  assert.equal(putFeishuJson.channel.config.has_verification_token, true);
  assert.equal(putFeishuJson.channel.config.has_encrypt_key, true);

  // GET /api/im/channels never returns secrets
  const getChannelsRes = await fetch(`${baseUrl}/api/im/channels`, { headers: wsHeaders });
  assert.equal(getChannelsRes.status, 200);
  const getChannelsRaw = await getChannelsRes.text();
  assert.equal(getChannelsRaw.includes(feishuSecret), false);
  assert.equal(getChannelsRaw.includes(feishuVerifyToken), false);
  assert.equal(getChannelsRaw.includes(feishuEncryptKey), false);

  // 2. Feishu URL verification works even while disabled, and rejects invalid signature
  const challengeEnvelope = JSON.stringify({
    encrypt: encryptFeishuPayload(feishuEncryptKey, {
      type: "url_verification",
      token: feishuVerifyToken,
      challenge: "feishu_challenge_abc",
    }),
  });
  const ts = "1733011300";
  const nonce = "nonce_1";
  const badSigRes = await fetch(`${baseUrl}/api/im/webhooks/feishu`, {
    method: "POST",
    headers: {
      ...wsHeaders,
      "content-type": "application/json",
      "x-lark-request-timestamp": ts,
      "x-lark-request-nonce": nonce,
      "x-lark-signature": "bad_signature",
    },
    body: challengeEnvelope,
  });
  assert.equal(badSigRes.status, 401);

  const validSig = computeFeishuSignature({
    timestamp: ts,
    nonce,
    encryptKey: feishuEncryptKey,
    rawBody: challengeEnvelope,
  });
  const okChallengeRes = await fetch(`${baseUrl}/api/im/webhooks/feishu`, {
    method: "POST",
    headers: {
      ...wsHeaders,
      "content-type": "application/json",
      "x-lark-request-timestamp": ts,
      "x-lark-request-nonce": nonce,
      "x-lark-signature": validSig,
    },
    body: challengeEnvelope,
  });
  assert.equal(okChallengeRes.status, 200);
  const okChallengeJson = (await okChallengeRes.json()) as { challenge: string };
  assert.equal(okChallengeJson.challenge, "feishu_challenge_abc");

  // 3. Enable Feishu without re-sending secrets -> secrets are preserved!
  const enableFeishuRes = await fetch(`${baseUrl}/api/im/channels/feishu`, {
    method: "PUT",
    headers: { ...wsHeaders, "content-type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enableFeishuRes.status, 200);
  const enableFeishuJson = (await enableFeishuRes.json()) as {
    channel: { config: { enabled: boolean; has_app_secret: boolean; has_encrypt_key: boolean } };
  };
  assert.equal(enableFeishuJson.channel.config.enabled, true);
  assert.equal(enableFeishuJson.channel.config.has_app_secret, true);
  assert.equal(enableFeishuJson.channel.config.has_encrypt_key, true);

  // Test connection endpoint for Feishu
  const testFeishuRes = await fetch(`${baseUrl}/api/im/channels/feishu/test`, {
    method: "POST",
    headers: wsHeaders,
  });
  assert.equal(testFeishuRes.status, 200);
  const testFeishuJson = (await testFeishuRes.json()) as { ok: boolean };
  assert.equal(testFeishuJson.ok, true);

  // 4. Issue pairing code, pair via Feishu webhook, send message, click approval card, revoke!
  const codeRes = await fetch(`${baseUrl}/api/im/channels/feishu/pairing-code`, {
    method: "POST",
    headers: wsHeaders,
  });
  assert.equal(codeRes.status, 201);
  const codeJson = (await codeRes.json()) as { pairing: { code: string } };

  const postFeishuEvent = async (payloadObj: Record<string, unknown>) => {
    const bodyText = JSON.stringify({
      encrypt: encryptFeishuPayload(feishuEncryptKey, payloadObj),
    });
    const sig = computeFeishuSignature({
      timestamp: ts,
      nonce,
      encryptKey: feishuEncryptKey,
      rawBody: bodyText,
    });
    return fetch(`${baseUrl}/api/im/webhooks/feishu`, {
      method: "POST",
      headers: {
        ...wsHeaders,
        "content-type": "application/json",
        "x-lark-request-timestamp": ts,
        "x-lark-request-nonce": nonce,
        "x-lark-signature": sig,
      },
      body: bodyText,
    });
  };

  const pairWebhookRes = await postFeishuEvent({
    header: { event_id: "ev_1", event_type: "im.message.receive_v1", token: feishuVerifyToken },
    event: {
      sender: { sender_id: { open_id: "ou_emp_1" } },
      message: {
        message_id: "om_pair_1",
        chat_id: "oc_1",
        chat_type: "direct",
        content: JSON.stringify({ text: codeJson.pairing.code }),
      },
    },
  });
  assert.equal(pairWebhookRes.status, 200);
  const pairWebhookJson = (await pairWebhookRes.json()) as { reply: { kind: string } };
  assert.equal(pairWebhookJson.reply.kind, "paired");

  const chatWebhookRes = await postFeishuEvent({
    header: { event_id: "ev_2", event_type: "im.message.receive_v1", token: feishuVerifyToken },
    event: {
      sender: { sender_id: { open_id: "ou_emp_1" } },
      message: {
        message_id: "om_chat_1",
        chat_id: "oc_1",
        chat_type: "direct",
        content: JSON.stringify({ text: "Ship release notes" }),
      },
    },
  });
  assert.equal(chatWebhookRes.status, 200);
  const chatWebhookJson = (await chatWebhookRes.json()) as { reply: { text: string } };
  assert.equal(chatWebhookJson.reply.text, "Echo(feishu): Ship release notes");
  assert.equal(outboundLog.length, 2);

  // Interactive card click approval
  const cardClickRes = await postFeishuEvent({
    header: { event_id: "ev_card_1", event_type: "card.action.trigger", token: feishuVerifyToken },
    event: {
      operator: { open_id: "ou_emp_1" },
      context: { open_chat_id: "oc_1", open_message_id: "om_card_9" },
      action: { value: { approval_id: "apr_route_1", decision: "approve" } },
    },
  });
  assert.equal(cardClickRes.status, 200);
  const cardClickJson = (await cardClickRes.json()) as { ok: boolean; toast: { type: string } };
  assert.equal(cardClickJson.ok, true);
  assert.equal(cardClickJson.toast.type, "success");
  assert.deepEqual(approvalLog[0], { approval_id: "apr_route_1", decision: "approve", platform: "feishu" });

  // Revoke paired user
  const revokeRes = await fetch(`${baseUrl}/api/im/channels/feishu/bindings/ou_emp_1`, {
    method: "DELETE",
    headers: wsHeaders,
  });
  assert.equal(revokeRes.status, 200);

  const blockedAfterRevoke = await postFeishuEvent({
    header: { event_id: "ev_3", event_type: "im.message.receive_v1", token: feishuVerifyToken },
    event: {
      sender: { sender_id: { open_id: "ou_emp_1" } },
      message: {
        message_id: "om_chat_2",
        chat_id: "oc_1",
        chat_type: "direct",
        content: JSON.stringify({ text: "hello again" }),
      },
    },
  });
  const blockedJson = (await blockedAfterRevoke.json()) as { reply: { kind: string } };
  assert.equal(blockedJson.reply.kind, "unauthorized");

  // 5. Configure WeCom, verify GET echostr, test connection, pair via encrypted XML, dispatch & approve!
  const wecomCorpId = "ww_enterprise_corp";
  const wecomSecret = "WECOM_SECRET_666";
  const wecomToken = "WECOM_TOKEN_555";
  const wecomAesKey = makeWeComEncodingAesKey();

  const putWecomRes = await fetch(`${baseUrl}/api/im/channels/wecom`, {
    method: "PUT",
    headers: { ...wsHeaders, "content-type": "application/json" },
    body: JSON.stringify({
      enabled: true,
      corp_id: wecomCorpId,
      agent_id: "1000009",
      app_secret: wecomSecret,
      verification_token: wecomToken,
      encrypt_key: wecomAesKey,
    }),
  });
  assert.equal(putWecomRes.status, 200);
  const putWecomRaw = await putWecomRes.text();
  assert.equal(putWecomRaw.includes(wecomSecret), false);
  assert.equal(putWecomRaw.includes(wecomToken), false);
  assert.equal(putWecomRaw.includes(wecomAesKey), false);

  // Test WeCom connection
  const testWecomRes = await fetch(`${baseUrl}/api/im/channels/wecom/test`, {
    method: "POST",
    headers: wsHeaders,
  });
  assert.equal(testWecomRes.status, 200);
  assert.equal(((await testWecomRes.json()) as { ok: boolean }).ok, true);

  // GET /api/im/webhooks/wecom echo verification
  const encryptedEcho = encryptWeComMessage(wecomAesKey, "wecom_echo_plaintext_42", wecomCorpId);
  const echoSig = computeWeComSignature({
    token: wecomToken,
    timestamp: ts,
    nonce,
    encrypt: encryptedEcho,
  });
  const badEchoRes = await fetch(
    `${baseUrl}/api/im/webhooks/wecom?msg_signature=bad&timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(encryptedEcho)}`,
    { headers: wsHeaders },
  );
  assert.equal(badEchoRes.status, 401);

  const okEchoRes = await fetch(
    `${baseUrl}/api/im/webhooks/wecom?msg_signature=${echoSig}&timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(encryptedEcho)}`,
    { headers: wsHeaders },
  );
  assert.equal(okEchoRes.status, 200);
  assert.equal(await okEchoRes.text(), "wecom_echo_plaintext_42");

  // Issue WeCom pairing code and send encrypted XML messages
  const wecomCodeRes = await fetch(`${baseUrl}/api/im/channels/wecom/pairing-code`, {
    method: "POST",
    headers: wsHeaders,
  });
  const wecomCode = ((await wecomCodeRes.json()) as { pairing: { code: string } }).pairing.code;

  const postWecomXml = async (innerXml: string) => {
    const encrypted = encryptWeComMessage(wecomAesKey, innerXml, wecomCorpId);
    const sig = computeWeComSignature({
      token: wecomToken,
      timestamp: ts,
      nonce,
      encrypt: encrypted,
    });
    const envelope = `<xml><ToUserName><![CDATA[${wecomCorpId}]]></ToUserName><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`;
    return fetch(
      `${baseUrl}/api/im/webhooks/wecom?msg_signature=${sig}&timestamp=${ts}&nonce=${nonce}`,
      {
        method: "POST",
        headers: { ...wsHeaders, "content-type": "application/xml" },
        body: envelope,
      },
    );
  };

  const wecomPairRes = await postWecomXml(
    `<xml><FromUserName><![CDATA[wangwu]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[/pair ${wecomCode}]]></Content><MsgId>wm_1</MsgId></xml>`,
  );
  assert.equal(wecomPairRes.status, 200);
  assert.equal(((await wecomPairRes.json()) as { reply: { kind: string } }).reply.kind, "paired");

  const wecomMsgRes = await postWecomXml(
    `<xml><FromUserName><![CDATA[wangwu]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[Check build health]]></Content><MsgId>wm_2</MsgId></xml>`,
  );
  assert.equal(wecomMsgRes.status, 200);
  assert.equal(
    ((await wecomMsgRes.json()) as { reply: { text: string } }).reply.text,
    "Echo(wecom): Check build health",
  );

  const wecomApproveRes = await postWecomXml(
    `<xml><FromUserName><![CDATA[wangwu]]></FromUserName><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[template_card_event]]></Event><EventKey><![CDATA[reject:apr_wecom_8]]></EventKey><TaskId><![CDATA[task_8]]></TaskId></xml>`,
  );
  assert.equal(wecomApproveRes.status, 200);
  assert.deepEqual(approvalLog[1], {
    approval_id: "apr_wecom_8",
    decision: "reject",
    platform: "wecom",
  });
});
