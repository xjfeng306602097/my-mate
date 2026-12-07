export type ImPlatform = "feishu" | "wecom";

export const IM_PLATFORMS: readonly ImPlatform[] = ["feishu", "wecom"] as const;

export type ImSessionMode = "reuse" | "per_chat";

export type ImApprovalDecision = "approve" | "reject";

export function isImPlatform(value: unknown): value is ImPlatform {
  return value === "feishu" || value === "wecom";
}

export function isImSessionMode(value: unknown): value is ImSessionMode {
  return value === "reuse" || value === "per_chat";
}

/**
 * Public projection of an IM channel configuration.
 * Never includes secret strings (app_secret, verification_token, encrypt_key).
 */
export interface ImChannelConfig {
  platform: ImPlatform;
  enabled: boolean;
  workspace_id: string;
  app_id: string;
  has_app_secret: boolean;
  corp_id?: string;
  agent_id?: string;
  has_verification_token: boolean;
  has_encrypt_key: boolean;
  allowed_user_ids: string[];
  default_session_mode: ImSessionMode;
  updated_at: string;
}

/**
 * Write-only secret store persisted separately from public channel configuration.
 * For WeCom, encrypt_key stores EncodingAESKey and verification_token stores Callback Token.
 */
export interface ImChannelSecretStore {
  app_secret?: string;
  verification_token?: string;
  encrypt_key?: string;
}

export interface ImChannelConfigPatch {
  enabled?: boolean;
  app_id?: string;
  app_secret?: string | null;
  corp_id?: string;
  agent_id?: string;
  verification_token?: string | null;
  encrypt_key?: string | null;
  allowed_user_ids?: string[];
  default_session_mode?: ImSessionMode;
}

export interface ImPairingCode {
  code: string;
  platform: ImPlatform;
  workspace_id: string;
  expires_at: string;
  created_at: string;
}

export interface ImUserBinding {
  binding_id: string;
  platform: ImPlatform;
  workspace_id: string;
  external_user_id: string;
  display_name: string;
  chat_id?: string;
  active_session_id?: string;
  chat_sessions?: Record<string, string>;
  paired_at: string;
  last_seen_at: string;
}

export interface ImChannelStatus {
  config: ImChannelConfig;
  bindings: ImUserBinding[];
  active_pairing_codes: number;
}

export interface ImInboundMessage {
  platform: ImPlatform;
  workspace_id?: string;
  message_id: string;
  external_user_id: string;
  display_name?: string;
  chat_id?: string;
  chat_type?: "direct" | "group";
  text: string;
  received_at?: string;
  raw_event_type?: string;
}

export interface ImApprovalAction {
  platform: ImPlatform;
  workspace_id?: string;
  action_id?: string;
  approval_id: string;
  decision: ImApprovalDecision;
  external_user_id: string;
  display_name?: string;
  chat_id?: string;
  message_id?: string;
  reason?: string;
}

export interface ImPendingApproval {
  approval_id: string;
  session_id?: string;
  title: string;
  tool_name?: string;
  risk_level?: string;
  summary?: string;
  created_at?: string;
}

export interface ImApprovalCardPayload {
  approval_id: string;
  session_id?: string;
  title: string;
  tool_name?: string;
  risk_level?: string;
  summary: string;
  details?: Record<string, string>;
  requested_at?: string;
}

export interface ImDeliverableItem {
  name: string;
  kind?: string;
  path?: string;
  summary?: string;
}

export interface ImDeliverableSummary {
  session_id?: string;
  title: string;
  status: "completed" | "waiting_approval" | "running" | "failed" | "stopped";
  summary: string;
  deliverables?: ImDeliverableItem[];
  completed_at?: string;
}

export interface ImOutboundReply {
  ok: boolean;
  kind:
    | "reply"
    | "command"
    | "paired"
    | "unauthorized"
    | "duplicate"
    | "approval_resolved"
    | "error";
  text: string;
  session_id?: string;
  approval_card?: ImApprovalCardPayload;
  deliverable_summary?: ImDeliverableSummary;
  command?: string;
  deduplicated?: boolean;
}

export interface ImSessionStatusSnapshot {
  session_id: string;
  title?: string;
  status: string;
  pending_approvals?: number;
  summary?: string;
  updated_at?: string;
}

export interface ImDispatchMessageResult {
  reply_text: string;
  session_id?: string;
  approval_card?: ImApprovalCardPayload;
  deliverable_summary?: ImDeliverableSummary;
}

export interface ImBridgeCallbacks {
  onDispatchMessage?: (input: {
    workspace_id: string;
    platform: ImPlatform;
    session_id: string;
    external_user_id: string;
    chat_id?: string;
    text: string;
    message_id: string;
  }) => Promise<ImDispatchMessageResult>;
  onListApprovals?: (input: {
    workspace_id: string;
    session_id?: string;
    external_user_id: string;
  }) => Promise<ImPendingApproval[]>;
  onResolveApproval?: (input: {
    workspace_id: string;
    approval_id: string;
    decision: ImApprovalDecision;
    external_user_id: string;
    platform: ImPlatform;
    reason?: string;
  }) => Promise<{ ok: boolean; status?: string; message?: string }>;
  onStopSession?: (input: {
    workspace_id: string;
    session_id: string;
    external_user_id: string;
  }) => Promise<{ ok: boolean; message?: string }>;
  onCreateSession?: (input: {
    workspace_id: string;
    platform: ImPlatform;
    external_user_id: string;
    chat_id?: string;
    title?: string;
  }) => Promise<{ session_id: string; title?: string }>;
  onGetSessionStatus?: (input: {
    workspace_id: string;
    session_id: string;
    external_user_id: string;
  }) => Promise<ImSessionStatusSnapshot | null>;
}

export interface ImTestConnectionResult {
  ok: boolean;
  platform: ImPlatform;
  checked_at: string;
  message: string;
  code?: string;
}
