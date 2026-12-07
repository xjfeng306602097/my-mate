import express from "express";
import type { Express, NextFunction, Request, Response } from "express";
import { getActiveWorkspaceId } from "../request-security.js";
import { isPlainObject } from "../utils.js";
import {
  FeishuApiClient,
  buildFeishuApprovalCard,
  buildFeishuDeliverableCard,
  parseFeishuWebhookEvent,
  verifyFeishuSignature,
} from "../im/feishu-adapter.js";
import { ImBridgeCore } from "../im/im-bridge-core.js";
import {
  isImPlatform,
  isImSessionMode,
  type ImBridgeCallbacks,
  type ImChannelConfigPatch,
  type ImOutboundReply,
  type ImPlatform,
  type ImTestConnectionResult,
} from "../im/im-types.js";
import {
  WeComApiClient,
  buildWeComApprovalCard,
  buildWeComDeliverableMarkdown,
  buildWeComMarkdownMessage,
  decryptWeComMessage,
  parseWeComInboundEvent,
  parseWeComXmlMessage,
  verifyWeComSignature,
} from "../im/wecom-adapter.js";

export interface ImOutboundDispatchInput {
  platform: ImPlatform;
  workspace_id: string;
  external_user_id: string;
  chat_id?: string;
  reply: ImOutboundReply;
}

export interface RegisterImAdapterRoutesDeps {
  bridge?: ImBridgeCore;
  dataDir?: string;
  callbacks?: ImBridgeCallbacks;
  getWorkspaceId?: (req: Request) => string;
  fetchImpl?: typeof fetch;
  feishuBaseUrl?: string;
  wecomBaseUrl?: string;
  sendOutboundReply?: (input: ImOutboundDispatchInput) => Promise<void>;
}

interface RequestWithRawBody extends Request {
  rawBody?: string | Buffer;
}

function singleParam(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return "";
}

function queryParam(req: Request, name: string): string {
  const value = req.query[name];
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return "";
}

function normalizeAllowedUserIdsInput(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(/[\n,]+/u)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return undefined;
}

function parseChannelPatch(body: Record<string, unknown>): ImChannelConfigPatch {
  const patch: ImChannelConfigPatch = {};
  if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
  if (typeof body.app_id === "string") patch.app_id = body.app_id;
  if (body.app_secret === null || typeof body.app_secret === "string") {
    patch.app_secret = body.app_secret;
  }
  if (typeof body.corp_id === "string") patch.corp_id = body.corp_id;
  if (typeof body.agent_id === "string") patch.agent_id = body.agent_id;
  if (body.verification_token === null || typeof body.verification_token === "string") {
    patch.verification_token = body.verification_token;
  }
  if (body.encrypt_key === null || typeof body.encrypt_key === "string") {
    patch.encrypt_key = body.encrypt_key;
  }
  const allowedUsers = normalizeAllowedUserIdsInput(body.allowed_user_ids);
  if (allowedUsers !== undefined) patch.allowed_user_ids = allowedUsers;
  if (isImSessionMode(body.default_session_mode)) {
    patch.default_session_mode = body.default_session_mode;
  }
  return patch;
}

function captureRawJsonBody(req: Request, res: Response, next: NextFunction): void {
  const withRaw = req as RequestWithRawBody;
  if (req.body !== undefined) {
    if (withRaw.rawBody === undefined) {
      if (typeof req.body === "string") withRaw.rawBody = req.body;
      else if (Buffer.isBuffer(req.body)) withRaw.rawBody = req.body.toString("utf8");
    }
    next();
    return;
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const maxBytes = 4 * 1024 * 1024;
  req.on("data", (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    totalBytes += buf.length;
    if (totalBytes <= maxBytes) chunks.push(buf);
  });
  req.on("end", () => {
    if (totalBytes > maxBytes) {
      res.status(413).json({ code: "payload_too_large", message: "Webhook payload exceeds limit." });
      return;
    }
    const rawText = Buffer.concat(chunks).toString("utf8");
    withRaw.rawBody = rawText;
    if (!rawText.trim()) {
      req.body = {};
      next();
      return;
    }
    try {
      req.body = JSON.parse(rawText) as unknown;
      next();
    } catch {
      res.status(400).json({ code: "invalid_json", message: "Webhook body must be valid JSON." });
    }
  });
  req.on("error", () => {
    res.status(400).json({ code: "invalid_request", message: "Failed to read webhook body." });
  });
}

function extractRawBodyString(req: Request): string {
  const withRaw = req as RequestWithRawBody;
  if (typeof withRaw.rawBody === "string") return withRaw.rawBody;
  if (Buffer.isBuffer(withRaw.rawBody)) return withRaw.rawBody.toString("utf8");
  if (typeof req.body === "string") return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString("utf8");
  if (isPlainObject(req.body)) return JSON.stringify(req.body);
  return "";
}

export function registerImAdapterRoutes(
  app: Express,
  deps: RegisterImAdapterRoutesDeps = {},
): void {
  const bridge = deps.bridge || new ImBridgeCore({
    dataDir: deps.dataDir,
    callbacks: deps.callbacks,
  });

  const resolveWorkspaceId = (req: Request): string => {
    if (deps.getWorkspaceId) {
      const resolved = deps.getWorkspaceId(req);
      if (typeof resolved === "string" && resolved.trim()) return resolved.trim();
    }
    const headerWorkspace = req.header("x-my-mate-workspace-id")?.trim();
    if (headerWorkspace) return headerWorkspace;
    const queryWorkspace = queryParam(req, "workspace_id").trim();
    if (queryWorkspace) return queryWorkspace;
    try {
      const active = getActiveWorkspaceId();
      if (active) return active;
    } catch {
      // Outside request security AsyncLocalStorage context.
    }
    return "default";
  };

  const dispatchOutboundIfConfigured = async (input: ImOutboundDispatchInput): Promise<void> => {
    if (input.reply.deduplicated) return;
    if (!input.reply.text && !input.reply.approval_card && !input.reply.deliverable_summary) return;

    if (deps.sendOutboundReply) {
      await deps.sendOutboundReply(input);
      return;
    }
    if (!deps.fetchImpl) return;

    const config = bridge.getPublicChannelConfig(input.workspace_id, input.platform);
    const secrets = bridge.getChannelSecrets(input.workspace_id, input.platform);
    try {
      if (input.platform === "feishu" && config.app_id && secrets.app_secret) {
        const client = new FeishuApiClient({
          appId: config.app_id,
          appSecret: secrets.app_secret,
          baseUrl: deps.feishuBaseUrl,
          fetchImpl: deps.fetchImpl,
        });
        const receiveId = input.chat_id || input.external_user_id;
        const receiveIdType = input.chat_id ? "chat_id" : "open_id";
        if (input.reply.approval_card) {
          await client.sendInteractiveCard({
            receiveId,
            receiveIdType,
            card: buildFeishuApprovalCard(input.reply.approval_card),
          });
        } else if (input.reply.deliverable_summary) {
          await client.sendInteractiveCard({
            receiveId,
            receiveIdType,
            card: buildFeishuDeliverableCard(input.reply.deliverable_summary),
          });
        } else if (input.reply.text) {
          await client.sendTextMessage({
            receiveId,
            receiveIdType,
            text: input.reply.text,
          });
        }
      } else if (input.platform === "wecom" && config.corp_id && secrets.app_secret) {
        const client = new WeComApiClient({
          corpId: config.corp_id,
          appSecret: secrets.app_secret,
          agentId: config.agent_id,
          baseUrl: deps.wecomBaseUrl,
          fetchImpl: deps.fetchImpl,
        });
        const payload = input.reply.approval_card
          ? buildWeComApprovalCard(input.reply.approval_card)
          : input.reply.deliverable_summary
            ? buildWeComDeliverableMarkdown(input.reply.deliverable_summary)
            : buildWeComMarkdownMessage(input.reply.text);
        await client.sendMessage({
          toUser: input.external_user_id,
          agentId: config.agent_id,
          payload,
        });
      }
    } catch {
      // Outbound delivery failures must never leak secrets or fail webhook ACK.
    }
  };

  app.get("/api/im/channels", (req: Request, res: Response) => {
    const workspaceId = resolveWorkspaceId(req);
    return res.json({
      workspace_id: workspaceId,
      channels: bridge.listPublicChannelStatuses(workspaceId),
      webhook_paths: {
        feishu: "/api/im/webhooks/feishu",
        wecom: "/api/im/webhooks/wecom",
      },
    });
  });

  app.put("/api/im/channels/:platform", (req: Request, res: Response) => {
    const platform = singleParam(req.params.platform);
    if (!isImPlatform(platform)) {
      return res.status(400).json({
        code: "invalid_platform",
        message: "Supported IM platforms are 'feishu' and 'wecom'.",
      });
    }
    if (!isPlainObject(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "Request body must be a JSON object.",
      });
    }
    const workspaceId = resolveWorkspaceId(req);
    const patch = parseChannelPatch(req.body);
    bridge.configureChannel(workspaceId, platform, patch);
    return res.json({
      ok: true,
      channel: bridge.getPublicChannelStatus(workspaceId, platform),
    });
  });

  app.post("/api/im/channels/:platform/pairing-code", (req: Request, res: Response) => {
    const platform = singleParam(req.params.platform);
    if (!isImPlatform(platform)) {
      return res.status(400).json({
        code: "invalid_platform",
        message: "Supported IM platforms are 'feishu' and 'wecom'.",
      });
    }
    const workspaceId = resolveWorkspaceId(req);
    const pairing = bridge.issuePairingCode(workspaceId, platform);
    return res.status(201).json({
      ok: true,
      pairing,
    });
  });

  app.delete(
    "/api/im/channels/:platform/bindings/:externalUserId",
    (req: Request, res: Response) => {
      const platform = singleParam(req.params.platform);
      if (!isImPlatform(platform)) {
        return res.status(400).json({
          code: "invalid_platform",
          message: "Supported IM platforms are 'feishu' and 'wecom'.",
        });
      }
      const externalUserId = singleParam(req.params.externalUserId).trim();
      if (!externalUserId) {
        return res.status(400).json({
          code: "invalid_request",
          message: "externalUserId is required.",
        });
      }
      const workspaceId = resolveWorkspaceId(req);
      const revoked = bridge.revokeBinding(workspaceId, platform, externalUserId);
      if (!revoked) {
        return res.status(404).json({
          code: "binding_not_found",
          message: "IM user binding not found.",
        });
      }
      return res.json({
        ok: true,
        revoked: true,
        platform,
        external_user_id: externalUserId,
        channel: bridge.getPublicChannelStatus(workspaceId, platform),
      });
    },
  );

  app.post("/api/im/channels/:platform/test", async (req: Request, res: Response) => {
    const platform = singleParam(req.params.platform);
    if (!isImPlatform(platform)) {
      return res.status(400).json({
        code: "invalid_platform",
        message: "Supported IM platforms are 'feishu' and 'wecom'.",
      });
    }
    const workspaceId = resolveWorkspaceId(req);
    const config = bridge.getPublicChannelConfig(workspaceId, platform);
    const secrets = bridge.getChannelSecrets(workspaceId, platform);
    const checkedAt = new Date().toISOString();

    let result: ImTestConnectionResult;
    if (platform === "feishu") {
      if (!config.app_id || !secrets.app_secret) {
        result = {
          ok: false,
          platform: "feishu",
          checked_at: checkedAt,
          code: "missing_credentials",
          message: "Configure Feishu App ID and App Secret before testing.",
        };
      } else {
        const client = new FeishuApiClient({
          appId: config.app_id,
          appSecret: secrets.app_secret,
          baseUrl: deps.feishuBaseUrl,
          fetchImpl: deps.fetchImpl,
        });
        result = await client.testConnection();
      }
    } else {
      if (!config.corp_id || !secrets.app_secret) {
        result = {
          ok: false,
          platform: "wecom",
          checked_at: checkedAt,
          code: "missing_credentials",
          message: "Configure WeCom Corp ID and App Secret before testing.",
        };
      } else {
        const client = new WeComApiClient({
          corpId: config.corp_id,
          appSecret: secrets.app_secret,
          agentId: config.agent_id,
          baseUrl: deps.wecomBaseUrl,
          fetchImpl: deps.fetchImpl,
        });
        result = await client.testConnection();
      }
    }
    return res.json(result);
  });

  app.post("/api/im/webhooks/feishu", captureRawJsonBody, async (req: Request, res: Response) => {
    const workspaceId = resolveWorkspaceId(req);
    const config = bridge.getPublicChannelConfig(workspaceId, "feishu");
    const secrets = bridge.getChannelSecrets(workspaceId, "feishu");
    const body = req.body;

    if (!isPlainObject(body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "Feishu webhook body must be a JSON object.",
      });
    }

    const signature = req.header("x-lark-signature")?.trim() || "";
    const timestamp = req.header("x-lark-request-timestamp")?.trim() || "";
    const nonce = req.header("x-lark-request-nonce")?.trim() || "";
    const hasEncryptedEnvelope = typeof body.encrypt === "string" && body.encrypt.trim().length > 0;

    if (signature) {
      if (!secrets.encrypt_key) {
        return res.status(401).json({
          code: "invalid_signature",
          message: "Feishu encrypt key is not configured to verify webhook signatures.",
        });
      }
      const rawBody = extractRawBodyString(req);
      const valid = verifyFeishuSignature({
        timestamp,
        nonce,
        encryptKey: secrets.encrypt_key,
        rawBody,
        signature,
      });
      if (!valid) {
        return res.status(401).json({
          code: "invalid_signature",
          message: "Feishu webhook signature verification failed.",
        });
      }
    } else if (secrets.encrypt_key && !hasEncryptedEnvelope) {
      return res.status(401).json({
        code: "signature_required",
        message: "Feishu webhook signature or encrypted payload is required.",
      });
    }

    let parsed;
    try {
      parsed = parseFeishuWebhookEvent(body, {
        encryptKey: secrets.encrypt_key,
        verificationToken: secrets.verification_token,
      });
    } catch {
      return res.status(401).json({
        code: "invalid_payload",
        message: "Failed to decrypt or parse Feishu webhook payload.",
      });
    }

    if (parsed.kind === "invalid_token") {
      return res.status(401).json({
        code: "invalid_token",
        message: parsed.error,
      });
    }

    if (parsed.kind === "challenge") {
      return res.json({ challenge: parsed.challenge });
    }

    if (!config.enabled) {
      return res.json({ ok: true, ignored: true, reason: "channel_disabled" });
    }

    if (parsed.kind === "message") {
      const reply = await bridge.handleInboundMessage({
        ...parsed.message,
        workspace_id: workspaceId,
      });
      await dispatchOutboundIfConfigured({
        platform: "feishu",
        workspace_id: workspaceId,
        external_user_id: parsed.message.external_user_id,
        chat_id: parsed.message.chat_id,
        reply,
      });
      return res.json({ ok: true, reply });
    }

    if (parsed.kind === "approval_action") {
      const reply = await bridge.handleApprovalAction({
        ...parsed.action,
        workspace_id: workspaceId,
      });
      return res.json({
        ok: reply.ok,
        reply,
        toast: {
          type: reply.ok ? "success" : "error",
          content: reply.text,
        },
      });
    }

    return res.json({ ok: true, ignored: true });
  });

  app.get("/api/im/webhooks/wecom", (req: Request, res: Response) => {
    const workspaceId = resolveWorkspaceId(req);
    const config = bridge.getPublicChannelConfig(workspaceId, "wecom");
    const secrets = bridge.getChannelSecrets(workspaceId, "wecom");
    const signature = queryParam(req, "msg_signature").trim();
    const timestamp = queryParam(req, "timestamp").trim();
    const nonce = queryParam(req, "nonce").trim();
    const echostr = queryParam(req, "echostr").trim();

    if (!secrets.verification_token || !secrets.encrypt_key) {
      return res.status(400).json({
        code: "wecom_not_configured",
        message: "WeCom callback token and EncodingAESKey must be configured first.",
      });
    }
    if (!signature || !timestamp || !nonce || !echostr) {
      return res.status(400).json({
        code: "invalid_request",
        message: "Missing required WeCom verification query parameters.",
      });
    }
    const valid = verifyWeComSignature({
      token: secrets.verification_token,
      timestamp,
      nonce,
      encrypt: echostr,
      signature,
    });
    if (!valid) {
      return res.status(401).json({
        code: "invalid_signature",
        message: "WeCom callback signature verification failed.",
      });
    }
    try {
      const decrypted = decryptWeComMessage(
        secrets.encrypt_key,
        echostr,
        config.corp_id || undefined,
      );
      res.setHeader("content-type", "text/plain; charset=utf-8");
      return res.status(200).send(decrypted.message);
    } catch {
      return res.status(401).json({
        code: "invalid_payload",
        message: "Failed to decrypt WeCom verification challenge.",
      });
    }
  });

  const wecomXmlParser = express.text({
    type: ["text/xml", "application/xml", "text/plain", "*/xml"],
    limit: "4mb",
  });

  app.post("/api/im/webhooks/wecom", wecomXmlParser, async (req: Request, res: Response) => {
    const workspaceId = resolveWorkspaceId(req);
    const config = bridge.getPublicChannelConfig(workspaceId, "wecom");
    const secrets = bridge.getChannelSecrets(workspaceId, "wecom");

    const rawXml = typeof req.body === "string"
      ? req.body
      : Buffer.isBuffer(req.body)
        ? req.body.toString("utf8")
        : isPlainObject(req.body) && typeof req.body.xml === "string"
          ? req.body.xml
          : "";
    if (!rawXml.trim()) {
      return res.status(400).json({
        code: "invalid_request",
        message: "WeCom webhook requires an XML body.",
      });
    }

    const outer = parseWeComXmlMessage(rawXml);
    const signature = queryParam(req, "msg_signature").trim();
    const timestamp = queryParam(req, "timestamp").trim();
    const nonce = queryParam(req, "nonce").trim();

    let innerXml = rawXml;
    if (outer.Encrypt || secrets.encrypt_key) {
      if (!outer.Encrypt || !secrets.encrypt_key || !secrets.verification_token) {
        return res.status(401).json({
          code: "invalid_payload",
          message: "WeCom encrypted callback requires configured token, EncodingAESKey, and Encrypt payload.",
        });
      }
      const valid = verifyWeComSignature({
        token: secrets.verification_token,
        timestamp,
        nonce,
        encrypt: outer.Encrypt,
        signature,
      });
      if (!valid) {
        return res.status(401).json({
          code: "invalid_signature",
          message: "WeCom webhook signature verification failed.",
        });
      }
      try {
        const decrypted = decryptWeComMessage(
          secrets.encrypt_key,
          outer.Encrypt,
          config.corp_id || undefined,
        );
        innerXml = decrypted.message;
      } catch {
        return res.status(401).json({
          code: "invalid_payload",
          message: "Failed to decrypt WeCom webhook XML payload.",
        });
      }
    } else if (secrets.verification_token) {
      const valid = verifyWeComSignature({
        token: secrets.verification_token,
        timestamp,
        nonce,
        encrypt: "",
        signature,
      });
      if (!valid) {
        return res.status(401).json({
          code: "invalid_signature",
          message: "WeCom webhook signature verification failed.",
        });
      }
    }

    if (!config.enabled) {
      return res.json({ ok: true, ignored: true, reason: "channel_disabled" });
    }

    const event = parseWeComInboundEvent(innerXml);
    if (event.kind === "message") {
      const reply = await bridge.handleInboundMessage({
        ...event.message,
        workspace_id: workspaceId,
      });
      await dispatchOutboundIfConfigured({
        platform: "wecom",
        workspace_id: workspaceId,
        external_user_id: event.message.external_user_id,
        reply,
      });
      return res.json({ ok: true, reply });
    }

    if (event.kind === "approval_action") {
      const reply = await bridge.handleApprovalAction({
        ...event.action,
        workspace_id: workspaceId,
      });
      await dispatchOutboundIfConfigured({
        platform: "wecom",
        workspace_id: workspaceId,
        external_user_id: event.action.external_user_id,
        reply,
      });
      return res.json({ ok: reply.ok, reply });
    }

    return res.json({ ok: true, ignored: true });
  });
}
