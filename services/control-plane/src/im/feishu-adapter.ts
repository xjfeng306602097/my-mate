import crypto from "node:crypto";
import { isPlainObject } from "../utils.js";
import type {
  ImApprovalAction,
  ImApprovalCardPayload,
  ImApprovalDecision,
  ImDeliverableSummary,
  ImInboundMessage,
  ImTestConnectionResult,
} from "./im-types.js";

const DEFAULT_FEISHU_BASE_URL = "https://open.feishu.cn/open-apis";

export interface FeishuSignatureInput {
  timestamp: string;
  nonce: string;
  encryptKey: string;
  rawBody: string;
  signature: string;
}

export interface FeishuInteractiveCard {
  config: { wide_screen_mode: boolean };
  header: {
    template: string;
    title: { tag: "plain_text"; content: string };
  };
  elements: Array<Record<string, unknown>>;
}

export type FeishuParsedWebhookEvent =
  | { kind: "challenge"; challenge: string }
  | { kind: "message"; message: ImInboundMessage }
  | { kind: "approval_action"; action: ImApprovalAction }
  | { kind: "invalid_token"; error: string }
  | { kind: "ignored"; event_type?: string };

export interface FeishuParseOptions {
  encryptKey?: string;
  verificationToken?: string;
}

export interface FeishuApiClientOptions {
  appId: string;
  appSecret: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function timingSafeStringEqual(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.length !== rightBuf.length) return false;
  return crypto.timingSafeEqual(leftBuf, rightBuf);
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function stripFeishuMentions(text: string): string {
  return text.replace(/@_user_[A-Za-z0-9_-]+/gu, " ").replace(/\s+/gu, " ").trim();
}

export function computeFeishuSignature(input: Omit<FeishuSignatureInput, "signature">): string {
  return crypto
    .createHash("sha256")
    .update(`${input.timestamp}${input.nonce}${input.encryptKey}${input.rawBody}`, "utf8")
    .digest("hex");
}

export function verifyFeishuSignature(input: FeishuSignatureInput): boolean {
  if (
    !input.timestamp ||
    !input.nonce ||
    !input.encryptKey ||
    !input.signature
  ) {
    return false;
  }
  const expected = computeFeishuSignature({
    timestamp: input.timestamp,
    nonce: input.nonce,
    encryptKey: input.encryptKey,
    rawBody: input.rawBody,
  });
  return timingSafeStringEqual(expected, input.signature.trim().toLowerCase());
}

export function encryptFeishuPayload(
  encryptKey: string,
  plaintext: string | Record<string, unknown>,
  iv?: Buffer,
): string {
  if (!encryptKey) {
    throw new Error("Feishu encrypt key is required for encryption.");
  }
  const key = crypto.createHash("sha256").update(encryptKey, "utf8").digest();
  const resolvedIv = iv ?? crypto.randomBytes(16);
  if (resolvedIv.length !== 16) {
    throw new Error("Feishu AES-256-CBC IV must be 16 bytes.");
  }
  const text = typeof plaintext === "string" ? plaintext : JSON.stringify(plaintext);
  const cipher = crypto.createCipheriv("aes-256-cbc", key, resolvedIv);
  cipher.setAutoPadding(true);
  const encrypted = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([resolvedIv, encrypted]).toString("base64");
}

export function decryptFeishuPayload(
  encryptKey: string,
  encryptedBase64: string,
): Record<string, unknown> {
  if (!encryptKey) {
    throw new Error("Feishu encrypt key is not configured.");
  }
  const raw = Buffer.from(encryptedBase64, "base64");
  if (raw.length <= 16) {
    throw new Error("Encrypted Feishu payload is truncated.");
  }
  const key = crypto.createHash("sha256").update(encryptKey, "utf8").digest();
  const iv = raw.subarray(0, 16);
  const ciphertext = raw.subarray(16);
  let decryptedText = "";
  try {
    const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
    decipher.setAutoPadding(true);
    decryptedText = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Failed to decrypt Feishu webhook payload.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decryptedText) as unknown;
  } catch {
    throw new Error("Decrypted Feishu payload is not valid JSON.");
  }
  if (!isPlainObject(parsed)) {
    throw new Error("Decrypted Feishu payload must be a JSON object.");
  }
  return parsed;
}

function extractFeishuTextContent(rawContent: unknown): string {
  if (typeof rawContent !== "string") return "";
  try {
    const parsed: unknown = JSON.parse(rawContent);
    if (isPlainObject(parsed) && typeof parsed.text === "string") {
      return stripFeishuMentions(parsed.text);
    }
  } catch {
    // Fall back to raw text if content wasn't JSON-encoded.
  }
  return stripFeishuMentions(rawContent);
}

function parseDecision(value: unknown): ImApprovalDecision | null {
  if (value === "approve" || value === "allow") return "approve";
  if (value === "reject" || value === "deny") return "reject";
  return null;
}

export function parseFeishuWebhookEvent(
  body: unknown,
  options: FeishuParseOptions = {},
): FeishuParsedWebhookEvent {
  if (!isPlainObject(body)) {
    return { kind: "ignored" };
  }

  let payload: Record<string, unknown> = body;
  if (typeof body.encrypt === "string" && body.encrypt.trim().length > 0) {
    if (!options.encryptKey) {
      throw new Error("Encrypted Feishu event received without a configured encrypt key.");
    }
    payload = decryptFeishuPayload(options.encryptKey, body.encrypt.trim());
  }

  const header = isPlainObject(payload.header) ? payload.header : null;
  const incomingToken = readString(header?.token) || readString(payload.token);
  if (options.verificationToken && options.verificationToken.trim().length > 0) {
    if (!incomingToken || !timingSafeStringEqual(incomingToken, options.verificationToken.trim())) {
      return { kind: "invalid_token", error: "Feishu verification token mismatch." };
    }
  }

  if (payload.type === "url_verification" && typeof payload.challenge === "string") {
    return { kind: "challenge", challenge: payload.challenge };
  }

  const eventType = readString(header?.event_type) || readString(payload.type);
  const event = isPlainObject(payload.event) ? payload.event : null;

  if (eventType === "im.message.receive_v1" && event) {
    const sender = isPlainObject(event.sender) ? event.sender : null;
    const senderIdObj = isPlainObject(sender?.sender_id) ? sender.sender_id : null;
    const messageObj = isPlainObject(event.message) ? event.message : null;
    const externalUserId = readString(senderIdObj?.open_id)
      || readString(senderIdObj?.user_id)
      || readString(senderIdObj?.union_id);
    const messageId = readString(messageObj?.message_id) || readString(header?.event_id);
    const chatId = readString(messageObj?.chat_id) || undefined;
    const chatType = messageObj?.chat_type === "group" ? "group" : "direct";
    const text = extractFeishuTextContent(messageObj?.content);
    if (!externalUserId || !messageId) {
      return { kind: "ignored", event_type: eventType };
    }
    return {
      kind: "message",
      message: {
        platform: "feishu",
        message_id: messageId,
        external_user_id: externalUserId,
        chat_id: chatId,
        chat_type: chatType,
        text,
        raw_event_type: eventType,
      },
    };
  }

  // Handle Feishu card.action.trigger (v2 event schema and legacy v1 card callback schema).
  if (eventType === "card.action.trigger" && event) {
    const operator = isPlainObject(event.operator) ? event.operator : null;
    const actionObj = isPlainObject(event.action) ? event.action : null;
    const valueObj = isPlainObject(actionObj?.value) ? actionObj.value : null;
    const contextObj = isPlainObject(event.context) ? event.context : null;
    const approvalId = readString(valueObj?.approval_id);
    const decision = parseDecision(valueObj?.decision);
    const externalUserId = readString(operator?.open_id)
      || readString(operator?.user_id)
      || readString(operator?.union_id);
    if (approvalId && decision && externalUserId) {
      return {
        kind: "approval_action",
        action: {
          platform: "feishu",
          action_id: readString(header?.event_id) || undefined,
          approval_id: approvalId,
          decision,
          external_user_id: externalUserId,
          chat_id: readString(contextObj?.open_chat_id) || undefined,
          message_id: readString(contextObj?.open_message_id) || undefined,
          reason: readString(valueObj?.reason) || undefined,
        },
      };
    }
  }

  if (isPlainObject(payload.action) && isPlainObject(payload.action.value)) {
    const valueObj = payload.action.value;
    const approvalId = readString(valueObj.approval_id);
    const decision = parseDecision(valueObj.decision);
    const externalUserId = readString(payload.open_id) || readString(payload.user_id);
    if (approvalId && decision && externalUserId) {
      return {
        kind: "approval_action",
        action: {
          platform: "feishu",
          action_id: readString(payload.open_message_id)
            ? `${readString(payload.open_message_id)}:${approvalId}:${decision}`
            : undefined,
          approval_id: approvalId,
          decision,
          external_user_id: externalUserId,
          chat_id: readString(payload.open_chat_id) || undefined,
          message_id: readString(payload.open_message_id) || undefined,
          reason: readString(valueObj.reason) || undefined,
        },
      };
    }
  }

  return { kind: "ignored", event_type: eventType || undefined };
}

export function buildFeishuApprovalCard(payload: ImApprovalCardPayload): FeishuInteractiveCard {
  const risk = (payload.risk_level || "").toUpperCase();
  const headerTemplate = risk === "T3" || risk === "HIGH" || risk === "CRITICAL"
    ? "red"
    : risk === "T2" || risk === "MEDIUM"
      ? "orange"
      : "blue";

  const markdownLines: string[] = [];
  if (payload.tool_name) markdownLines.push(`**Action:** \`${payload.tool_name}\``);
  if (payload.risk_level) markdownLines.push(`**Risk:** ${payload.risk_level}`);
  if (payload.session_id) markdownLines.push(`**Session:** \`${payload.session_id}\``);
  markdownLines.push(`**Approval ID:** \`${payload.approval_id}\``);
  markdownLines.push("");
  markdownLines.push(payload.summary);

  if (payload.details) {
    const entries = Object.entries(payload.details);
    if (entries.length > 0) {
      markdownLines.push("");
      for (const [key, value] of entries) {
        markdownLines.push(`- **${key}:** ${value}`);
      }
    }
  }

  return {
    config: { wide_screen_mode: true },
    header: {
      template: headerTemplate,
      title: {
        tag: "plain_text",
        content: payload.title || "Approval Required",
      },
    },
    elements: [
      {
        tag: "markdown",
        content: markdownLines.join("\n"),
      },
      { tag: "hr" },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            type: "primary",
            text: { tag: "plain_text", content: "Approve" },
            value: {
              approval_id: payload.approval_id,
              decision: "approve",
              ...(payload.session_id ? { session_id: payload.session_id } : {}),
            },
          },
          {
            tag: "button",
            type: "danger",
            text: { tag: "plain_text", content: "Reject" },
            value: {
              approval_id: payload.approval_id,
              decision: "reject",
              ...(payload.session_id ? { session_id: payload.session_id } : {}),
            },
          },
        ],
      },
    ],
  };
}

export function buildFeishuDeliverableCard(summary: ImDeliverableSummary): FeishuInteractiveCard {
  const templateByStatus: Record<ImDeliverableSummary["status"], string> = {
    completed: "green",
    waiting_approval: "orange",
    running: "blue",
    failed: "red",
    stopped: "grey",
  };

  const lines: string[] = [summary.summary];
  if (summary.session_id) {
    lines.unshift(`**Session:** \`${summary.session_id}\` · **Status:** ${summary.status}`);
  } else {
    lines.unshift(`**Status:** ${summary.status}`);
  }
  if (summary.deliverables && summary.deliverables.length > 0) {
    lines.push("", "**Deliverables:**");
    for (const item of summary.deliverables) {
      const meta = [item.kind, item.path].filter(Boolean).join(" · ");
      lines.push(`- **${item.name}**${meta ? ` (${meta})` : ""}${item.summary ? ` — ${item.summary}` : ""}`);
    }
  }

  return {
    config: { wide_screen_mode: true },
    header: {
      template: templateByStatus[summary.status] || "blue",
      title: {
        tag: "plain_text",
        content: summary.title || "Task Deliverable Summary",
      },
    },
    elements: [
      {
        tag: "markdown",
        content: lines.join("\n"),
      },
    ],
  };
}

export class FeishuApiClient {
  private readonly appId: string;
  private readonly appSecret: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private cachedToken: { token: string; expiresAtMs: number } | null = null;

  constructor(options: FeishuApiClientOptions) {
    this.appId = options.appId.trim();
    this.appSecret = options.appSecret.trim();
    this.baseUrl = (options.baseUrl || DEFAULT_FEISHU_BASE_URL).replace(/\/+$/u, "");
    this.fetchImpl = options.fetchImpl || fetch;
    this.now = options.now || (() => Date.now());
  }

  async getTenantAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.cachedToken && this.cachedToken.expiresAtMs > this.now()) {
      return this.cachedToken.token;
    }
    if (!this.appId || !this.appSecret) {
      throw new Error("Feishu App ID and App Secret are required.");
    }
    const response = await this.fetchImpl(`${this.baseUrl}/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        app_id: this.appId,
        app_secret: this.appSecret,
      }),
    });
    const parsed: unknown = await response.json().catch(() => null);
    if (!response.ok || !isPlainObject(parsed)) {
      throw new Error(`Feishu token request failed with HTTP ${response.status}.`);
    }
    const code = typeof parsed.code === "number" ? parsed.code : -1;
    const token = typeof parsed.tenant_access_token === "string" ? parsed.tenant_access_token : "";
    const expireSeconds = typeof parsed.expire === "number" ? parsed.expire : 7200;
    if (code !== 0 || !token) {
      const msg = typeof parsed.msg === "string" ? parsed.msg : "authentication rejected";
      throw new Error(`Feishu token error (code ${code}): ${msg}`);
    }
    const ttlMs = Math.max(30, expireSeconds - 60) * 1000;
    this.cachedToken = {
      token,
      expiresAtMs: this.now() + ttlMs,
    };
    return token;
  }

  async sendTextMessage(input: {
    receiveId: string;
    receiveIdType?: "open_id" | "user_id" | "union_id" | "chat_id";
    text: string;
  }): Promise<{ message_id?: string }> {
    const token = await this.getTenantAccessToken();
    const receiveIdType = input.receiveIdType || "open_id";
    const response = await this.fetchImpl(
      `${this.baseUrl}/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          receive_id: input.receiveId,
          msg_type: "text",
          content: JSON.stringify({ text: input.text }),
        }),
      },
    );
    const parsed: unknown = await response.json().catch(() => null);
    if (!response.ok || !isPlainObject(parsed) || parsed.code !== 0) {
      const code = isPlainObject(parsed) && typeof parsed.code === "number" ? parsed.code : response.status;
      throw new Error(`Feishu sendTextMessage failed (code ${code}).`);
    }
    const data = isPlainObject(parsed.data) ? parsed.data : null;
    return {
      message_id: typeof data?.message_id === "string" ? data.message_id : undefined,
    };
  }

  async sendInteractiveCard(input: {
    receiveId: string;
    receiveIdType?: "open_id" | "user_id" | "union_id" | "chat_id";
    card: FeishuInteractiveCard;
  }): Promise<{ message_id?: string }> {
    const token = await this.getTenantAccessToken();
    const receiveIdType = input.receiveIdType || "open_id";
    const response = await this.fetchImpl(
      `${this.baseUrl}/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          receive_id: input.receiveId,
          msg_type: "interactive",
          content: JSON.stringify(input.card),
        }),
      },
    );
    const parsed: unknown = await response.json().catch(() => null);
    if (!response.ok || !isPlainObject(parsed) || parsed.code !== 0) {
      const code = isPlainObject(parsed) && typeof parsed.code === "number" ? parsed.code : response.status;
      throw new Error(`Feishu sendInteractiveCard failed (code ${code}).`);
    }
    const data = isPlainObject(parsed.data) ? parsed.data : null;
    return {
      message_id: typeof data?.message_id === "string" ? data.message_id : undefined,
    };
  }

  async updateInteractiveCard(input: {
    messageId: string;
    card: FeishuInteractiveCard;
  }): Promise<{ ok: boolean }> {
    const token = await this.getTenantAccessToken();
    const response = await this.fetchImpl(
      `${this.baseUrl}/im/v1/messages/${encodeURIComponent(input.messageId)}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json; charset=utf-8",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          content: JSON.stringify(input.card),
        }),
      },
    );
    const parsed: unknown = await response.json().catch(() => null);
    if (!response.ok || !isPlainObject(parsed) || parsed.code !== 0) {
      const code = isPlainObject(parsed) && typeof parsed.code === "number" ? parsed.code : response.status;
      throw new Error(`Feishu updateInteractiveCard failed (code ${code}).`);
    }
    return { ok: true };
  }

  async testConnection(): Promise<ImTestConnectionResult> {
    const checkedAt = new Date(this.now()).toISOString();
    try {
      await this.getTenantAccessToken(true);
      return {
        ok: true,
        platform: "feishu",
        checked_at: checkedAt,
        message: "Connected to Feishu Open API and obtained a tenant access token.",
      };
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : "Feishu connection test failed.";
      const safeMessage = this.appSecret ? rawMessage.replaceAll(this.appSecret, "[REDACTED]") : rawMessage;
      return {
        ok: false,
        platform: "feishu",
        checked_at: checkedAt,
        code: "feishu_auth_failed",
        message: safeMessage,
      };
    }
  }
}
