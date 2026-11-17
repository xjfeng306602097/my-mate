import path from "node:path";

import { detectConversationFileDeliverableIntent, hasConversationHostCleanupIntent, mentionsConversationArtifactFormat, verbatimMarkdownContent, type ConversationFileDeliverableIntent } from "./conversation-file-deliverable-intent.js";

import { listSessionMessages } from "./session-message-store.js";

import { listSessionAttachments } from "./session-attachment-store.js";

import { generateProviderConversationReply } from "./conversation-provider.js";

import { hasAffirmativeConversationWriteRequest, projectConversationCapabilities } from "./conversation-capability-projection.js";

import type { SessionRecord } from "./types.js";

import type { ConversationFileDeliverableRequest, ConversationFileAttachment, ConversationFileDeliverableResolution } from './conversation-artifact-types.js';

import {
  requestedArtifactExtensions,
  DIRECT_TEXT_OUTPUT_EXTENSIONS,
  sanitizeGeneratedFileName,
  generatedFileMimeType,
  MISSING_ARTIFACT_CONTINUATION_PATTERN,
  FILE_DELIVERABLE_ACTION_PATTERN,
  sessionBusinessArtifactTopic,
  metadataStringList,
  completedRequestedArtifactNames,
  generatedSpreadsheetName,
  FILE_CONVERSION_ACTION_PATTERN,
  generatedConvertedArtifactName,
  generatedDerivedArtifactName,
  generatedTranslationName,
  generatedBusinessArtifactName,
  parseConversationFileOperationIntent,
  WORKSPACE_OPERATION_INTENT_PATTERN,
  WORKSPACE_CODING_PROJECT_PATTERN,
  WORKSPACE_CODING_MULTI_FILE_PATTERN,
  FILE_TRANSLATION_ACTION_PATTERN,
  FILE_REGENERATION_ACTION_PATTERN,
  FILE_ARTIFACT_QUALITY_REPAIR_PATTERN,
  artifactOutputFormatFromName,
  FILE_MUTATION_NEGATION_PATTERN,
  FILE_SEMANTIC_REFERENCE_PATTERN,
  FILE_EXISTING_SOURCE_REFERENCE_PATTERN,
  CONVERSATION_TARGET_LANGUAGES,
  parseConversationFileTargetSelection,
} from './conversation-artifact-naming.js';

import {
  conversationFileContent,
  conversationFileHasSource,
  conversationFileCandidates,
  normalizeGeneratedArtifactName,
  generatedArtifactLanguageCode,
} from './conversation-artifact-sources.js';



export function expandConversationFileDeliverableRequests(
  userText: string,
  request: ConversationFileDeliverableRequest,
): ConversationFileDeliverableRequest[] {
  const extensions = requestedArtifactExtensions(userText);
  if (extensions.length < 2) return [request];
  const currentExtension = path.extname(request.outputName).slice(1).toLocaleLowerCase();
  const currentBase = path.basename(request.outputName, path.extname(request.outputName));
  return extensions.map((extension) => {
    const outputFormat = extension === "xlsx"
      ? "xlsx"
      : DIRECT_TEXT_OUTPUT_EXTENSIONS.has(extension)
        ? "text"
        : "worker";
    const outputName = extension === currentExtension
      ? request.outputName
      : sanitizeGeneratedFileName(`${currentBase}.${extension}`, `generated-output.${extension}`);
    return {
      ...request,
      outputFormat,
      outputName,
      mimeType: generatedFileMimeType(outputName),
    };
  });
}

export function resolveConversationFileDeliverableRequests(input: {
  session: SessionRecord;
  sessionId: string;
  userText: string;
  currentRequest: ConversationFileDeliverableRequest | null;
}): ConversationFileDeliverableRequest[] {
  const currentRequests = input.currentRequest
    ? expandConversationFileDeliverableRequests(input.userText, input.currentRequest)
    : [];
  if (!MISSING_ARTIFACT_CONTINUATION_PATTERN.test(input.userText)) return currentRequests;

  const previousRequestText = listSessionMessages(input.sessionId)
    .filter((message) => message.role === "user" && message.kind === "text")
    .slice(0, -1)
    .reverse()
    .map((message) => String(message.content.text || ""))
    .find((text) => requestedArtifactExtensions(text).length > 1 && FILE_DELIVERABLE_ACTION_PATTERN.test(text));
  const historicalIntent = previousRequestText
    ? detectConversationFileDeliverableIntent(previousRequestText)
    : null;
  const historicalBaseRequest = historicalIntent
    ? buildConversationNewFileDeliverableRequest(historicalIntent, sessionBusinessArtifactTopic(input.session))
    : null;
  const historicalRequests = historicalBaseRequest && previousRequestText
    ? expandConversationFileDeliverableRequests(previousRequestText, historicalBaseRequest)
    : [];
  const requestTemplates = historicalRequests.length ? historicalRequests : currentRequests;
  const persistedExpected = [
    ...metadataStringList(input.session, "requested_artifact_names"),
    ...metadataStringList(input.session, "mission_requested_outputs"),
  ];
  const expectedNames = [...new Set([
    ...persistedExpected,
    ...historicalRequests.map((request) => request.outputName),
  ])];
  if (!expectedNames.length) return currentRequests;
  const completedNames = completedRequestedArtifactNames(input.sessionId, input.session, expectedNames);
  const missingNames = expectedNames.filter((name) => !completedNames.includes(name));
  if (!missingNames.length) return [];

  return missingNames.map((outputName) => {
    const template = requestTemplates.find((request) =>
      path.extname(request.outputName).toLocaleLowerCase() === path.extname(outputName).toLocaleLowerCase(),
    ) || input.currentRequest || historicalBaseRequest;
    if (!template) return null;
    const extension = path.extname(outputName).slice(1).toLocaleLowerCase();
    return {
      ...template,
      outputName,
      outputFormat: extension === "xlsx"
        ? "xlsx" as const
        : DIRECT_TEXT_OUTPUT_EXTENSIONS.has(extension)
          ? "text" as const
          : "worker" as const,
      mimeType: generatedFileMimeType(outputName),
      userInstruction: previousRequestText || template.userInstruction,
    };
  }).filter((request): request is ConversationFileDeliverableRequest => request !== null);
}

export function buildConversationFileDeliverableRequest(input: {
  intent: ConversationFileDeliverableIntent;
  attachment: ConversationFileAttachment;
  selectionSource: ConversationFileDeliverableRequest["sourceSelectionSource"];
  selectionConfidence: number;
  selectionReason: string;
}): ConversationFileDeliverableRequest {
  const { intent, attachment } = input;
  const sourceContent = conversationFileContent(attachment);
  const requestedExtension = intent.requestedExtension;
  if (intent.outputFormat === "worker" && !requestedExtension && !path.extname(intent.requestedOutputName || "")) {
    throw Object.assign(new Error("A supported output format (PDF, DOCX, PPTX, or XLSX) is required before using the Artifact Worker."), {
      code: "artifact_format_required",
    });
  }
  const defaultOutputName = intent.outputFormat === "xlsx"
    ? generatedSpreadsheetName(attachment.name)
    : intent.outputFormat === "worker"
      ? FILE_CONVERSION_ACTION_PATTERN.test(intent.userInstruction)
        ? generatedConvertedArtifactName(attachment.name, requestedExtension || "bin")
        : generatedDerivedArtifactName(attachment.name, requestedExtension || "bin")
      : intent.operation === "transform" && requestedExtension
        ? generatedDerivedArtifactName(attachment.name, requestedExtension)
      : intent.operation === "modify"
        ? attachment.name
        : generatedTranslationName(attachment.name, intent.targetLanguage?.code || "translated");
  const requestedOutputName = intent.outputFormat === "xlsx" && intent.requestedOutputName?.toLowerCase().endsWith(".xls")
    ? `${intent.requestedOutputName.slice(0, -4)}.xlsx`
    : intent.requestedOutputName;
  const outputName = sanitizeGeneratedFileName(
    requestedOutputName || defaultOutputName,
    defaultOutputName,
  );
  return {
    operation: intent.operation,
    outputFormat: intent.outputFormat,
    sourceAttachmentId: attachment.attachment_id,
    sourceName: attachment.name,
    sourceContentLength: sourceContent.length,
    sourceSelectionSource: input.selectionSource,
    sourceSelectionConfidence: input.selectionConfidence,
    sourceSelectionReason: input.selectionReason,
    outputName,
    mimeType: generatedFileMimeType(outputName),
    targetLanguage: intent.targetLanguage?.label || null,
    userInstruction: intent.userInstruction,
  };
}

export function buildConversationNewFileDeliverableRequest(
  intent: ConversationFileDeliverableIntent,
  fallbackTopic = "",
): ConversationFileDeliverableRequest {
  const requestedExtension = intent.requestedExtension;
  if (intent.outputFormat === "worker" && !requestedExtension && !path.extname(intent.requestedOutputName || "")) {
    throw Object.assign(new Error("A supported output format (PDF, DOCX, PPTX, or XLSX) is required before using the Artifact Worker."), {
      code: "artifact_format_required",
    });
  }
  const fallbackExtension = intent.outputFormat === "xlsx"
    ? "xlsx"
    : intent.outputFormat === "worker"
      ? requestedExtension || "bin"
      : requestedExtension || "md";
  const fallbackName = generatedBusinessArtifactName(intent.userInstruction, fallbackExtension, fallbackTopic);
  const outputName = sanitizeGeneratedFileName(intent.requestedOutputName || fallbackName, fallbackName);
  return {
    operation: intent.operation,
    outputFormat: intent.outputFormat,
    sourceAttachmentId: "",
    sourceName: "",
    sourceContentLength: 0,
    sourceSelectionSource: "none",
    sourceSelectionConfidence: 1,
    sourceSelectionReason: "The user requested a new file without an existing source artifact.",
    outputName,
    mimeType: generatedFileMimeType(outputName),
    targetLanguage: intent.targetLanguage?.label || null,
    userInstruction: intent.userInstruction,
  };
}

export function conversationFileClarification(
  userText: string,
  candidates: ConversationFileAttachment[],
  reason: "missing" | "ambiguous" | "invalid_explicit",
): ConversationFileDeliverableResolution {
  const usesChinese = /[\u3400-\u9fff]/u.test(userText);
  const names = candidates.map((candidate) => candidate.name);
  const candidateText = names.length ? names.join(usesChinese ? "、" : ", ") : "";
  const message = reason === "missing"
    ? usesChinese
      ? "当前会话里没有可读取的源文件。请先上传文件，或从 Workboard 选择一个产出物作为修改目标。"
      : "No readable source file is available in this Session. Attach a file or select a Workboard output as the edit target."
    : reason === "invalid_explicit"
      ? usesChinese
        ? `你选择的修改目标已经不可用。请重新从 Workboard 选择文件${candidateText ? `；当前可选：${candidateText}` : ""}。`
        : `The selected edit target is no longer available. Select it again from Workboard${candidateText ? `; available files: ${candidateText}` : ""}.`
      : usesChinese
        ? `我无法唯一确定要修改哪个文件。请从 Workboard 明确选择一个目标文件${candidateText ? `；当前候选：${candidateText}` : ""}。`
        : `I could not determine a unique file to modify. Select an explicit Workboard target${candidateText ? `; candidates: ${candidateText}` : ""}.`;
  return {
    kind: "clarification",
    message,
    candidateArtifactIds: candidates.map((candidate) => candidate.attachment_id),
  };
}

export async function inferConversationFileDeliverableIntent(input: {
  session: SessionRecord;
  sessionId: string;
  userText: string;
  candidates: ConversationFileAttachment[];
  explicitTargetArtifactId?: string | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<ConversationFileDeliverableIntent | null> {
  const candidateSummary = input.candidates.map((candidate) => ({
    source_attachment_id: candidate.attachment_id,
    name: candidate.name,
    mime_type: candidate.mime_type,
    kind: candidate.kind,
    summary: candidate.summary,
    source: candidate.metadata?.source || null,
    target_language: candidate.metadata?.target_language || null,
  }));
  try {
    const reply = await generateProviderConversationReply({
      session: input.session,
      messages: listSessionMessages(input.sessionId),
      fetchImpl: input.fetchImpl,
      signal: input.signal,
      toolsEnabled: false,
      attachmentIds: [],
      responseContract: [
        "FILE_OPERATION_CLASSIFICATION: Classify the user's latest instruction before any file work.",
        "Do not modify, translate, summarize, or generate file content in this step.",
        `Latest instruction: ${input.userText}`,
        `Explicit target artifact id: ${input.explicitTargetArtifactId?.trim() || "none"}`,
        `Available files: ${JSON.stringify(candidateSummary)}`,
        "Return JSON only with this exact shape:",
        '{"operation":"modify|translate|transform|none","output_format":"text|xlsx|worker","target_language_code":"fr or null","requested_output_name":"name.ext or null","confidence":0.0,"reason":"brief reason"}',
        "Choose modify when the user asks to add, remove, revise, enrich, restructure, or otherwise change an existing file.",
        "Choose translate only when the user requests a language transformation of a source file.",
        "Choose transform when the user asks to derive a new structured output, such as an Excel workbook, from an existing file.",
        "Use output_format worker for PDF, Word, PowerPoint, images, audio, video, archives, and other binary deliverables.",
        "Choose none for questions, explanations, previews, or requests that do not require creating a new artifact version.",
      ].join("\n"),
    });
    return parseConversationFileOperationIntent(reply.text, input.userText);
  } catch {
    return null;
  }
}

export async function resolveConversationFileDeliverable(input: {
  session: SessionRecord;
  sessionId: string;
  userText: string;
  explicitTargetArtifactId?: string | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<ConversationFileDeliverableResolution | null> {
  // A long pasted report is source material, even when its body happens to
  // mention files, conversion, or export. Only the leading request window may
  // opt into file classification; otherwise keep the turn on the normal
  // conversation/provider path.
  if (hasConversationHostCleanupIntent(input.userText) || input.userText.length > 2_000 && !detectConversationFileDeliverableIntent(input.userText)) {
    return null;
  }
  if (
    (
      WORKSPACE_OPERATION_INTENT_PATTERN.test(input.userText) ||
      WORKSPACE_CODING_PROJECT_PATTERN.test(input.userText) ||
      WORKSPACE_CODING_MULTI_FILE_PATTERN.test(input.userText)
    ) &&
    !FILE_CONVERSION_ACTION_PATTERN.test(input.userText) &&
    !FILE_TRANSLATION_ACTION_PATTERN.test(input.userText)
  ) {
    return null;
  }
  const allReadableAttachments = listSessionAttachments(input.sessionId).filter(
    conversationFileHasSource,
  );
  let candidates = conversationFileCandidates(input.sessionId);
  const explicitTargetArtifactId = input.explicitTargetArtifactId?.trim() || "";
  const latestGeneratedArtifactId = typeof input.session.metadata?.latest_generated_artifact_id === "string"
    ? input.session.metadata.latest_generated_artifact_id.trim()
    : "";
  const artifactRerenderRequested = FILE_REGENERATION_ACTION_PATTERN.test(input.userText) ||
    FILE_ARTIFACT_QUALITY_REPAIR_PATTERN.test(input.userText);
  const inheritedTargetArtifactId = !explicitTargetArtifactId && (
      FILE_CONVERSION_ACTION_PATTERN.test(input.userText) || artifactRerenderRequested
    )
    ? latestGeneratedArtifactId
    : "";
  const targetArtifactId = explicitTargetArtifactId || inheritedTargetArtifactId;
  let intent = detectConversationFileDeliverableIntent(input.userText);
  if (intent?.operation === "modify" && !targetArtifactId && candidates.length === 0 &&
    /^(?:(?:请|麻烦|帮我|为我|直接|please)\s*)*(?:生成|创建|制作|create\b|generate\b)/iu.test(input.userText.trim()) &&
    !FILE_EXISTING_SOURCE_REFERENCE_PATTERN.test(input.userText) &&
    !/\b(?:existing|previous|current)\s+(?:file|document)\b/iu.test(input.userText)) {
    // "Create a PDF and add a table" describes the new document's content;
    // it must not require a source attachment just because it contains "add".
    intent = { ...intent, operation: "transform" };
  }
  if (!intent && artifactRerenderRequested && targetArtifactId) {
    const target = allReadableAttachments.find((candidate) => candidate.attachment_id === targetArtifactId);
    if (target) {
      intent = {
        operation: "modify",
        outputFormat: artifactOutputFormatFromName(target.name),
        requestedExtension: path.extname(target.name).slice(1).toLowerCase() || null,
        requestedOutputName: target.name,
        targetLanguage: null,
        userInstruction: input.userText,
      };
    }
  }
  if (!intent) {
    // A fresh read-only Web request has no local file to transform. Incidental
    // words such as SDK "version" must not add a second, paid classifier call.
    if (!targetArtifactId && candidates.length === 0 && !hasAffirmativeConversationWriteRequest(input.userText) &&
      !FILE_TRANSLATION_ACTION_PATTERN.test(input.userText) && !FILE_CONVERSION_ACTION_PATTERN.test(input.userText) &&
      !mentionsConversationArtifactFormat(input.userText) &&
      projectConversationCapabilities({ message: input.userText, mode: "direct", requiresDag: false }).profile === "web_lookup") return null;
    if (!targetArtifactId && candidates.length === 0 &&
      FILE_DELIVERABLE_ACTION_PATTERN.test(input.userText) &&
      !FILE_CONVERSION_ACTION_PATTERN.test(input.userText) &&
      !hasAffirmativeConversationWriteRequest(input.userText)) return null;
    if (!targetArtifactId && FILE_DELIVERABLE_ACTION_PATTERN.test(input.userText) &&
      !hasAffirmativeConversationWriteRequest(input.userText) &&
      !FILE_TRANSLATION_ACTION_PATTERN.test(input.userText) &&
      !FILE_CONVERSION_ACTION_PATTERN.test(input.userText)) return null;
    if (
      FILE_MUTATION_NEGATION_PATTERN.test(input.userText) &&
      !FILE_TRANSLATION_ACTION_PATTERN.test(input.userText) &&
      !FILE_DELIVERABLE_ACTION_PATTERN.test(input.userText)
    ) return null;
    if (!targetArtifactId && !FILE_SEMANTIC_REFERENCE_PATTERN.test(input.userText)) return null;
    intent = await inferConversationFileDeliverableIntent({
      session: input.session,
      sessionId: input.sessionId,
      userText: input.userText,
      candidates,
      explicitTargetArtifactId: targetArtifactId,
      fetchImpl: input.fetchImpl,
      signal: input.signal,
    });
    if (!intent) return null;
  }
  if (
    intent.operation === "transform" &&
    !targetArtifactId &&
    (Boolean(/\.(?:pdf|docx)$/iu.test(intent.requestedOutputName || "") && verbatimMarkdownContent(input.userText)) ||
      !FILE_EXISTING_SOURCE_REFERENCE_PATTERN.test(input.userText) &&
      !candidates.some((candidate) => input.userText.toLocaleLowerCase().includes(candidate.name.toLocaleLowerCase())))
  ) {
    return { kind: "request", request: buildConversationNewFileDeliverableRequest(intent, sessionBusinessArtifactTopic(input.session)) };
  }
  if (!candidates.length) {
    return intent.operation === "transform"
      ? { kind: "request", request: buildConversationNewFileDeliverableRequest(intent, sessionBusinessArtifactTopic(input.session)) }
      : conversationFileClarification(input.userText, [], "missing");
  }

  if (targetArtifactId) {
    const attachment = allReadableAttachments.find(
      (candidate) => candidate.attachment_id === targetArtifactId,
    );
    if (!attachment) return conversationFileClarification(input.userText, candidates, "invalid_explicit");
    return {
      kind: "request",
      request: buildConversationFileDeliverableRequest({
        intent,
        attachment,
        selectionSource: explicitTargetArtifactId ? "explicit" : "latest_generated",
        selectionConfidence: explicitTargetArtifactId ? 1 : 0.99,
        selectionReason: explicitTargetArtifactId
          ? "The user explicitly selected this Workboard artifact."
          : "The conversion request inherited the most recent server-generated artifact.",
      }),
    };
  }

  const normalizedOutputName = intent.requestedOutputName
    ? normalizeGeneratedArtifactName(intent.requestedOutputName)
    : "";
  if (intent.operation === "translate" && normalizedOutputName) {
    candidates = candidates.filter(
      (candidate) => normalizeGeneratedArtifactName(candidate.name) !== normalizedOutputName,
    );
  }
  if (!candidates.length) return conversationFileClarification(input.userText, [], "missing");

  const explicitlyNamedSource = [...candidates]
    .reverse()
    .find(
      (item) =>
        input.userText.toLocaleLowerCase().includes(item.name.toLocaleLowerCase()),
    );
  if (explicitlyNamedSource) {
    return {
      kind: "request",
      request: buildConversationFileDeliverableRequest({
        intent,
        attachment: explicitlyNamedSource,
        selectionSource: "named",
        selectionConfidence: 1,
        selectionReason: "The user named the source file in the instruction.",
      }),
    };
  }

  const mentionedSourceLanguage = intent.operation !== "translate"
    ? CONVERSATION_TARGET_LANGUAGES.find((language) => language.pattern.test(input.userText)) || null
    : null;
  const languageMatches = mentionedSourceLanguage
    ? candidates.filter((candidate) => generatedArtifactLanguageCode(candidate) === mentionedSourceLanguage.code)
    : [];
  if (languageMatches.length === 1) {
    return {
      kind: "request",
      request: buildConversationFileDeliverableRequest({
        intent,
        attachment: languageMatches[0]!,
        selectionSource: "language",
        selectionConfidence: 0.98,
        selectionReason: `The requested source language uniquely matched ${languageMatches[0]!.name}.`,
      }),
    };
  }
  if (languageMatches.length > 1) candidates = languageMatches;

  if (candidates.length === 1) {
    return {
      kind: "request",
      request: buildConversationFileDeliverableRequest({
        intent,
        attachment: candidates[0]!,
        selectionSource: "single_candidate",
        selectionConfidence: 0.96,
        selectionReason: "Only one readable source file was available.",
      }),
    };
  }

  const generatedCandidates = candidates.filter(
    (candidate) => candidate.metadata?.source === "conversation_generated_output",
  );
  if (generatedCandidates.length === 1) {
    return {
      kind: "request",
      request: buildConversationFileDeliverableRequest({
        intent,
        attachment: generatedCandidates[0]!,
        selectionSource: "single_candidate",
        selectionConfidence: 0.9,
        selectionReason: "A single server-generated artifact was available among the source files.",
      }),
    };
  }

  const candidateSummary = candidates.map((candidate) => ({
    source_attachment_id: candidate.attachment_id,
    name: candidate.name,
    mime_type: candidate.mime_type,
    kind: candidate.kind,
    source: candidate.metadata?.source || null,
    target_language: candidate.metadata?.target_language || null,
    created_at: candidate.created_at,
  }));
  try {
    const selectionReply = await generateProviderConversationReply({
      session: input.session,
      messages: listSessionMessages(input.sessionId),
      fetchImpl: input.fetchImpl,
      signal: input.signal,
      toolsEnabled: false,
      responseContract: [
        "SOURCE_FILE_SELECTION: Select the single source file that the user's latest instruction refers to.",
        "Do not modify, translate, summarize, or generate file content in this step.",
        `Latest instruction: ${input.userText}`,
        `Candidate files: ${JSON.stringify(candidateSummary)}`,
        "Return JSON only with this exact shape:",
        '{"source_attachment_id":"candidate id","confidence":0.0,"reason":"brief reason"}',
        "Use confidence below 0.70 when the instruction does not uniquely identify one candidate.",
      ].join("\n"),
      attachmentIds: [],
    });
    const selection = parseConversationFileTargetSelection(selectionReply.text);
    const selected = selection
      ? candidates.find((candidate) => candidate.attachment_id === selection.sourceAttachmentId)
      : null;
    if (selected && selection && selection.confidence >= 0.7) {
      return {
        kind: "request",
        request: buildConversationFileDeliverableRequest({
          intent,
          attachment: selected,
          selectionSource: "model",
          selectionConfidence: selection.confidence,
          selectionReason: selection.reason,
        }),
      };
    }
  } catch {
    // The user can resolve an unavailable or low-confidence model decision explicitly in Workboard.
  }
  return conversationFileClarification(input.userText, candidates, "ambiguous");
}
