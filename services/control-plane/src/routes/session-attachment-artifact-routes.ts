import type { SessionRecord } from "../types.js";
import { getSession } from "../session-store.js";
import { buildRouteCompareSummary } from "../route-compare.js";
import { listSessionMessages } from "../session-message-store.js";
import { getSingleParam, getPositiveNumberQueryParam, getRouteCompareOptionQueryParam } from "../app-helpers/request-helpers.js";
import { saveSession } from "../session-store.js";
import { listSessionInputAttachments, isConversationGeneratedArtifact, listGeneratedArtifactVersions, generatedArtifactPublicMetadata, generatedArtifactFamilyId, normalizeGeneratedArtifactFamilyName, buildGeneratedArtifactDiff } from "../conversation-artifact-sources.js";
import { isCreateSessionAttachmentBody } from "../app-request-validators.js";
import { createSessionAttachment, listSessionAttachments } from "../session-attachment-store.js";
import { nowIso } from "../utils.js";
import { resolvePublishedSessionArtifactPath } from "../durable-artifact-publisher.js";
import { getConversationAction } from "../conversation-action-store.js";
import { parseSpreadsheetPayload } from "../conversation-artifact-contract.js";
import type { Express, Request, Response } from "express";

export interface SessionAttachmentArtifactRoutesDependencies {
  getSessionMetadataObject: (session: SessionRecord) => Record<string, unknown>;
}

export function registerSessionAttachmentArtifactRoutes(app: Express, dependencies: SessionAttachmentArtifactRoutesDependencies): void {
  const {
    getSessionMetadataObject,
  } = dependencies;

  app.get("/api/sessions/:sessionId/attachments", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }

    if (!getSession(sessionId)) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }

    return res.json({
      items: listSessionInputAttachments(sessionId),
    });
  });

  app.post("/api/sessions/:sessionId/attachments", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }
    if (!isCreateSessionAttachmentBody(req.body)) {
      return res.status(400).json({
        code: "invalid_request",
        message: "storage_uri is required; attachment metadata fields must use supported types.",
      });
    }

    const session = getSession(sessionId);
    if (!session) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }

    const attachment = createSessionAttachment({
      sessionId,
      request: req.body,
    });
    const attachments = listSessionInputAttachments(sessionId);
    const timestamp = nowIso();
    session.updated_at = timestamp;
    session.metadata = {
      ...getSessionMetadataObject(session),
      attachment_count: attachments.length,
      latest_attachment_at: attachment.created_at,
    };
    saveSession(session);

    return res.status(201).json({
      attachment,
      items: attachments,
    });
  });

  app.get("/api/sessions/:sessionId/artifacts/:artifactId/download", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const artifactId = getSingleParam(req.params.artifactId);
    if (!sessionId || !artifactId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId and artifactId are required.",
      });
    }
    const session = getSession(sessionId);
    if (!session) {
      return res.status(404).json({ code: "not_found", message: "Session not found." });
    }
    const artifact = listSessionAttachments(sessionId).find(
      (item) => item.attachment_id === artifactId &&
        item.kind === "generated_output" &&
        item.metadata?.source === "conversation_generated_output",
    );
    const content = artifact?.metadata?.generated_text_content;
    if (!artifact || typeof content !== "string") {
      return res.status(404).json({ code: "not_found", message: "Generated artifact not found." });
    }
    const binaryBase64 = typeof artifact.metadata?.generated_binary_content_base64 === "string"
      ? artifact.metadata.generated_binary_content_base64
      : "";
    const fallbackName = artifact.name.replace(/[^a-z0-9._-]+/giu, "-") || "generated-output.txt";
    res.setHeader("content-type", artifact.mime_type || "text/plain; charset=utf-8");
    const disposition = getSingleParam(req.query.inline) === "1" ? "inline" : "attachment";
    res.setHeader(
      "content-disposition",
      `${disposition}; filename="${fallbackName.replace(/[^\x20-\x7e]/gu, "_")}"; filename*=UTF-8''${encodeURIComponent(artifact.name)}`,
    );
    res.setHeader("cache-control", "private, no-store");
    const publishedPath = resolvePublishedSessionArtifactPath(sessionId, artifact);
    if (publishedPath) return res.sendFile(publishedPath);
    return res.send(binaryBase64 ? Buffer.from(binaryBase64, "base64") : content);
  });

  app.get("/api/sessions/:sessionId/artifacts/:artifactId/preview", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const artifactId = getSingleParam(req.params.artifactId);
    if (!sessionId || !artifactId) {
      return res.status(400).json({ code: "invalid_request", message: "sessionId and artifactId are required." });
    }
    if (!getSession(sessionId)) {
      return res.status(404).json({ code: "not_found", message: "Session not found." });
    }
    const artifact = listSessionAttachments(sessionId).find(
      (item) => item.attachment_id === artifactId && isConversationGeneratedArtifact(item),
    );
    if (!artifact) {
      return res.status(404).json({ code: "not_found", message: "Generated artifact not found." });
    }
    const previewBase64 = typeof artifact.metadata?.generated_preview_pdf_base64 === "string"
      ? artifact.metadata.generated_preview_pdf_base64
      : "";
    const binaryBase64 = typeof artifact.metadata?.generated_binary_content_base64 === "string"
      ? artifact.metadata.generated_binary_content_base64
      : "";
    const isPdf = artifact.mime_type?.toLowerCase() === "application/pdf";
    const preview = previewBase64
      ? Buffer.from(previewBase64, "base64")
      : isPdf && binaryBase64
        ? Buffer.from(binaryBase64, "base64")
        : null;
    if (!preview?.length || preview.subarray(0, 5).toString("ascii") !== "%PDF-") {
      return res.status(404).json({ code: "preview_not_found", message: "A verified PDF preview is not available." });
    }
    res.setHeader("content-type", "application/pdf");
    res.setHeader("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(`${artifact.name}.preview.pdf`)}`);
    res.setHeader("cache-control", "private, no-store");
    return res.send(preview);
  });

  app.get("/api/sessions/:sessionId/artifacts/:artifactId", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const artifactId = getSingleParam(req.params.artifactId);
    if (!sessionId || !artifactId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId and artifactId are required.",
      });
    }
    if (!getSession(sessionId)) {
      return res.status(404).json({ code: "not_found", message: "Session not found." });
    }
    const artifact = listSessionAttachments(sessionId).find(
      (item) => item.attachment_id === artifactId && isConversationGeneratedArtifact(item),
    );
    const content = artifact?.metadata?.generated_text_content;
    if (!artifact || typeof content !== "string") {
      return res.status(404).json({ code: "not_found", message: "Generated artifact not found." });
    }
    const versions = listGeneratedArtifactVersions(sessionId, artifact);
    const versionIndex = versions.findIndex((item) => item.attachment_id === artifact.attachment_id);
    const previousArtifact = versionIndex > 0 ? versions[versionIndex - 1] : null;
    const workerAction = typeof artifact.metadata?.artifact_worker_action_id === "string"
      ? getConversationAction(sessionId, artifact.metadata.artifact_worker_action_id) : null;
    const spreadsheetPreview = typeof artifact.metadata?.generated_spreadsheet_preview_json === "string"
      ? parseSpreadsheetPayload(artifact.metadata.generated_spreadsheet_preview_json)
      : workerAction?.tool_name === "spreadsheet_create" && workerAction.status === "succeeded" && workerAction.result?.artifact_id === artifactId
        ? parseSpreadsheetPayload(JSON.stringify(workerAction.arguments.sheets ? { sheets: workerAction.arguments.sheets } : workerAction.arguments.sheet)) : null;
    const hasPdfPreview =
      artifact.mime_type?.toLowerCase() === "application/pdf" ||
      (typeof artifact.metadata?.generated_preview_pdf_base64 === "string" &&
        artifact.metadata.generated_preview_pdf_base64.length > 0);
    const downloadUri = `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/download`;
    return res.json({
      artifact: generatedArtifactPublicMetadata(artifact, versionIndex + 1),
      content,
      preview_kind: spreadsheetPreview
        ? "table"
        : hasPdfPreview
          ? "pdf"
        : artifact.mime_type?.toLowerCase().includes("markdown")
          ? "markdown"
          : artifact.metadata?.generated_binary_content_base64
            ? "binary"
            : "text",
      preview_uri: hasPdfPreview
        ? `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/preview`
        : null,
      download_uri: downloadUri,
      table_preview: spreadsheetPreview,
      previous_artifact_id: previousArtifact?.attachment_id || null,
      versions: versions.map((item, index) => generatedArtifactPublicMetadata(item, index + 1)),
    });
  });

  app.get("/api/sessions/:sessionId/artifacts/:artifactId/compare", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    const artifactId = getSingleParam(req.params.artifactId);
    const requestedBaseArtifactId = getSingleParam(req.query.base_artifact_id);
    if (!sessionId || !artifactId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId and artifactId are required.",
      });
    }
    if (!getSession(sessionId)) {
      return res.status(404).json({ code: "not_found", message: "Session not found." });
    }
    const attachments = listSessionAttachments(sessionId);
    const artifact = attachments.find(
      (item) => item.attachment_id === artifactId && isConversationGeneratedArtifact(item),
    );
    if (!artifact) {
      return res.status(404).json({ code: "not_found", message: "Generated artifact not found." });
    }
    const versions = listGeneratedArtifactVersions(sessionId, artifact);
    const versionIndex = versions.findIndex((item) => item.attachment_id === artifact.attachment_id);
    const baseArtifact = requestedBaseArtifactId
      ? attachments.find(
          (item) => item.attachment_id === requestedBaseArtifactId && isConversationGeneratedArtifact(item),
        ) || null
      : versionIndex > 0
        ? versions[versionIndex - 1] || null
        : null;
    if (!baseArtifact) {
      return res.status(404).json({
        code: "base_artifact_not_found",
        message: "No previous generated artifact version is available for comparison.",
      });
    }
    const artifactFamilyId = generatedArtifactFamilyId(artifact);
    const baseFamilyId = generatedArtifactFamilyId(baseArtifact);
    if (
      artifactFamilyId && baseFamilyId
        ? artifactFamilyId !== baseFamilyId
        : normalizeGeneratedArtifactFamilyName(baseArtifact.name) !== normalizeGeneratedArtifactFamilyName(artifact.name)
    ) {
      return res.status(400).json({
        code: "invalid_base_artifact",
        message: "The base artifact must be a version of the same generated file.",
      });
    }
    const baseVersionIndex = versions.findIndex(
      (item) => item.attachment_id === baseArtifact.attachment_id,
    );
    const baseContent = String(baseArtifact.metadata.generated_text_content || "");
    const targetContent = String(artifact.metadata.generated_text_content || "");
    const diff = buildGeneratedArtifactDiff(baseContent, targetContent);
    return res.json({
      base: generatedArtifactPublicMetadata(baseArtifact, baseVersionIndex + 1),
      target: generatedArtifactPublicMetadata(artifact, versionIndex + 1),
      additions: diff.additions,
      deletions: diff.deletions,
      changed: diff.additions > 0 || diff.deletions > 0,
      lines: diff.lines,
    });
  });

  app.get("/api/sessions/:sessionId/compare", (req: Request, res: Response) => {
    const sessionId = getSingleParam(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({
        code: "invalid_request",
        message: "sessionId is required.",
      });
    }

    const session = getSession(sessionId);
    if (!session) {
      return res.status(404).json({
        code: "not_found",
        message: "Session not found.",
      });
    }

    const leftRevision = getPositiveNumberQueryParam(req.query.left_revision);
    const rightRevision = getPositiveNumberQueryParam(req.query.right_revision);
    const leftOption = getRouteCompareOptionQueryParam(req.query.left_option);
    const rightOption = getRouteCompareOptionQueryParam(req.query.right_option);
    const hasExplicitCompareSelector =
      !!getSingleParam(req.query.left_revision) ||
      !!getSingleParam(req.query.right_revision) ||
      !!getSingleParam(req.query.left_option) ||
      !!getSingleParam(req.query.right_option);
    if (
      (getSingleParam(req.query.left_revision) && leftRevision === null) ||
      (getSingleParam(req.query.right_revision) && rightRevision === null) ||
      (getSingleParam(req.query.left_option) && leftOption === null) ||
      (getSingleParam(req.query.right_option) && rightOption === null)
    ) {
      return res.status(400).json({
        code: "invalid_request",
        message:
          "Compare selectors must use positive integer revisions and primary/alternative options.",
      });
    }

    const result = buildRouteCompareSummary({
      session,
      messages: listSessionMessages(sessionId),
      leftRevision,
      leftOption,
      rightRevision,
      rightOption,
    });
    if (!result.ok) {
      if (!hasExplicitCompareSelector && result.code === "route_compare_unavailable") {
        return res.json(null);
      }
      return res.status(result.status).json({
        code: result.code,
        message: result.message,
      });
    }

    return res.json(result.summary);
  });
}
