import { type VerifiedWorkspaceFile } from "./conversation-file-generation.js";

import { listSessionAttachments } from "./session-attachment-store.js";

import { type ConversationProviderEvidence } from "./conversation-provider.js";



export type DeterministicConversationEvidence = {
  response_source: "deterministic_fallback";
  fallback_reason: string;
  completion_contract?: ConversationProviderEvidence["completion_contract"];
  [key: string]: unknown;
};

export interface ConversationFileDeliverableRequest {
  operation: "translate" | "modify" | "transform";
  outputFormat: "text" | "xlsx" | "worker";
  sourceAttachmentId: string;
  sourceName: string;
  sourceContentLength: number;
  sourceSelectionSource: "explicit" | "latest_generated" | "named" | "language" | "single_candidate" | "model" | "none";
  sourceSelectionConfidence: number;
  sourceSelectionReason: string;
  outputName: string;
  mimeType: string;
  targetLanguage: string | null;
  userInstruction: string;
}

export type ConversationFileAttachment = ReturnType<typeof listSessionAttachments>[number];

export type ConversationFileDeliverableResolution =
  | { kind: "request"; request: ConversationFileDeliverableRequest }
  | {
      kind: "clarification";
      message: string;
      candidateArtifactIds: string[];
    };

export interface ParsedConversationFile {
  artifact_id?: string;
  workspace?: VerifiedWorkspaceFile["workspace"];
  name: string;
  content: string;
  spreadsheet: ParsedSpreadsheet | null;
}

export type SpreadsheetCell = string | number | boolean | null;

export interface ParsedSpreadsheet {
  sheetName: string;
  columns: string[];
  rows: SpreadsheetCell[][];
  sheets?: ParsedSpreadsheet[];
}
