import { createHash } from "node:crypto";

import fs from "node:fs";

import path from "node:path";

import {
  publishTaskArtifact,
  resolvePublishedSessionArtifactPath,
  stageTaskArtifact,
  versionedArtifactFileName,
} from "./durable-artifact-publisher.js";

import { listSessionMessages } from "./session-message-store.js";

import { listSessionAttachments } from "./session-attachment-store.js";

import type { SessionRecord } from "./types.js";

import { isPlainObject } from "./utils.js";

import type { ConversationFileAttachment, ConversationFileDeliverableRequest } from './conversation-artifact-types.js';

import { CONVERSATION_TARGET_LANGUAGES } from './conversation-artifact-naming.js';



export function publishVersionedConversationArtifact(input: {
  sessionId: string;
  session: SessionRecord;
  requestedName: string;
  content: Buffer;
}): {
  outputName: string;
  published: ReturnType<typeof publishTaskArtifact>;
  staged: ReturnType<typeof stageTaskArtifact>;
} {
  const reservedFileNames = listSessionAttachments(input.sessionId)
    .filter((attachment) =>
      attachment.kind === "generated_output" ||
      attachment.metadata?.source === "conversation_generated_output")
    .map((attachment) => attachment.name);
  const sessionOutputName = versionedArtifactFileName(input.requestedName, reservedFileNames);
  const metadata = isPlainObject(input.session.metadata) ? input.session.metadata : {};
  const autonomyMode = metadata.autonomy_mode === "autopilot"
    ? "autopilot"
    : metadata.autonomy_mode === "review_first"
      ? "review_first"
      : "assisted";
  const latestUserMessage = [...listSessionMessages(input.sessionId)]
    .reverse()
    .find((message) => message.role === "user" && message.kind === "text");
  const batchId = latestUserMessage?.message_id || `artifact-batch:${input.sessionId}:${input.session.updated_at}`;
  const published = autonomyMode === "autopilot"
    ? publishTaskArtifact({
        sessionId: input.sessionId,
        fileName: input.requestedName,
        content: input.content,
        overwrite: false,
        reservedFileNames,
      })
    : null;
  const staged = autonomyMode !== "autopilot"
    ? stageTaskArtifact({
        sessionId: input.sessionId,
        fileName: input.requestedName,
        content: input.content,
        batchId,
        overwrite: false,
        reservedFileNames,
      })
    : null;
  return {
    outputName: published
      ? path.basename(published.absolute_path)
      : staged
        ? path.basename(staged.pending_relative_path)
        : sessionOutputName,
    published,
    staged,
  };
}

export function generatedArtifactLanguageCode(
  attachment: ReturnType<typeof listSessionAttachments>[number],
): string | null {
  const metadataCode = typeof attachment.metadata?.target_language_code === "string"
    ? attachment.metadata.target_language_code.trim().toLocaleLowerCase()
    : "";
  if (metadataCode) return metadataCode;
  const leaf = normalizeGeneratedArtifactName(attachment.name);
  const dot = leaf.lastIndexOf(".");
  const base = dot > 0 ? leaf.slice(0, dot) : leaf;
  const aliases: Array<{ code: string; values: string[] }> = [
    { code: "zh", values: ["zh", "cn", "chinese"] },
    { code: "en", values: ["en", "eng", "english"] },
    { code: "fr", values: ["fr", "fra", "french"] },
    { code: "de", values: ["de", "deu", "german"] },
    { code: "ja", values: ["ja", "jp", "japanese"] },
    { code: "ko", values: ["ko", "kr", "korean"] },
    { code: "es", values: ["es", "spa", "spanish"] },
    { code: "pt", values: ["pt", "por", "portuguese"] },
    { code: "ru", values: ["ru", "rus", "russian"] },
    { code: "it", values: ["it", "ita", "italian"] },
  ];
  return aliases.find(({ values }) =>
    values.some((value) => base === value || base.endsWith(`-${value}`) || base.endsWith(`_${value}`) || base.endsWith(`.${value}`)),
  )?.code || null;
}

export function conversationFileContent(attachment: ConversationFileAttachment): string {
  return String(
    attachment.metadata.generated_text_content ||
      attachment.metadata.desktop_text_content ||
      attachment.metadata.uploaded_text_content ||
      "",
  );
}

export function conversationFileBinaryContent(
  sessionId: string,
  attachment: ConversationFileAttachment,
): Buffer | null {
  const binaryBase64 = typeof attachment.metadata?.generated_binary_content_base64 === "string"
    ? attachment.metadata.generated_binary_content_base64
    : typeof attachment.metadata?.uploaded_binary_content_base64 === "string"
      ? attachment.metadata.uploaded_binary_content_base64
      : "";
  if (binaryBase64) {
    try {
      const content = Buffer.from(binaryBase64, "base64");
      if (content.length) return content;
    } catch {
      // Fall through to the published or textual source.
    }
  }
  const publishedPath = resolvePublishedSessionArtifactPath(sessionId, attachment);
  if (publishedPath) {
    try {
      const content = fs.readFileSync(publishedPath);
      if (content.length) return content;
    } catch {
      // The attachment text remains a safe fallback when publication disappeared.
    }
  }
  const text = conversationFileContent(attachment);
  return text ? Buffer.from(text, "utf8") : null;
}

export function conversationFileHasSource(attachment: ConversationFileAttachment): boolean {
  return !!conversationFileContent(attachment).trim() ||
    (typeof attachment.metadata?.generated_binary_content_base64 === "string" &&
      attachment.metadata.generated_binary_content_base64.length > 0) ||
    (typeof attachment.metadata?.uploaded_binary_content_base64 === "string" &&
      attachment.metadata.uploaded_binary_content_base64.length > 0);
}

export function conversationFileCandidates(sessionId: string): ConversationFileAttachment[] {
  const latestByName = new Map<string, ConversationFileAttachment>();
  for (const attachment of listSessionAttachments(sessionId)) {
    if (!conversationFileHasSource(attachment)) continue;
    latestByName.set(normalizeGeneratedArtifactName(attachment.name), attachment);
  }
  return [...latestByName.values()];
}

export function listSessionInputAttachments(sessionId: string) {
  return listSessionAttachments(sessionId).filter(
    (attachment) =>
      attachment.kind !== "generated_output" &&
      attachment.metadata?.source !== "conversation_generated_output",
  );
}

export function isConversationGeneratedArtifact(
  attachment: ReturnType<typeof listSessionAttachments>[number],
): boolean {
  return (
    attachment.kind === "generated_output" &&
    attachment.metadata?.source === "conversation_generated_output" &&
    typeof attachment.metadata?.generated_text_content === "string"
  );
}

export function normalizeGeneratedArtifactName(value: string): string {
  return value.trim().replaceAll("\\", "/").split("/").pop()?.toLocaleLowerCase() || "";
}

export function normalizeGeneratedArtifactFamilyName(value: string): string {
  const normalizedName = normalizeGeneratedArtifactName(value);
  const extension = path.extname(normalizedName);
  const stem = path.basename(normalizedName, extension).replace(/_v[1-9]\d*$/iu, "");
  return `${stem}${extension}`;
}

export function generatedArtifactFamilyId(
  attachment: ReturnType<typeof listSessionAttachments>[number],
): string | null {
  return typeof attachment.metadata?.artifact_family_id === "string" && attachment.metadata.artifact_family_id.trim()
    ? attachment.metadata.artifact_family_id.trim()
    : null;
}

export function listGeneratedArtifactVersions(
  sessionId: string,
  artifact: ReturnType<typeof listSessionAttachments>[number],
) {
  const familyId = generatedArtifactFamilyId(artifact);
  const normalizedName = normalizeGeneratedArtifactFamilyName(artifact.name);
  return listSessionAttachments(sessionId).filter((attachment) => {
    if (!isConversationGeneratedArtifact(attachment)) return false;
    return familyId
      ? generatedArtifactFamilyId(attachment) === familyId
      : normalizeGeneratedArtifactFamilyName(attachment.name) === normalizedName;
  });
}

export function conversationArtifactFamilyId(
  sessionId: string,
  requestedName: string,
  request: ConversationFileDeliverableRequest,
): string {
  const attachments = listSessionAttachments(sessionId);
  const source = request.sourceAttachmentId
    ? attachments.find((attachment) => attachment.attachment_id === request.sourceAttachmentId)
    : null;
  const sourceFamily = source ? generatedArtifactFamilyId(source) : null;
  if (
    source && sourceFamily &&
    request.operation === "modify" &&
    path.extname(source.name).toLocaleLowerCase() === path.extname(requestedName).toLocaleLowerCase()
  ) {
    return sourceFamily;
  }
  const normalizedName = normalizeGeneratedArtifactFamilyName(requestedName);
  const matching = attachments.find((attachment) =>
    isConversationGeneratedArtifact(attachment) &&
    normalizeGeneratedArtifactFamilyName(attachment.name) === normalizedName &&
    String(attachment.metadata?.source_attachment_id || "") === request.sourceAttachmentId &&
    String(attachment.metadata?.target_language_code || "") ===
      String(CONVERSATION_TARGET_LANGUAGES.find((language) => language.label === request.targetLanguage)?.code || ""),
  );
  const existingFamily = matching ? generatedArtifactFamilyId(matching) : null;
  if (existingFamily) return existingFamily;
  const basis = [
    sessionId,
    normalizedName,
    request.sourceAttachmentId || request.sourceName || "new",
    request.operation,
    request.targetLanguage || "",
  ].join("\n");
  return `artifact-family:${createHash("sha256").update(basis).digest("hex").slice(0, 24)}`;
}

export type GeneratedArtifactDiffLine = {
  type: "context" | "added" | "removed";
  text: string;
  old_line: number | null;
  new_line: number | null;
};

export function buildGeneratedArtifactDiff(baseContent: string, targetContent: string): {
  lines: GeneratedArtifactDiffLine[];
  additions: number;
  deletions: number;
} {
  const baseLines = baseContent.replaceAll("\r\n", "\n").split("\n");
  const targetLines = targetContent.replaceAll("\r\n", "\n").split("\n");
  const commonPrefix: GeneratedArtifactDiffLine[] = [];
  let prefixLength = 0;
  while (
    prefixLength < baseLines.length &&
    prefixLength < targetLines.length &&
    baseLines[prefixLength] === targetLines[prefixLength]
  ) {
    commonPrefix.push({
      type: "context",
      text: baseLines[prefixLength] || "",
      old_line: prefixLength + 1,
      new_line: prefixLength + 1,
    });
    prefixLength += 1;
  }

  let baseSuffix = baseLines.length - 1;
  let targetSuffix = targetLines.length - 1;
  while (
    baseSuffix >= prefixLength &&
    targetSuffix >= prefixLength &&
    baseLines[baseSuffix] === targetLines[targetSuffix]
  ) {
    baseSuffix -= 1;
    targetSuffix -= 1;
  }

  const oldMiddle = baseLines.slice(prefixLength, baseSuffix + 1);
  const newMiddle = targetLines.slice(prefixLength, targetSuffix + 1);
  const cellCount = (oldMiddle.length + 1) * (newMiddle.length + 1);
  const lines: GeneratedArtifactDiffLine[] = [...commonPrefix];
  let additions = 0;
  let deletions = 0;

  if (cellCount <= 4_000_000) {
    const table = Array.from({ length: oldMiddle.length + 1 }, () =>
      new Uint32Array(newMiddle.length + 1),
    );
    for (let oldIndex = oldMiddle.length - 1; oldIndex >= 0; oldIndex -= 1) {
      for (let newIndex = newMiddle.length - 1; newIndex >= 0; newIndex -= 1) {
        table[oldIndex]![newIndex] = oldMiddle[oldIndex] === newMiddle[newIndex]
          ? table[oldIndex + 1]![newIndex + 1]! + 1
          : Math.max(table[oldIndex + 1]![newIndex]!, table[oldIndex]![newIndex + 1]!);
      }
    }
    let oldIndex = 0;
    let newIndex = 0;
    while (oldIndex < oldMiddle.length || newIndex < newMiddle.length) {
      if (
        oldIndex < oldMiddle.length &&
        newIndex < newMiddle.length &&
        oldMiddle[oldIndex] === newMiddle[newIndex]
      ) {
        lines.push({
          type: "context",
          text: oldMiddle[oldIndex] || "",
          old_line: prefixLength + oldIndex + 1,
          new_line: prefixLength + newIndex + 1,
        });
        oldIndex += 1;
        newIndex += 1;
      } else if (
        newIndex < newMiddle.length &&
        (oldIndex >= oldMiddle.length || table[oldIndex]![newIndex + 1]! >= table[oldIndex + 1]![newIndex]!)
      ) {
        lines.push({
          type: "added",
          text: newMiddle[newIndex] || "",
          old_line: null,
          new_line: prefixLength + newIndex + 1,
        });
        additions += 1;
        newIndex += 1;
      } else {
        lines.push({
          type: "removed",
          text: oldMiddle[oldIndex] || "",
          old_line: prefixLength + oldIndex + 1,
          new_line: null,
        });
        deletions += 1;
        oldIndex += 1;
      }
    }
  } else {
    for (let index = 0; index < oldMiddle.length; index += 1) {
      lines.push({
        type: "removed",
        text: oldMiddle[index] || "",
        old_line: prefixLength + index + 1,
        new_line: null,
      });
      deletions += 1;
    }
    for (let index = 0; index < newMiddle.length; index += 1) {
      lines.push({
        type: "added",
        text: newMiddle[index] || "",
        old_line: null,
        new_line: prefixLength + index + 1,
      });
      additions += 1;
    }
  }

  const suffixLength = baseLines.length - baseSuffix - 1;
  for (let index = 0; index < suffixLength; index += 1) {
    lines.push({
      type: "context",
      text: baseLines[baseSuffix + index + 1] || "",
      old_line: baseSuffix + index + 2,
      new_line: targetSuffix + index + 2,
    });
  }
  return { lines, additions, deletions };
}

export function generatedArtifactPublicMetadata(
  artifact: ReturnType<typeof listSessionAttachments>[number],
  version: number,
) {
  return {
    artifact_id: artifact.attachment_id,
    session_id: artifact.session_id,
    name: artifact.name,
    storage_uri: artifact.storage_uri,
    mime_type: artifact.mime_type,
    size_bytes: artifact.size_bytes,
    summary: artifact.summary,
    created_at: artifact.created_at,
    source_attachment_id:
      typeof artifact.metadata?.source_attachment_id === "string"
        ? artifact.metadata.source_attachment_id
        : null,
    source_selection_source:
      typeof artifact.metadata?.source_selection_source === "string"
        ? artifact.metadata.source_selection_source
        : null,
    source_selection_confidence:
      typeof artifact.metadata?.source_selection_confidence === "number"
        ? artifact.metadata.source_selection_confidence
        : null,
    artifact_family_id: generatedArtifactFamilyId(artifact),
    has_previous_version: version > 1,
    version,
  };
}
