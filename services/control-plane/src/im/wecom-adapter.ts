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

const DEFAULT_WECOM_BASE_URL = "https://qyapi.weixin.qq.com/cgi-bin";
const WECOM_PKCS7_BLOCK_SIZE = 32;

export interface WeComSignatureInput {
  token: string;
  timestamp: string;
  nonce: string;
  encrypt: string;
}

export interface WeComXmlMessage {
  ToUserName?: string;
  FromUserName?: string;
  CreateTime?: string;
  MsgType?: string;
  Content?: string;
  MsgId?: string;
  AgentID?: string;
  Event?: string;
  EventKey?: string;
  TaskId?: string;
  Encrypt?: string;
  ResponseCode?: string;
}

export type WeComParsedInboundEvent =
  | { kind: "message"; message: ImInboundMessage }
  | { kind: "approval_action"; action: ImApprovalAction }
  | { kind: "ignored"; msg_type?: string; event?: string };

export interface WeComApprovalCardPayload {
  msgtype: "template_card";
  template_card: {
    card_type: "button_interaction";
    main_title: { title: string; desc?: string };
    sub_title_text: string;
    horizontal_content_list?: Array<{ keyname: string; value: string }>;
    task_id: string;
    button_list: Array<{ text: string; style: number; key: string }>;
  };
}

export interface WeComMarkdownPayload {
  msgtype: "markdown";
  markdown: { content: string };
}

export interface WeComTextPayload {
  msgtype: "text";
  text: { content: string };
}

export type WeComOutboundMessagePayload =
  | WeComApprovalCardPayload
  | WeComMarkdownPayload
  | WeComTextPayload;

export interface WeComApiClientOptions {
  corpId: string;
  appSecret: string;
  agentId?: string;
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

function decodeWeComAesKey(encodingAesKey: string): Buffer {
  const trimmed = encodingAesKey.trim();
  if (!trimmed) {
    throw new Error("WeCom EncodingAESKey is required.");
  }
  const aesKey = Buffer.from(`${trimmed}=`, "base64");
  if (aesKey.length !== 32) {
    throw new Error("WeCom EncodingAESKey must decode to 32 bytes.");
  }
  return aesKey;
}

function decodeXmlEntities(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", "\"")
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function extractXmlTagValue(xml: string, tagName: string): string | undefined {
  const cdataRegex = new RegExp(
    `<${tagName}>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</${tagName}>`,
    "u",
  );
  const cdataMatch = cdataRegex.exec(xml);
  if (cdataMatch) return cdataMatch[1];

  const plainRegex = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, "u");
  const plainMatch = plainRegex.exec(xml);
  if (plainMatch) return decodeXmlEntities(plainMatch[1].trim());
  return undefined;
}

export function computeWeComSignature(input: WeComSignatureInput): string {
  const sorted = [input.token, input.timestamp, input.nonce, input.encrypt].sort();
  return crypto.createHash("sha1").update(sorted.join(""), "utf8").digest("hex");
}

export function verifyWeComSignature(input: WeComSignatureInput & { signature: string }): boolean {
  if (!input.token || !input.timestamp || !input.nonce || !input.signature) {
    return false;
  }
  const expected = computeWeComSignature({
    token: input.token,
    timestamp: input.timestamp,
    nonce: input.nonce,
    encrypt: input.encrypt,
  });
  return timingSafeStringEqual(expected, input.signature.trim().toLowerCase());
}

export function encryptWeComMessage(
  encodingAesKey: string,
  plaintext: string,
  receiveId: string,
  randomPrefix?: Buffer,
): string {
  const aesKey = decodeWeComAesKey(encodingAesKey);
  const iv = aesKey.subarray(0, 16);
  const random16 = randomPrefix ?? crypto.randomBytes(16);
  if (random16.length !== 16) {
    throw new Error("WeCom random prefix must be 16 bytes.");
  }
  const messageBuf = Buffer.from(plaintext, "utf8");
  const lengthBuf = Buffer.alloc(4);
  lengthBuf.writeUInt32BE(messageBuf.length, 0);
  const receiveBuf = Buffer.from(receiveId, "utf8");
  const raw = Buffer.concat([random16, lengthBuf, messageBuf, receiveBuf]);

  const padLen = WECOM_PKCS7_BLOCK_SIZE - (raw.length % WECOM_PKCS7_BLOCK_SIZE);
  const padding = Buffer.alloc(padLen, padLen);
  const padded = Buffer.concat([raw, padding]);

  const cipher = crypto.createCipheriv("aes-256-cbc", aesKey, iv);
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);
  return encrypted.toString("base64");
}

export function decryptWeComMessage(
  encodingAesKey: string,
  encryptedBase64: string,
  expectedReceiveId?: string,
): { message: string; receiveId: string } {
  const aesKey = decodeWeComAesKey(encodingAesKey);
  const iv = aesKey.subarray(0, 16);
  const ciphertext = Buffer.from(encryptedBase64.trim(), "base64");
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new Error("Invalid WeCom ciphertext length.");
  }

  let decrypted: Buffer;
  try {
    const decipher = crypto.createDecipheriv("aes-256-cbc", aesKey, iv);
    decipher.setAutoPadding(false);
    decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error("Failed to decrypt WeCom message.");
  }

  if (decrypted.length < WECOM_PKCS7_BLOCK_SIZE) {
    throw new Error("Decrypted WeCom payload is too short.");
  }
  const pad = decrypted[decrypted.length - 1];
  if (pad < 1 || pad > WECOM_PKCS7_BLOCK_SIZE || pad > decrypted.length) {
    throw new Error("Invalid WeCom PKCS#7 padding.");
  }
  for (let i = decrypted.length - pad; i < decrypted.length; i += 1) {
    if (decrypted[i] !== pad) {
      throw new Error("Invalid WeCom PKCS#7 padding bytes.");
    }
  }

  const unpadded = decrypted.subarray(0, decrypted.length - pad);
  if (unpadded.length < 20) {
    throw new Error("Decrypted WeCom message header is truncated.");
  }
  const msgLength = unpadded.readUInt32BE(16);
  if (20 + msgLength > unpadded.length) {
    throw new Error("Decrypted WeCom message length exceeds payload bounds.");
  }

  const message = unpadded.subarray(20, 20 + msgLength).toString("utf8");
  const receiveId = unpadded.subarray(20 + msgLength).toString("utf8");
  if (expectedReceiveId && expectedReceiveId.trim().length > 0 && receiveId !== expectedReceiveId.trim()) {
    throw new Error("WeCom receiveId verification failed.");
  }
  return { message, receiveId };
}

export function parseWeComXmlMessage(xml: string): WeComXmlMessage {
  const result: WeComXmlMessage = {};
  const tags: Array<keyof WeComXmlMessage> = [
    "ToUserName",
    "FromUserName",
    "CreateTime",
    "MsgType",
    "Content",
    "MsgId",
    "AgentID",
    "Event",
    "EventKey",
    "TaskId",
    "Encrypt",
    "ResponseCode",
  ];
  for (const tag of tags) {
    const value = extractXmlTagValue(xml, tag);
    if (value !== undefined) {
      result[tag] = value;
    }
  }
  return result;
}

function parseApprovalEventKey(eventKey: string): { decision: ImApprovalDecision; approvalId: string } | null {
  const match = /^(approve|allow|reject|deny)[:_](.+)$/iu.exec(eventKey.trim());
  if (!match) return null;
  const rawDecision = match[1].toLowerCase();
  const approvalId = match[2].trim();
  if (!approvalId) return null;
  return {
    decision: rawDecision === "approve" || rawDecision === "allow" ? "approve" : "reject",
    approvalId,
  };
}

export function parseWeComInboundEvent(xmlOrParsed: string | WeComXmlMessage): WeComParsedInboundEvent {
  const parsed = typeof xmlOrParsed === "string" ? parseWeComXmlMessage(xmlOrParsed) : xmlOrParsed;
  const msgType = (parsed.MsgType || "").trim().toLowerCase();
  const fromUser = (parsed.FromUserName || "").trim();

  if (msgType === "text" && fromUser) {
    const messageId = (parsed.MsgId || "").trim()
      || `wecom_${parsed.CreateTime || Date.now()}_${fromUser}`;
    return {
      kind: "message",
      message: {
        platform: "wecom",
        message_id: messageId,
        external_user_id: fromUser,
        text: (parsed.Content || "").trim(),
        raw_event_type: "text",
      },
    };
  }

  if (msgType === "event" && fromUser) {
    const event = (parsed.Event || "").trim().toLowerCase();
    const eventKey = (parsed.EventKey || "").trim();
    if ((event === "template_card_event" || event === "click") && eventKey) {
      const parsedKey = parseApprovalEventKey(eventKey);
      if (parsedKey) {
        const actionId = parsed.TaskId
          ? `${parsed.TaskId}:${parsedKey.decision}`
          : `${parsed.CreateTime || ""}:${fromUser}:${eventKey}`;
        return {
          kind: "approval_action",
          action: {
            platform: "wecom",
            action_id: actionId,
            approval_id: parsedKey.approvalId,
            decision: parsedKey.decision,
            external_user_id: fromUser,
            message_id: parsed.MsgId || undefined,
          },
        };
      }
    }
    return { kind: "ignored", msg_type: msgType, event };
  }

  return { kind: "ignored", msg_type: msgType || undefined, event: parsed.Event };
}

export function buildWeComApprovalCard(payload: ImApprovalCardPayload): WeComApprovalCardPayload {
  const horizontal: Array<{ keyname: string; value: string }> = [];
  if (payload.tool_name) horizontal.push({ keyname: "Action", value: payload.tool_name });
  if (payload.risk_level) horizontal.push({ keyname: "Risk", value: payload.risk_level });
  if (payload.session_id) horizontal.push({ keyname: "Session", value: payload.session_id });
  horizontal.push({ keyname: "Approval ID", value: payload.approval_id });
  if (payload.details) {
    for (const [key, value] of Object.entries(payload.details)) {
      if (horizontal.length >= 6) break;
      horizontal.push({ keyname: key, value });
    }
  }

  return {
    msgtype: "template_card",
    template_card: {
      card_type: "button_interaction",
      main_title: {
        title: payload.title || "Approval Required",
        ...(payload.risk_level ? { desc: `Risk level: ${payload.risk_level}` } : {}),
      },
      sub_title_text: payload.summary,
      horizontal_content_list: horizontal,
      task_id: `approval_${payload.approval_id}`,
      button_list: [
        { text: "Approve", style: 1, key: `approve:${payload.approval_id}` },
        { text: "Reject", style: 3, key: `reject:${payload.approval_id}` },
      ],
    },
  };
}

export function buildWeComMarkdownMessage(text: string): WeComMarkdownPayload {
  return {
    msgtype: "markdown",
    markdown: { content: text },
  };
}

export function buildWeComDeliverableMarkdown(summary: ImDeliverableSummary): WeComMarkdownPayload {
  const lines: string[] = [
    `### ${summary.title || "Task Deliverable Summary"}`,
    `> Status: **${summary.status}**${summary.session_id ? ` | Session: \`${summary.session_id}\`` : ""}`,
    "",
    summary.summary,
  ];
  if (summary.deliverables && summary.deliverables.length > 0) {
    lines.push("", "**Deliverables:**");
    for (const item of summary.deliverables) {
      const meta = [item.kind, item.path].filter(Boolean).join(" · ");
      lines.push(`- **${item.name}**${meta ? ` (${meta})` : ""}${item.summary ? ` — ${item.summary}` : ""}`);
    }
  }
  return buildWeComMarkdownMessage(lines.join("\n"));
}

export class WeComApiClient {
  private readonly corpId: string;
  private readonly appSecret: string;
  private readonly agentId: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private cachedToken: { token: string; expiresAtMs: number } | null = null;

  constructor(options: WeComApiClientOptions) {
    this.corpId = options.corpId.trim();
    this.appSecret = options.appSecret.trim();
    this.agentId = (options.agentId || "").trim();
    this.baseUrl = (options.baseUrl || DEFAULT_WECOM_BASE_URL).replace(/\/+$/u, "");
    this.fetchImpl = options.fetchImpl || fetch;
    this.now = options.now || (() => Date.now());
  }

  private redactSecret(text: string): string {
    if (!this.appSecret) return text;
    const encoded = encodeURIComponent(this.appSecret);
    return text.replaceAll(this.appSecret, "[REDACTED]").replaceAll(encoded, "[REDACTED]");
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.cachedToken && this.cachedToken.expiresAtMs > this.now()) {
      return this.cachedToken.token;
    }
    if (!this.corpId || !this.appSecret) {
      throw new Error("WeCom Corp ID and App Secret are required.");
    }
    const url = `${this.baseUrl}/gettoken?corpid=${encodeURIComponent(this.corpId)}&corpsecret=${encodeURIComponent(this.appSecret)}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, { method: "GET" });
    } catch (error) {
      const message = error instanceof Error ? this.redactSecret(error.message) : "network error";
      throw new Error(`WeCom token request failed: ${message}`);
    }
    const parsed: unknown = await response.json().catch(() => null);
    if (!response.ok || !isPlainObject(parsed)) {
      throw new Error(`WeCom token request failed with HTTP ${response.status}.`);
    }
    const errcode = typeof parsed.errcode === "number" ? parsed.errcode : -1;
    const token = typeof parsed.access_token === "string" ? parsed.access_token : "";
    const expiresIn = typeof parsed.expires_in === "number" ? parsed.expires_in : 7200;
    if (errcode !== 0 || !token) {
      const errmsg = typeof parsed.errmsg === "string" ? this.redactSecret(parsed.errmsg) : "authentication rejected";
      throw new Error(`WeCom token error (errcode ${errcode}): ${errmsg}`);
    }
    const ttlMs = Math.max(30, expiresIn - 60) * 1000;
    this.cachedToken = {
      token,
      expiresAtMs: this.now() + ttlMs,
    };
    return token;
  }

  async sendMessage(input: {
    toUser: string;
    agentId?: string;
    payload: WeComOutboundMessagePayload;
  }): Promise<{ msgid?: string }> {
    const token = await this.getAccessToken();
    const rawAgentId = (input.agentId || this.agentId).trim();
    const numericAgentId = /^\d+$/u.test(rawAgentId) ? Number(rawAgentId) : rawAgentId;
    const response = await this.fetchImpl(
      `${this.baseUrl}/message/send?access_token=${encodeURIComponent(token)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          touser: input.toUser,
          agentid: numericAgentId,
          ...input.payload,
        }),
      },
    );
    const parsed: unknown = await response.json().catch(() => null);
    if (!response.ok || !isPlainObject(parsed) || parsed.errcode !== 0) {
      const errcode = isPlainObject(parsed) && typeof parsed.errcode === "number"
        ? parsed.errcode
        : response.status;
      throw new Error(`WeCom sendMessage failed (errcode ${errcode}).`);
    }
    return {
      msgid: typeof parsed.msgid === "string" ? parsed.msgid : undefined,
    };
  }

  async testConnection(): Promise<ImTestConnectionResult> {
    const checkedAt = new Date(this.now()).toISOString();
    try {
      await this.getAccessToken(true);
      return {
        ok: true,
        platform: "wecom",
        checked_at: checkedAt,
        message: "Connected to WeCom API and obtained an access token.",
      };
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : "WeCom connection test failed.";
      const safeMessage = this.redactSecret(rawMessage);
      return {
        ok: false,
        platform: "wecom",
        checked_at: checkedAt,
        code: "wecom_auth_failed",
        message: safeMessage,
      };
    }
  }
}
