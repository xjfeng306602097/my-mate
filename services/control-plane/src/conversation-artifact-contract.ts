import path from "node:path";

import { listSessionAttachments } from "./session-attachment-store.js";
import { getConversationAction } from "./conversation-action-store.js";

import { type ConversationProviderEvidence } from "./conversation-provider.js";

import { isPlainObject } from "./utils.js";

import {
  SESSION_ARTIFACT_DOWNLOAD_CLAIM_PATTERN,
  UNFINISHED_ARTIFACT_PROMISE_PATTERN,
  sanitizeGeneratedFileName,
  FILE_ENVELOPE_PATTERN,
} from './conversation-artifact-naming.js';

import { isConversationGeneratedArtifact } from './conversation-artifact-sources.js';

import type {
  DeterministicConversationEvidence,
  ConversationFileDeliverableRequest,
  ParsedSpreadsheet,
  SpreadsheetCell,
  ParsedConversationFile,
} from './conversation-artifact-types.js';



export function guardConversationArtifactClaims(_sessionId: string, text: string): {
  text: string;
  rejected: boolean;
  artifactIds: string[];
} {
  const claims = [...text.matchAll(SESSION_ARTIFACT_DOWNLOAD_CLAIM_PATTERN)];
  if (!claims.length) return { text, rejected: false, artifactIds: [] };
  const invalidArtifactIds = claims.flatMap((claim) => {
    const claimedSessionId = String(claim[1] || "");
    const artifactId = String(claim[2] || "");
    const persisted = listSessionAttachments(claimedSessionId)
      .some((attachment) => attachment.attachment_id === artifactId && isConversationGeneratedArtifact(attachment));
    return persisted
      ? []
      : [artifactId || "unknown"];
  });
  if (!invalidArtifactIds.length) return { text, rejected: false, artifactIds: [] };
  const usesChinese = /[\u3400-\u9fff]/u.test(text);
  return {
    text: usesChinese
      ? "模型声称已经生成文件，但服务端没有找到对应的真实产出物。本轮没有返回下载链接，请重新生成文件。"
      : "The model claimed that a file was generated, but no matching server artifact exists. No download link was returned; regenerate the file.",
    rejected: true,
    artifactIds: [...new Set(invalidArtifactIds)],
  };
}

export function verifiedArtifactTools(sessionId: string, evidence: ConversationProviderEvidence | DeterministicConversationEvidence): Set<string> {
  const attachments = listSessionAttachments(sessionId);
  return new Set((Array.isArray(evidence.action_ids) ? evidence.action_ids as string[] : []).flatMap(id => {
    const action = getConversationAction(sessionId, id);
    if (action?.status !== "succeeded" || action.result?.ok !== true || typeof action.result.artifact_id !== "string") return [];
    return attachments.some(artifact => artifact.attachment_id === action.result!.artifact_id &&
      isConversationGeneratedArtifact(artifact) && artifact.storage_uri === action.result!.download_url) ? [action.tool_name] : [];
  }));
}

export function unfinishedArtifactPromise(
  text: string,
  evidence: ConversationProviderEvidence | DeterministicConversationEvidence,
  verifiedTools = new Set<string>(),
): string[] {
  if (evidence.response_source !== "provider" || !UNFINISHED_ARTIFACT_PROMISE_PATTERN.test(text)) return [];
  return (evidence.active_skills || [])
    .filter((skill) => skill.skill_id.startsWith("artifact-") && !verifiedTools.has({
      "artifact-document": "document_create", "artifact-pdf": "pdf_create", "artifact-presentation": "presentation_create",
      "artifact-spreadsheet": "spreadsheet_create",
    }[skill.skill_id] || ""))
    .map((skill) => skill.invocation_id);
}

export function conversationFileResponseContract(
  request: ConversationFileDeliverableRequest,
  repairRound: number,
): string {
  const presentationRequested = path.extname(request.outputName).toLocaleLowerCase() === ".pptx";
  const requestedChartMatch = /(?:at\s+least|minimum|\u81f3\u5c11)\s*(\d{1,2})\s*(?:editable\s+)?(?:data\s+)?(?:charts?|graphs?|\u5f20\s*(?:\u6570\u636e)?\u56fe\u8868)/iu.exec(request.userInstruction);
  const minimumChartCount = requestedChartMatch ? Math.max(0, Math.min(12, Number(requestedChartMatch[1]))) : 0;
  const spreadsheetInstructions = request.outputFormat === "xlsx"
    ? [
        "The server will create the XLSX binary. You must return the workbook data as strict JSON inside the file envelope.",
        'Use this exact JSON shape: {"sheet_name":"Sheet1","columns":["Column A","Column B"],"rows":[["value",1],["value",2]]}',
        'For multiple physical worksheets use {"sheets":[{"name":"Orders","columns":["id"],"rows":[["A1"]]},{"name":"Fees","columns":["id","cents"],"rows":[["A1",123]]}]}. Include every requested sheet and all detail rows; totals cannot replace detail.',
        "Use only string, number, boolean, or null cell values. Keep every row aligned with the columns array.",
        "Do not return Markdown tables, CSV, base64, XML, formulas, prose, or a placeholder.",
      ]
    : [];
  const artifactWorkerInstructions = request.outputFormat === "worker"
    ? [
        "The server will render the final binary with the approved Artifact Worker.",
        "Return semantic UTF-8 source content only (normally Markdown), not finished binary file bytes.",
        "Never handwrite PDF objects or xref tables, and never return ZIP bytes, base64, hex, data URLs, or other encoded binary payloads.",
      ]
    : [];
  const presentationInstructions = presentationRequested
    ? [
        "Return a structured Presentation Worker JSON object inside the file envelope, not Markdown.",
        `Use this top-level shape: {\"title\":\"...\",\"subtitle\":\"...\",\"quality_profile\":\"editorial-research\",\"minimum_chart_count\":${minimumChartCount},\"slides\":[...]}.`,
        "Create the exact slide count requested by the user. Each slide requires layout, title, sources, and concise layout-specific content.",
        "Supported layouts: title, section, metrics, chart, comparison, timeline, quote, content, closing.",
        "For chart slides use chart: {type, title, categories, series:[{name,values}], unit}. Values must be real numbers supported by the source content.",
        "Every slide must contain a non-empty sources array. Cite URLs or named publications for external claims; use an explicit user-provided-content note only when appropriate.",
        minimumChartCount > 0
          ? `Include at least ${minimumChartCount} editable native chart slides because the user explicitly requested that minimum.`
          : "Use editable charts when quantitative evidence materially supports the story; do not invent data.",
        "Vary adjacent layouts, keep the title slide minimal, and end with a clear synthesis or next step.",
      ]
    : [];
  return [
    "This turn requires a real file deliverable, not an acknowledgement or promise.",
    !request.sourceAttachmentId
      ? `Create a complete new file according to the user's latest request: ${request.userInstruction}`
      : request.operation === "modify"
      ? `Modify the complete source file ${request.sourceName} according to the user's latest request: ${request.userInstruction}`
      : `Transform the complete source file ${request.sourceName} according to the user's latest request: ${request.userInstruction}`,
    `Output file name: ${request.outputName}.`,
    request.targetLanguage ? `Target language: ${request.targetLanguage}.` : null,
    !request.sourceAttachmentId
      ? "Create the complete requested content now. Include all requested sections and valid syntax for the target file type."
      : request.operation === "translate"
      ? "Translate every section into the requested target language while preserving Markdown headings, tables, lists, links, Mermaid blocks, and code blocks."
      : request.operation === "modify"
        ? "Apply the requested edits to the full document while preserving every unaffected section, Markdown heading, table, list, link, Mermaid block, and code block."
        : "Derive the requested structured output from the complete source document, covering all relevant sections rather than only the opening portion.",
    ...spreadsheetInstructions,
    ...artifactWorkerInstructions,
    ...presentationInstructions,
    "Do not summarize, omit later chapters, or say that you will do the work later.",
    "Return exactly one UTF-8 file envelope with no prose or code fence outside it:",
    `<my-mate-file name="${request.outputName}">`,
    "COMPLETE FILE CONTENT",
    "</my-mate-file>",
    repairRound > 0
      ? `This is semantic repair round ${repairRound}. A previous attempt did not return a complete file envelope.`
      : null,
  ].filter(Boolean).join("\n");
}

export function isInvalidArtifactWorkerSource(content: string): boolean {
  const normalized = content.replace(/^\uFEFF/u, "").trimStart();
  if (!normalized) return true;
  if (/^%PDF-\d(?:\.\d)?/u.test(normalized)) return true;
  if (/^PK[\u0003\u0005\u0007][\u0004\u0006\u0008]/u.test(normalized)) return true;
  if (/^(?:JVBERi0|UEsDB|data:application\/(?:pdf|zip|octet-stream);base64,)/iu.test(normalized)) return true;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(normalized)) return true;
  const pdfObjectCount = (normalized.match(/(?:^|\n)\s*\d+\s+\d+\s+obj\b/gu) || []).length;
  if (pdfObjectCount > 0 && /(?:^|\n)\s*(?:xref|trailer|startxref|%%EOF)\b/imu.test(normalized)) return true;
  return false;
}

export function parseSpreadsheetPayload(value: string): ParsedSpreadsheet | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (isPlainObject(parsed) && Array.isArray(parsed.sheets) && parsed.sheets.length) {
      const sheets = parsed.sheets.map(sheet => parseSpreadsheetPayload(JSON.stringify(sheet)));
      if (sheets.some(sheet => !sheet)) return null;
      return { ...sheets[0]!, sheets: sheets as ParsedSpreadsheet[] };
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.columns) || !Array.isArray(parsed.rows)) return null;
    const columns = parsed.columns.map((column) => String(column ?? "").trim());
    if (!columns.length || columns.some((column) => !column)) return null;
    const rows: SpreadsheetCell[][] = [];
    for (const row of parsed.rows) {
      if (!Array.isArray(row)) return null;
      const cells = row.slice(0, columns.length).map((cell): SpreadsheetCell => {
        if (cell === null || typeof cell === "string" || typeof cell === "number" || typeof cell === "boolean") {
          return cell;
        }
        return JSON.stringify(cell);
      });
      while (cells.length < columns.length) cells.push(null);
      rows.push(cells);
    }
    if (!rows.length) return null;
    return {
      sheetName: sanitizeGeneratedFileName(
        typeof parsed.name === "string" ? parsed.name : typeof parsed.sheet_name === "string" ? parsed.sheet_name : "Sheet1",
        "Sheet1",
      ).slice(0, 31),
      columns,
      rows,
    };
  } catch {
    return null;
  }
}

export function parseConversationFileReply(
  value: string,
  request: ConversationFileDeliverableRequest,
): ParsedConversationFile | null {
  const match = FILE_ENVELOPE_PATTERN.exec(value);
  if (match) {
    const content = String(match[3] || "").replace(/^\r?\n/u, "").replace(/\r?\n$/u, "");
    if (!content.trim()) return null;
    if (request.outputFormat === "worker" && isInvalidArtifactWorkerSource(content)) return null;
    const spreadsheet = request.outputFormat === "xlsx" ? parseSpreadsheetPayload(content) : null;
    if (request.outputFormat === "xlsx" && !spreadsheet) return null;
    return {
      name: sanitizeGeneratedFileName(match[1] || match[2] || request.outputName, request.outputName),
      content,
      spreadsheet,
    };
  }
  if (request.outputFormat === "xlsx") return null;
  const fenced = [...value.matchAll(/```(?:\w+)?\s*\r?\n([\s\S]*?)```/gu)]
    .map((item) => String(item[1] || "").trim())
    .sort((left, right) => right.length - left.length)[0];
  if (fenced && fenced.length >= Math.min(1_000, Math.floor(request.sourceContentLength * 0.2))) {
    return { name: request.outputName, content: fenced, spreadsheet: null };
  }
  const normalized = value.trim();
  if (request.outputFormat === "worker" && isInvalidArtifactWorkerSource(normalized)) return null;
  const minimumRawLength = Math.min(1_000, Math.max(240, Math.floor(request.sourceContentLength * 0.2)));
  const looksDeferred = /(?:\u6211\u6765|\u5f00\u59cb|\u7a0d\u540e|\u63a5\u4e0b\u6765|let me|i(?:'ll| will)|starting now)/iu.test(normalized);
  return normalized.length >= minimumRawLength && !looksDeferred
    ? { name: request.outputName, content: normalized, spreadsheet: null }
    : null;
}
