

import { CONVERSATION_TARGET_LANGUAGES, sanitizeGeneratedFileName, metadataStringList, completedRequestedArtifactNames, generatedFileMimeType } from '../conversation-artifact-naming.js';
import { publishVersionedConversationArtifact, listGeneratedArtifactVersions, conversationArtifactFamilyId } from '../conversation-artifact-sources.js';

import type { DeterministicConversationEvidence, ConversationFileDeliverableRequest, ParsedConversationFile, SpreadsheetCell, ParsedSpreadsheet } from '../conversation-artifact-types.js';

import { workspaceFilePublication, type VerifiedWorkspaceFile } from "../conversation-file-generation.js";

import { strToU8, zipSync } from "fflate";

import { SESSION_LIFECYCLE, isTerminalStatus } from "@my-mate/shared-types/domain-lifecycle";

import { type ArtifactWorkerResult } from "../artifact-worker-runner.js";

import { createSessionAttachment, listSessionAttachments, saveSessionAttachment } from "../session-attachment-store.js";

import { type ConversationProviderEvidence } from "../conversation-provider.js";

import { transitionTaskCheckpoint } from "../task-checkpoint-store.js";

import { saveSession } from "../session-store.js";

import { getSkillHost } from "../skill-host.js";

import type { SessionRecord, SessionMessageRecord } from "../types.js";
import { nowIso } from "../utils.js";

import { getSessionMetadataObject, syncSessionWorkingState } from "./session-state.js";
import { appendSessionMessage } from "./session-plan.js";

export function spreadsheetPreviewContent(spreadsheet: ParsedSpreadsheet): string {
  const escapeCell = (value: SpreadsheetCell) => String(value ?? "").replaceAll("\t", " ").replaceAll("\r", " ").replaceAll("\n", " ");
  return [spreadsheet.columns, ...spreadsheet.rows]
    .map((row) => row.map(escapeCell).join("\t"))
    .join("\n");
}

export function escapeSpreadsheetXml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function spreadsheetColumnName(index: number): string {
  let value = index + 1;
  let label = "";
  while (value > 0) {
    const remainder = (value - 1) % 26;
    label = String.fromCharCode(65 + remainder) + label;
    value = Math.floor((value - 1) / 26);
  }
  return label;
}

export function spreadsheetCellXml(value: SpreadsheetCell, row: number, column: number, style: number): string {
  const reference = `${spreadsheetColumnName(column)}${row}`;
  if (value === null) return `<c r="${reference}" s="${style}"/>`;
  if (typeof value === "number" && Number.isFinite(value)) {
    return `<c r="${reference}" s="${style}"><v>${value}</v></c>`;
  }
  if (typeof value === "boolean") {
    return `<c r="${reference}" s="${style}" t="b"><v>${value ? 1 : 0}</v></c>`;
  }
  return `<c r="${reference}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escapeSpreadsheetXml(value)}</t></is></c>`;
}

export async function buildSpreadsheetBinary(spreadsheet: ParsedSpreadsheet): Promise<Buffer> {
  const allRows: SpreadsheetCell[][] = [spreadsheet.columns, ...spreadsheet.rows];
  const rowXml = allRows.map((row, rowIndex) => {
    const excelRow = rowIndex + 1;
    const style = rowIndex === 0 ? 1 : rowIndex % 2 === 0 ? 3 : 2;
    return `<row r="${excelRow}">${row.map((value, columnIndex) => spreadsheetCellXml(value, excelRow, columnIndex, style)).join("")}</row>`;
  }).join("");
  const columnXml = spreadsheet.columns.map((column, index) => {
    const width = Math.min(48, Math.max(12, column.length + 4));
    return `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`;
  }).join("");
  const lastColumn = spreadsheetColumnName(spreadsheet.columns.length - 1);
  const lastRow = allRows.length;
  const createdAt = new Date().toISOString();
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>'),
    "_rels/.rels": strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>'),
    "docProps/app.xml": strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>My Mate Studio</Application></Properties>'),
    "docProps/core.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>My Mate Studio</dc:creator><cp:lastModifiedBy>My Mate Studio</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">${createdAt}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${createdAt}</dcterms:modified></cp:coreProperties>`),
    "xl/workbook.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${escapeSpreadsheetXml(spreadsheet.sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'),
    "xl/styles.xml": strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts><fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF2563EB"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFE4E7EC"/></left><right style="thin"><color rgb="FFE4E7EC"/></right><top style="thin"><color rgb="FFE4E7EC"/></top><bottom style="thin"><color rgb="FFE4E7EC"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'),
    "xl/worksheets/sheet1.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${columnXml}</cols><sheetData>${rowXml}</sheetData><autoFilter ref="A1:${lastColumn}${lastRow}"/><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>`),
  };
  return Buffer.from(zipSync(files, { level: 6 }));
}

export function updateConversationArtifactDeliveryState(input: {
  sessionId: string;
  session: SessionRecord;
  requestedNames?: string[];
  replaceRequestedNames?: boolean;
  completedNames?: string[];
  metadata?: Record<string, unknown>;
  deferSessionTerminalization?: boolean;
}): {
  requestedNames: string[];
  completedNames: string[];
  missingNames: string[];
  pendingReviewNames: string[];
  complete: boolean;
} {
  const existingRequested = [
    ...metadataStringList(input.session, "requested_artifact_names"),
    ...metadataStringList(input.session, "mission_requested_outputs"),
  ];
  const requestedNames = [...new Set([
    ...(input.replaceRequestedNames ? [] : existingRequested),
    ...(input.requestedNames || []).map((name) => name.trim()).filter(Boolean),
  ])];
  const completedNames = [...new Set([
    ...completedRequestedArtifactNames(input.sessionId, input.session, requestedNames),
    ...(input.completedNames || []).map((name) => name.trim()).filter(Boolean),
  ])].filter((name) => requestedNames.includes(name));
  const missingNames = requestedNames.filter((name) => !completedNames.includes(name));
  const pendingReviewNames = listSessionAttachments(input.sessionId)
    .filter((attachment) =>
      attachment.kind === "generated_output" &&
      attachment.metadata?.publication_status === "pending_review")
    .map((attachment) => attachment.name);
  const complete = requestedNames.length > 0 && missingNames.length === 0 && pendingReviewNames.length === 0;
  if (input.deferSessionTerminalization) {
    if (!isTerminalStatus(SESSION_LIFECYCLE, input.session.status)) input.session.status = "running";
  } else {
    input.session.status = complete ? "completed" : "waiting_human";
  }
  input.session.metadata = {
    ...getSessionMetadataObject(input.session),
    ...input.metadata,
    requested_artifact_names: requestedNames,
    mission_requested_outputs: requestedNames,
    completed_artifact_names: completedNames,
    missing_artifact_names: missingNames,
    pending_artifact_review_names: pendingReviewNames,
    pending_decision: complete
      ? input.metadata?.pending_decision || `Review or download ${requestedNames.join(", ")}.`
      : missingNames.length
        ? `Complete the remaining requested files: ${missingNames.join(", ")}.`
        : `Review and save the generated files from the Task or Inbox: ${pendingReviewNames.join(", ")}.`,
    latest_orchestrator_intent: complete
      ? requestedNames.length > 1 ? "deliver_files" : "deliver_file"
      : missingNames.length ? "deliver_files_incomplete" : "artifact_publication_review",
  };
  syncSessionWorkingState(input.sessionId, input.session);
  input.session.updated_at = nowIso();
  saveSession(input.session);
  return { requestedNames, completedNames, missingNames, pendingReviewNames, complete };
}

export function registerConversationArtifactRequests(
  sessionId: string,
  session: SessionRecord,
  requests: ConversationFileDeliverableRequest[],
  replaceRequestedNames = false,
): void {
  if (!requests.length) return;
  updateConversationArtifactDeliveryState({
    sessionId,
    session,
    requestedNames: requests.map((request) => request.outputName),
    replaceRequestedNames,
    // Existing versions satisfy historical delivery, but this turn still
    // needs to finish its own generation and publication decisions.
    deferSessionTerminalization: true,
  });
}

export function transitionArtifactDeliveryCheckpoint(input: {
  checkpoint: import("../types.js").TaskCheckpointRecord;
  session: SessionRecord;
  sourceAssistantMessageId: string;
  progressSummary: string;
  completedDetail: string;
  providerEvidence?: ConversationProviderEvidence;
}): import("../types.js").TaskCheckpointRecord {
  const missingNames = metadataStringList(input.session, "missing_artifact_names");
  const pendingReviewNames = metadataStringList(input.session, "pending_artifact_review_names");
  const complete = input.session.status === "completed" && missingNames.length === 0 && pendingReviewNames.length === 0;
  return transitionTaskCheckpoint(input.checkpoint, {
    status: complete ? "completed" : "waiting_human",
    reason: complete
      ? "turn_completed"
      : pendingReviewNames.length && !missingNames.length ? "waiting_approval" : "completion_contract_incomplete",
    detail: complete
      ? input.completedDetail
      : missingNames.length
        ? `The Task remains open because these requested files are missing: ${missingNames.join(", ")}.`
        : `The Task is waiting for confirmation before saving: ${pendingReviewNames.join(", ")}.`,
    sourceAssistantMessageId: input.sourceAssistantMessageId,
    progressSummary: input.progressSummary,
    nextAction: complete
      ? "Review the generated artifacts."
      : missingNames.length
        ? `Generate and verify the remaining files: ${missingNames.join(", ")}.`
        : "Review and save the generated files from the Task or Inbox.",
    providerEvidence: input.providerEvidence,
  });
}

export function satisfiedArtifactDeliveryContract(
  evidence: ConversationProviderEvidence,
): ConversationProviderEvidence["completion_contract"] {
  return {
    ...evidence.completion_contract,
    status: "satisfied",
    reason: "The requested file was generated, verified, persisted, and returned to the user.",
  };
}

export async function persistConversationFileDeliverable(input: {
  session: SessionRecord;
  sessionId: string;
  userText: string;
  request: ConversationFileDeliverableRequest;
  file: ParsedConversationFile;
  evidence: ConversationProviderEvidence;
  semanticRepairRounds: number;
}): Promise<SessionMessageRecord> {
  const requestedOutputName = sanitizeGeneratedFileName(input.request.outputName, input.request.outputName);
  const mimeType = generatedFileMimeType(requestedOutputName) || input.request.mimeType;
  const spreadsheet = input.request.outputFormat === "xlsx" ? input.file.spreadsheet : null;
  if (input.request.outputFormat === "xlsx" && !spreadsheet) {
    throw new Error("The Provider did not return valid spreadsheet rows.");
  }
  const binaryContent = spreadsheet ? await buildSpreadsheetBinary(spreadsheet) : null;
  const previewContent = spreadsheet ? spreadsheetPreviewContent(spreadsheet) : input.file.content;
  const artifactFamilyId = conversationArtifactFamilyId(
    input.sessionId,
    requestedOutputName,
    input.request,
  );
  const existingOutput = input.file.artifact_id ? listSessionAttachments(input.sessionId).find((attachment) => attachment.attachment_id === input.file.artifact_id && attachment.name === requestedOutputName && attachment.metadata?.generated_text_content === previewContent) : null;
  if (input.file.artifact_id && !existingOutput) throw new Error("The verified text artifact changed before delivery.");
  const publication = existingOutput
    ? { outputName: existingOutput.name, published: null, staged: null }
    : input.file.workspace
    ? workspaceFilePublication(input.session, input.file as VerifiedWorkspaceFile)
    : publishVersionedConversationArtifact({
    sessionId: input.sessionId,
    session: input.session,
    requestedName: requestedOutputName,
    content: binaryContent || Buffer.from(previewContent, "utf8"),
  });
  const { outputName, published, staged } = publication;
  const output = existingOutput || createSessionAttachment({
    sessionId: input.sessionId,
    request: {
      name: outputName,
      storage_uri: `session-output://${input.sessionId}/${encodeURIComponent(outputName)}`,
      mime_type: mimeType,
      size_bytes: binaryContent?.byteLength || Buffer.byteLength(previewContent, "utf8"),
      kind: "generated_output",
      summary: input.request.sourceName
        ? `Generated from ${input.request.sourceName}.`
        : "Generated from the conversation request.",
      metadata: {
        source: "conversation_generated_output",
        artifact_family_id: artifactFamilyId,
        source_attachment_id: input.request.sourceAttachmentId || null,
        source_name: input.request.sourceName || null,
        source_selection_source: input.request.sourceSelectionSource,
        source_selection_confidence: input.request.sourceSelectionConfidence,
        source_selection_reason: input.request.sourceSelectionReason,
        operation: input.request.operation,
        target_language: input.request.targetLanguage,
        target_language_code:
          CONVERSATION_TARGET_LANGUAGES.find((language) => language.label === input.request.targetLanguage)?.code || null,
        generated_text_content: previewContent,
        generated_binary_content_base64: binaryContent?.toString("base64") || null,
        generated_spreadsheet_preview_json: spreadsheet ? JSON.stringify(spreadsheet) : null,
        encoding: binaryContent ? "base64" : "utf-8",
        publication_status: published ? "published" : staged ? "pending_review" : "unpublished",
        published_relative_path: published?.published_relative_path || null,
        pending_relative_path: staged?.pending_relative_path || null,
        pending_change_set_id: staged?.change_set_id || null,
      },
    },
  });
  output.storage_uri = `/api/sessions/${encodeURIComponent(input.sessionId)}/artifacts/${encodeURIComponent(output.attachment_id)}/download`;
  saveSessionAttachment(output);
  const outputVersion = listGeneratedArtifactVersions(input.sessionId, output).length;

  const usesChinese = /[\u3400-\u9fff]/u.test(input.userText);
  const assistantText = usesChinese
    ? staged
      ? `完整文件已经生成并通过校验：[下载 ${outputName}](${output.storage_uri})。文件尚未写入工作目录，可直接在当前任务或 Inbox 中确认保存到 ${staged.pending_relative_path}。`
      : `完整文件已经生成：[下载 ${outputName}](${output.storage_uri})`
    : staged
      ? `The complete file is generated and verified: [Download ${outputName}](${output.storage_uri}). It has not been written to the Workspace; review it from this Task or Inbox to save it to ${staged.pending_relative_path}.`
      : `The complete file is ready: [Download ${outputName}](${output.storage_uri})`;
  const assistantMessage = appendSessionMessage({
    sessionId: input.sessionId,
    role: "orchestrator",
    kind: "text",
    content: {
      text: assistantText,
      ...input.evidence,
      completion_contract: satisfiedArtifactDeliveryContract(input.evidence),
      semantic_continuation_rounds: input.semanticRepairRounds,
      deliverable_status: "returned",
    },
  });
  appendSessionMessage({
    sessionId: input.sessionId,
    role: "system",
    kind: "goal_update_card",
    content: {
      working_goal: input.session.current_goal,
      constraints_summary: input.session.metadata?.constraints_summary || null,
      open_questions: [],
    },
  });
  appendSessionMessage({
    sessionId: input.sessionId,
    role: "system",
    kind: "decision_card",
    content: {
      pending_decision: staged
        ? `Review and save ${outputName} to the Task Workspace.`
        : `Review or download ${outputName}.`,
      latest_orchestrator_intent: staged ? "artifact_publication_review" : "deliver_file",
    },
  });
  const artifactMessage = appendSessionMessage({
    sessionId: input.sessionId,
    role: "system",
    kind: "artifact_card",
    content: {
      artifact_id: output.attachment_id,
      name: output.name,
      type: "conversation_generated_file",
      storage_uri: output.storage_uri,
      mime_type: output.mime_type,
      size_bytes: output.size_bytes,
      summary: output.summary,
      source_attachment_id: input.request.sourceAttachmentId,
      source_selection_source: input.request.sourceSelectionSource,
      source_selection_confidence: input.request.sourceSelectionConfidence,
      artifact_family_id: artifactFamilyId,
      version: outputVersion,
      has_previous_version: outputVersion > 1,
      publication_status: published ? "published" : staged ? "pending_review" : "unpublished",
      published_relative_path: published?.published_relative_path || null,
      pending_relative_path: staged?.pending_relative_path || null,
      pending_change_set_id: staged?.change_set_id || null,
      created_at: output.created_at,
    },
  });

  const deliveryState = updateConversationArtifactDeliveryState({
    sessionId: input.sessionId,
    session: input.session,
    requestedNames: [input.request.outputName],
    completedNames: [input.request.outputName],
    metadata: {
      open_questions: [],
      pending_decision: staged
        ? `Review and save ${outputName} to the Task Workspace.`
        : `Review or download ${outputName}.`,
      latest_generated_artifact_message_id: artifactMessage.message_id,
      latest_generated_artifact_id: output.attachment_id,
      latest_workspace_change_set_id: staged?.change_set_id,
      latest_workspace_change_set_status: staged ? "pending" : undefined,
    },
  });
  const workspaceState = getSessionMetadataObject(input.session).workspace_state as Record<string, unknown>;
  appendSessionMessage({
    sessionId: input.sessionId,
    role: "orchestrator",
    kind: "orchestrator_turn",
    content: {
      intent: deliveryState.complete
        ? "deliver_file"
        : deliveryState.pendingReviewNames.length ? "artifact_publication_review" : "deliver_files_incomplete",
      summary: `Generated ${outputName} from ${input.request.sourceName}.`,
      narrative_reply: assistantText,
      user_text: input.userText,
      user_read: `You requested a generated file based on ${input.request.sourceName}.`,
      workspace_impact: staged
        ? `The file is downloadable now and staged for review from the Task or Inbox before writing to ${staged.pending_relative_path}.`
        : "The requested file is persisted as a downloadable Session artifact.",
      next_action_label: deliveryState.complete
        ? "Review output"
        : deliveryState.pendingReviewNames.length ? "Review generated files" : "Complete remaining files",
      next_action_detail: deliveryState.complete
        ? `Download or review ${outputName}.`
        : deliveryState.pendingReviewNames.length
          ? `Review and save ${deliveryState.pendingReviewNames.join(", ")} to the Task Workspace.`
          : `Still required: ${deliveryState.missingNames.join(", ")}.`,
      generated_outputs: [outputName],
      workspace_stage: typeof workspaceState.stage === "string" ? workspaceState.stage : "execution",
      auto_transition: deliveryState.complete
        ? "deliver_file"
        : deliveryState.pendingReviewNames.length ? "artifact_publication_review" : "deliver_files_incomplete",
    },
  });
  appendSessionMessage({
    sessionId: input.sessionId,
    role: "system",
    kind: "workspace_snapshot_card",
    content: workspaceState,
  });
  input.session.updated_at = nowIso();
  input.session.last_orchestrator_message_id = assistantMessage.message_id;
  saveSession(input.session);
  getSkillHost().verifyInvocations(
    input.session,
    input.evidence.active_skills.map((item) => item.invocation_id),
    "passed",
  );
  return assistantMessage;
}

export async function persistConversationArtifactWorkerDeliverable(input: {
  session: SessionRecord;
  sessionId: string;
  userText: string;
  request: ConversationFileDeliverableRequest;
  result: ArtifactWorkerResult;
  actionId: string;
  evidence: ConversationProviderEvidence | DeterministicConversationEvidence;
  semanticRepairRounds: number;
  deferSessionTerminalization?: boolean;
}): Promise<{ assistantMessage: SessionMessageRecord; artifactId: string }> {
  const requestedOutputName = sanitizeGeneratedFileName(input.result.outputName, input.request.outputName);
  const artifactFamilyId = conversationArtifactFamilyId(
    input.sessionId,
    requestedOutputName,
    input.request,
  );
  const publication = publishVersionedConversationArtifact({
    sessionId: input.sessionId,
    session: input.session,
    requestedName: requestedOutputName,
    content: input.result.content,
  });
  const { outputName, published, staged } = publication;
  const output = createSessionAttachment({
    sessionId: input.sessionId,
    request: {
      name: outputName,
      storage_uri: `session-output://${input.sessionId}/${encodeURIComponent(outputName)}`,
      mime_type: input.result.mimeType || input.request.mimeType,
      size_bytes: input.result.content.byteLength,
      kind: "generated_output",
      summary: input.request.sourceName
        ? `Generated by the sandboxed Artifact Worker from ${input.request.sourceName}.`
        : "Generated by the sandboxed Artifact Worker from the conversation request.",
      metadata: {
        source: "conversation_generated_output",
        artifact_family_id: artifactFamilyId,
        source_attachment_id: input.request.sourceAttachmentId || null,
        source_name: input.request.sourceName || null,
        source_selection_source: input.request.sourceSelectionSource,
        source_selection_confidence: input.request.sourceSelectionConfidence,
        source_selection_reason: input.request.sourceSelectionReason,
        operation: input.request.operation,
        target_language: input.request.targetLanguage,
        target_language_code:
          CONVERSATION_TARGET_LANGUAGES.find((language) => language.label === input.request.targetLanguage)?.code || null,
        generated_text_content: input.result.extractedText,
        generated_binary_content_base64: input.result.content.toString("base64"),
        generated_preview_pdf_base64: input.result.previewPdf?.toString("base64") || null,
        generated_artifact_sha256: input.result.sha256,
        artifact_worker_action_id: input.actionId,
        artifact_worker_version: input.result.workerVersion,
        artifact_worker_validation: input.result.validation,
        encoding: "base64",
        publication_status: published ? "published" : staged ? "pending_review" : "unpublished",
        published_relative_path: published?.published_relative_path || null,
        pending_relative_path: staged?.pending_relative_path || null,
        pending_change_set_id: staged?.change_set_id || null,
      },
    },
  });
  output.storage_uri = `/api/sessions/${encodeURIComponent(input.sessionId)}/artifacts/${encodeURIComponent(output.attachment_id)}/download`;
  saveSessionAttachment(output);
  const outputVersion = listGeneratedArtifactVersions(input.sessionId, output).length;

  const usesChinese = /[\u3400-\u9fff]/u.test(input.userText);
  const assistantText = usesChinese
    ? staged
      ? `沙盒 Artifact Worker 已生成并验证完整文件：[下载 ${outputName}](${output.storage_uri})。文件尚未写入工作目录，可直接在当前任务或 Inbox 中确认保存到 ${staged.pending_relative_path}。`
      : `沙盒 Artifact Worker 已生成并验证完整文件：[下载 ${outputName}](${output.storage_uri})`
    : staged
      ? `The sandboxed Artifact Worker generated and verified the complete file: [Download ${outputName}](${output.storage_uri}). It has not been written to the Workspace; review it from this Task or Inbox to save it to ${staged.pending_relative_path}.`
      : `The sandboxed Artifact Worker generated and verified the complete file: [Download ${outputName}](${output.storage_uri})`;
  const assistantMessage = appendSessionMessage({
    sessionId: input.sessionId,
    role: "orchestrator",
    kind: "text",
    content: {
      text: assistantText,
      ...input.evidence,
      ...(input.evidence.response_source === "provider" ? {
        completion_contract: satisfiedArtifactDeliveryContract(input.evidence),
      } : {}),
      semantic_continuation_rounds: input.semanticRepairRounds,
      deliverable_status: "returned",
      artifact_worker_action_id: input.actionId,
      artifact_sha256: input.result.sha256,
    },
  });
  appendSessionMessage({
    sessionId: input.sessionId,
    role: "system",
    kind: "goal_update_card",
    content: {
      working_goal: input.session.current_goal,
      constraints_summary: input.session.metadata?.constraints_summary || null,
      open_questions: [],
    },
  });
  appendSessionMessage({
    sessionId: input.sessionId,
    role: "system",
    kind: "decision_card",
    content: {
      pending_decision: staged
        ? `Review and save ${outputName} to the Task Workspace.`
        : `Review or download ${outputName}.`,
      latest_orchestrator_intent: staged ? "artifact_publication_review" : "deliver_file",
    },
  });
  const artifactMessage = appendSessionMessage({
    sessionId: input.sessionId,
    role: "system",
    kind: "artifact_card",
    content: {
      artifact_id: output.attachment_id,
      name: output.name,
      type: "conversation_generated_file",
      storage_uri: output.storage_uri,
      mime_type: output.mime_type,
      size_bytes: output.size_bytes,
      summary: output.summary,
      source_attachment_id: input.request.sourceAttachmentId,
      source_selection_source: input.request.sourceSelectionSource,
      source_selection_confidence: input.request.sourceSelectionConfidence,
      artifact_worker_action_id: input.actionId,
      sha256: input.result.sha256,
      artifact_family_id: artifactFamilyId,
      version: outputVersion,
      has_previous_version: outputVersion > 1,
      publication_status: published ? "published" : staged ? "pending_review" : "unpublished",
      published_relative_path: published?.published_relative_path || null,
      pending_relative_path: staged?.pending_relative_path || null,
      pending_change_set_id: staged?.change_set_id || null,
      created_at: output.created_at,
    },
  });
  const deliveryState = updateConversationArtifactDeliveryState({
    sessionId: input.sessionId,
    session: input.session,
    requestedNames: [input.request.outputName],
    completedNames: [input.request.outputName],
    deferSessionTerminalization: input.deferSessionTerminalization,
    metadata: {
      open_questions: [],
      pending_decision: staged
        ? `Review and save ${outputName} to the Task Workspace.`
        : `Review or download ${outputName}.`,
      latest_generated_artifact_message_id: artifactMessage.message_id,
      latest_generated_artifact_id: output.attachment_id,
      requested_artifact_worker_status: "completed",
      latest_artifact_worker_action_id: input.actionId,
      latest_workspace_change_set_id: staged?.change_set_id,
      latest_workspace_change_set_status: staged ? "pending" : undefined,
    },
  });
  const workspaceState = getSessionMetadataObject(input.session).workspace_state as Record<string, unknown>;
  appendSessionMessage({
    sessionId: input.sessionId,
    role: "orchestrator",
    kind: "orchestrator_turn",
    content: {
      intent: deliveryState.complete
        ? "deliver_file"
        : deliveryState.pendingReviewNames.length ? "artifact_publication_review" : "deliver_files_incomplete",
      summary: `Generated and verified ${outputName} in the Artifact Worker.`,
      narrative_reply: assistantText,
      user_text: input.userText,
      user_read: input.request.sourceName
        ? `You requested a binary file based on ${input.request.sourceName}.`
        : "You requested a new binary file.",
      workspace_impact: staged
        ? `A verified binary file is downloadable now and staged for review from the Task or Inbox before writing to ${staged.pending_relative_path}.`
        : "A verified binary file and preview are persisted as a downloadable Session artifact.",
      next_action_label: deliveryState.complete
        ? "Review output"
        : deliveryState.pendingReviewNames.length ? "Review generated files" : "Complete remaining files",
      next_action_detail: deliveryState.complete
        ? `Preview or download ${outputName}.`
        : deliveryState.pendingReviewNames.length
          ? `Review and save ${deliveryState.pendingReviewNames.join(", ")} to the Task Workspace.`
          : `Still required: ${deliveryState.missingNames.join(", ")}.`,
      generated_outputs: [outputName],
      workspace_stage: typeof workspaceState.stage === "string" ? workspaceState.stage : "execution",
      auto_transition: deliveryState.complete
        ? "deliver_file"
        : deliveryState.pendingReviewNames.length ? "artifact_publication_review" : "deliver_files_incomplete",
    },
  });
  appendSessionMessage({
    sessionId: input.sessionId,
    role: "system",
    kind: "workspace_snapshot_card",
    content: workspaceState,
  });
  input.session.updated_at = nowIso();
  input.session.last_orchestrator_message_id = assistantMessage.message_id;
  saveSession(input.session);
  return { assistantMessage, artifactId: output.attachment_id };
}
