import { listSessionAttachments, saveSessionAttachment } from "./session-attachment-store.js";
import { listSessionMessages, saveSessionMessage } from "./session-message-store.js";
import type { RuntimeWorkspaceChangeSet } from "./runtime/workspace-change-set.js";
import type { SessionAttachmentRecord } from "./types.js";

export function resolveConversationArtifactChangeSet(
  changeSet: RuntimeWorkspaceChangeSet,
  resolution: "published" | "rejected",
): SessionAttachmentRecord[] {
  if (!changeSet.session_id) return [];
  const resolved = listSessionAttachments(changeSet.session_id)
    .filter((attachment) => attachment.metadata?.pending_change_set_id === changeSet.change_set_id)
    .map((attachment) => saveSessionAttachment({
      ...attachment,
      metadata: {
        ...attachment.metadata,
        publication_status: resolution,
        published_relative_path: resolution === "published"
          ? attachment.metadata?.pending_relative_path || null
          : null,
        applied_change_set_id: resolution === "published" ? changeSet.change_set_id : null,
        rejected_change_set_id: resolution === "rejected" ? changeSet.change_set_id : null,
        pending_change_set_id: null,
      },
    }));
  const resolvedById = new Map(resolved.map((attachment) => [attachment.attachment_id, attachment]));
  for (const message of listSessionMessages(changeSet.session_id)) {
    if (message.kind !== "artifact_card") continue;
    const artifactId = typeof message.content.artifact_id === "string" ? message.content.artifact_id : "";
    const attachment = resolvedById.get(artifactId);
    if (!attachment) continue;
    saveSessionMessage({
      ...message,
      content: {
        ...message.content,
        publication_status: resolution,
        published_relative_path: attachment.metadata.published_relative_path || null,
        applied_change_set_id: attachment.metadata.applied_change_set_id || null,
        rejected_change_set_id: attachment.metadata.rejected_change_set_id || null,
        pending_relative_path: attachment.metadata.pending_relative_path || null,
        pending_change_set_id: null,
      },
    });
  }
  return resolved;
}

