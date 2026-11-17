

import { FILE_CONVERSION_ACTION_PATTERN, FILE_REGENERATION_ACTION_PATTERN, FILE_ARTIFACT_QUALITY_REPAIR_PATTERN, sanitizeGeneratedFileName, canPreferArtifactSourceConversion, generatedFileMimeType } from '../conversation-artifact-naming.js';
import { conversationFileContent, conversationFileBinaryContent } from '../conversation-artifact-sources.js';

import { conversationFileResponseContract, parseConversationFileReply } from '../conversation-artifact-contract.js';
import type { ConversationFileDeliverableRequest, ParsedConversationFile } from '../conversation-artifact-types.js';

import { generateConversationFile } from "../conversation-file-generation.js";

import path from "node:path";

import { verbatimMarkdownContent } from "../conversation-file-deliverable-intent.js";

import { ArtifactWorkerError, runArtifactWorker, type ArtifactWorkerResult } from "../artifact-worker-runner.js";

import { listSessionAttachments, saveSessionAttachment } from "../session-attachment-store.js";

import { type ConversationProviderEvidence } from "../conversation-provider.js";

import { completedArtifactReplay } from "../conversation-artifact-recovery.js";

import type { SessionRecord } from "../types.js";

import { persistConversationArtifactWorkerDeliverable } from "../app-helpers/conversation-deliverables.js";

import { type CreateAppOptions } from "../app-helpers/app-options.js";

export interface ConversationArtifactContextDeps {
  options: CreateAppOptions | undefined;
}

export function createConversationArtifactContext(deps: ConversationArtifactContextDeps) {
  const { options } = deps;

  async function generateConversationFileDeliverable(input: {
    session: SessionRecord;
    sessionId: string;
    request: ConversationFileDeliverableRequest;
    sourceContentOverride?: string | null;
    turnRequestId?: string | null;
    signal?: AbortSignal;
  }): Promise<{
    file: ParsedConversationFile | null;
    evidence: ConversationProviderEvidence;
    semanticRepairRounds: number;
    failureReason?: string;
  }> {
    return generateConversationFile({
      ...input,
      fetchImpl: options?.conversation?.fetchImpl,
      responseContract: (attempt) => conversationFileResponseContract(input.request, attempt),
      parseFile: (text) => parseConversationFileReply(text, input.request),
    });
  }

  async function createConversationPresentationArtifact(input: {
    signal?: AbortSignal;
    session: SessionRecord;
    sessionId: string;
    userText: string;
    actionId: string;
    outputName: string;
    title: string;
    presentation: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    const outputName = sanitizeGeneratedFileName(input.outputName, "presentation.pptx");
    if (!outputName.toLocaleLowerCase().endsWith(".pptx")) {
      throw new ArtifactWorkerError("artifact_output_name_invalid", "Presentation output_name must end with .pptx.");
    }
    const executeArtifactWorker = options?.artifactWorker?.run || runArtifactWorker;
    const result = await executeArtifactWorker({
      signal: input.signal,
      outputName,
      content: JSON.stringify(input.presentation),
      title: input.title,
    });
    const request: ConversationFileDeliverableRequest = {
      operation: "transform",
      outputFormat: "worker",
      sourceAttachmentId: "",
      sourceName: "",
      sourceContentLength: 0,
      sourceSelectionSource: "none",
      sourceSelectionConfidence: 1,
      sourceSelectionReason: "The Presentation Skill supplied a structured, editable slide specification.",
      outputName,
      mimeType: generatedFileMimeType(outputName),
      targetLanguage: null,
      userInstruction: input.userText,
    };
    const persisted = await persistConversationArtifactWorkerDeliverable({
      session: input.session,
      sessionId: input.sessionId,
      userText: input.userText,
      request,
      result,
      actionId: input.actionId,
      evidence: {
        response_source: "deterministic_fallback",
        fallback_reason: "The approved Presentation Worker rendered and visually validated the model's structured slide specification.",
      },
      semanticRepairRounds: 0,
      deferSessionTerminalization: true,
    });
    return {
      ok: true,
      artifact_id: persisted.artifactId,
      output_name: result.outputName,
      download_url: `/api/sessions/${encodeURIComponent(input.sessionId)}/artifacts/${encodeURIComponent(persisted.artifactId)}/download`,
      validation: result.validation,
      sha256: result.sha256,
      message: "The editable PPTX was rendered, checked slide-by-slide, and persisted as a Task artifact. Reference the returned download_url; do not create a second OOXML file manually.",
    };
  }

  async function createConversationStructuredWorkerArtifact(input: {
    signal?: AbortSignal;
    session: SessionRecord;
    sessionId: string;
    userText: string;
    actionId: string;
    outputName: string;
    title: string;
    content: string;
    extension: "docx" | "xlsx" | "pdf";
    artifactLabel: string;
    sourceSelectionReason: string;
    fallbackReason: string;
    successMessage: string;
  }): Promise<Record<string, unknown>> {
    const outputName = sanitizeGeneratedFileName(input.outputName, `artifact.${input.extension}`);
    if (!outputName.toLocaleLowerCase().endsWith(`.${input.extension}`)) {
      throw new ArtifactWorkerError("artifact_output_name_invalid", `${input.artifactLabel} output_name must end with .${input.extension}.`);
    }
    const replay = completedArtifactReplay(input);
    if (replay) return replay;
    const executeArtifactWorker = options?.artifactWorker?.run || runArtifactWorker;
    const result = await executeArtifactWorker({
      signal: input.signal,
      outputName,
      content: input.content,
      title: input.title,
    });
    const request: ConversationFileDeliverableRequest = {
      operation: "transform",
      outputFormat: "worker",
      sourceAttachmentId: "",
      sourceName: "",
      sourceContentLength: 0,
      sourceSelectionSource: "none",
      sourceSelectionConfidence: 1,
      sourceSelectionReason: input.sourceSelectionReason,
      outputName,
      mimeType: generatedFileMimeType(outputName),
      targetLanguage: null,
      userInstruction: input.userText,
    };
    const persisted = await persistConversationArtifactWorkerDeliverable({
      session: input.session,
      sessionId: input.sessionId,
      userText: input.userText,
      request,
      result,
      actionId: input.actionId,
      evidence: {
        response_source: "deterministic_fallback",
        fallback_reason: input.fallbackReason,
      },
      semanticRepairRounds: 0,
      deferSessionTerminalization: true,
    });
    if (input.extension === "xlsx") {
      const artifact = listSessionAttachments(input.sessionId).find(item => item.attachment_id === persisted.artifactId);
      if (artifact) {
        artifact.metadata = { ...artifact.metadata, generated_spreadsheet_preview_json: input.content };
        saveSessionAttachment(artifact);
      }
    }
    return {
      ok: true,
      artifact_id: persisted.artifactId,
      output_name: result.outputName,
      download_url: `/api/sessions/${encodeURIComponent(input.sessionId)}/artifacts/${encodeURIComponent(persisted.artifactId)}/download`,
      validation: result.validation,
      sha256: result.sha256,
      message: input.successMessage,
    };
  }

  async function createConversationDocumentArtifact(input: {
    signal?: AbortSignal;
    session: SessionRecord;
    sessionId: string;
    userText: string;
    actionId: string;
    outputName: string;
    title: string;
    contentMarkdown: string;
  }): Promise<Record<string, unknown>> {
    return createConversationStructuredWorkerArtifact({
      ...input,
      content: input.contentMarkdown,
      extension: "docx",
      artifactLabel: "Document",
      sourceSelectionReason: "The Document Skill supplied complete Markdown source content.",
      fallbackReason: "The approved Artifact Worker rendered and validated the model's Markdown document source.",
      successMessage: "The editable DOCX was rendered, validated, and persisted as a Task artifact. Reference the returned download_url; do not create a second OOXML file manually.",
    });
  }

  async function createConversationSpreadsheetArtifact(input: {
    signal?: AbortSignal;
    session: SessionRecord;
    sessionId: string;
    userText: string;
    actionId: string;
    outputName: string;
    title: string;
    sheet?: Record<string, unknown>;
    sheets?: Array<Record<string, unknown>>;
  }): Promise<Record<string, unknown>> {
    return createConversationStructuredWorkerArtifact({
      ...input,
      content: JSON.stringify(input.sheets ? { sheets: input.sheets } : input.sheet),
      extension: "xlsx",
      artifactLabel: "Spreadsheet",
      sourceSelectionReason: "The Spreadsheet Skill supplied a structured columns/rows sheet specification.",
      fallbackReason: "The approved Artifact Worker rendered and validated the model's structured sheet specification.",
      successMessage: "The XLSX workbook was rendered, validated, and persisted as a Task artifact. Reference the returned download_url; do not create a second OOXML file manually.",
    });
  }

  async function createConversationPdfArtifact(input: {
    signal?: AbortSignal;
    session: SessionRecord;
    sessionId: string;
    userText: string;
    actionId: string;
    outputName: string;
    title: string;
    contentMarkdown: string;
  }): Promise<Record<string, unknown>> {
    return createConversationStructuredWorkerArtifact({
      ...input,
      content: input.contentMarkdown,
      extension: "pdf",
      artifactLabel: "PDF",
      sourceSelectionReason: "The PDF Skill supplied complete Markdown source content.",
      fallbackReason: "The approved Artifact Worker rendered and validated the model's Markdown PDF source.",
      successMessage: "The PDF was rendered, validated, and persisted as a Task artifact. Reference the returned download_url; do not create a second PDF manually.",
    });
  }

  async function prepareConversationArtifactWorkerDeliverable(input: {
    session: SessionRecord;
    sessionId: string;
    userText: string;
    request: ConversationFileDeliverableRequest;
    turnRequestId?: string | null;
    signal?: AbortSignal;
    initialEvidence: ConversationProviderEvidence | {
      response_source: "deterministic_fallback";
      fallback_reason: string;
    };
    sharedGeneratedContent?: {
      content: string;
      evidence: ConversationProviderEvidence | {
        response_source: "deterministic_fallback";
        fallback_reason: string;
      };
      semanticRepairRounds: number;
    } | null;
    onProgress?: (summary: string) => Promise<void>;
  }): Promise<{
    result: ArtifactWorkerResult;
    evidence: ConversationProviderEvidence | {
      response_source: "deterministic_fallback";
      fallback_reason: string;
    };
    semanticRepairRounds: number;
    generatedContent: string;
  }> {
    const sourceAttachment = input.request.sourceAttachmentId
      ? listSessionAttachments(input.sessionId).find(
          (attachment) => attachment.attachment_id === input.request.sourceAttachmentId,
        ) || null
      : null;
    const sourceContent = sourceAttachment
      ? conversationFileBinaryContent(input.sessionId, sourceAttachment)
      : null;
    const deterministicConversion = !!sourceAttachment && FILE_CONVERSION_ACTION_PATTERN.test(input.userText);
    const rerenderRequested = !!sourceAttachment && (
      FILE_REGENERATION_ACTION_PATTERN.test(input.userText) ||
      FILE_ARTIFACT_QUALITY_REPAIR_PATTERN.test(input.userText)
    );
    const preferSourceConversion = deterministicConversion && !!sourceAttachment &&
      canPreferArtifactSourceConversion(sourceAttachment.name, input.request.outputName);
    const persistedSourceText = sourceAttachment
      ? conversationFileContent(sourceAttachment).replaceAll("\0", "").trim()
      : "";
    const inlineSource = !sourceAttachment && /\.(?:pdf|docx)$/iu.test(input.request.outputName)
      ? verbatimMarkdownContent(input.userText) : null;
    const deterministicRerender = Boolean(inlineSource) || rerenderRequested && persistedSourceText.length >= 16;
    let generatedContent = input.sharedGeneratedContent?.content || inlineSource || persistedSourceText;
    const executeArtifactWorker = options?.artifactWorker?.run || runArtifactWorker;
    let extractedSourceContent: string | null = null;
    let semanticRepairRounds = input.sharedGeneratedContent?.semanticRepairRounds || 0;
    let evidence = input.sharedGeneratedContent?.evidence || input.initialEvidence;
    if (!input.sharedGeneratedContent && !deterministicConversion && !deterministicRerender) {
      if (sourceAttachment && !rerenderRequested && !generatedContent.trim() && sourceContent?.length) {
        await input.onProgress?.(`Extracting source content for ${input.request.outputName}`);
        const extracted = await executeArtifactWorker({
          signal: input.signal,
          outputName: sourceAttachment.name,
          sourceName: sourceAttachment.name,
          sourceContent,
          preferSourceConversion: true,
          title: path.basename(sourceAttachment.name, path.extname(sourceAttachment.name)),
        });
        extractedSourceContent = extracted.extractedText;
        if (!extractedSourceContent.trim()) {
          throw new ArtifactWorkerError(
            "artifact_source_extraction_empty",
            "Artifact Worker could not extract readable text from the binary source.",
          );
        }
      }
      await input.onProgress?.(`Generating structured content for ${input.request.outputName}`);
      const contentTimeout = new AbortController();
      const timeout = setTimeout(() => contentTimeout.abort(), 120_000);
      const contentSignal = input.signal
        ? AbortSignal.any([input.signal, contentTimeout.signal])
        : contentTimeout.signal;
      let generated: Awaited<ReturnType<typeof generateConversationFileDeliverable>>;
      try {
        generated = await generateConversationFileDeliverable({
          session: input.session,
          sessionId: input.sessionId,
          request: input.request,
          sourceContentOverride: extractedSourceContent,
          turnRequestId: input.turnRequestId,
          signal: contentSignal,
        });
      } catch (error) {
        if (contentTimeout.signal.aborted && !input.signal?.aborted) {
          throw new ArtifactWorkerError(
            "artifact_content_generation_timeout",
            `The model did not provide source content for ${input.request.outputName} within 120 seconds.`,
          );
        }
        throw error;
      } finally {
        clearTimeout(timeout);
      }
      if (!generated.file) {
        throw new ArtifactWorkerError(
          "artifact_content_incomplete",
          `The model did not provide complete source content for ${input.request.outputName}.`,
        );
      }
      generatedContent = generated.file.content;
      semanticRepairRounds = generated.semanticRepairRounds;
      evidence = generated.evidence;
    }
    await input.onProgress?.(`Rendering and validating ${input.request.outputName}`);
    const result = await executeArtifactWorker({
      signal: input.signal,
      outputName: input.request.outputName,
      content: generatedContent,
      sourceName: sourceAttachment?.name || null,
      sourceContent,
      preferSourceConversion,
      title: path.basename(input.request.outputName, path.extname(input.request.outputName)),
    });
    return { result, evidence, semanticRepairRounds, generatedContent };
  }

  return { generateConversationFileDeliverable, createConversationPresentationArtifact, createConversationStructuredWorkerArtifact, createConversationDocumentArtifact, createConversationSpreadsheetArtifact, createConversationPdfArtifact, prepareConversationArtifactWorkerDeliverable };
}
