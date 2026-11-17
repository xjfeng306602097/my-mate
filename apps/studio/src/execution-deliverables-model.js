export function buildExecutionDeliverables(detail, { getWorkspaceMissionSpec, normalizeWorkspaceKey, formatWorkspaceLabel }) {
  const spec = getWorkspaceMissionSpec(detail);
  const requestedOutputs = Array.isArray(spec?.requestedOutputs) ? spec.requestedOutputs : [];
  const missionOutputs = Array.isArray(detail?.mission_snapshot?.outputs)
    ? detail.mission_snapshot.outputs
    : [];
  const artifacts = Array.isArray(detail?.artifacts) ? detail.artifacts : [];
  const items = [];
  const seen = new Set();

  for (const output of missionOutputs) {
    const artifactMessage = output.latestArtifactMessageId
      ? (detail?.messages || []).find(
          (message) =>
            message.message_id === output.latestArtifactMessageId &&
            message.kind === "artifact_card",
        )
      : null;
    const artifactContent = artifactMessage?.content || {};
    const title = output.title || output.key || output.name || "Deliverable";
    const key = normalizeWorkspaceKey(title);
    seen.add(key);
    items.push({
      key,
      title,
      status: artifactContent.publication_status === "pending_review"
        ? "waiting_human"
        : output.status || "requested",
      summary: output.summary || "Tracked from mission output projection.",
      detail: artifactContent.publication_status === "pending_review"
        ? `Waiting to save: ${artifactContent.pending_relative_path || title}`
        : Array.isArray(output.detailLines) ? output.detailLines[0] || "" : "",
      uri: output.storage_uri || output.storageUri || artifactContent.storage_uri || "",
      artifactId: artifactContent.artifact_id || output.latestGeneratedArtifactId || "",
      mimeType: artifactContent.mime_type || "",
      artifactCount: Array.isArray(output.artifacts) ? output.artifacts.length : 0,
      hasPreviousVersion: artifactContent.has_previous_version === true,
      source: "mission-output",
    });
  }

  for (const artifact of artifacts) {
    const title =
      artifact.name ||
      artifact.kind ||
      artifact.type ||
      artifact.artifact_id ||
      "Artifact";
    const key = normalizeWorkspaceKey(title);
    const detailKey = normalizeWorkspaceKey(artifact.kind || artifact.type || "");
    if (seen.has(key) || (detailKey && seen.has(detailKey))) {
      continue;
    }
    seen.add(key);
    items.push({
      key,
      title,
      status: "returned",
      summary: artifact.summary || "Generated output from the latest run.",
      detail: artifact.kind || artifact.type || "",
      uri: artifact.storage_uri || artifact.path || "",
      artifactId: artifact.artifact_id || "",
      mimeType: artifact.mime_type || "",
      artifactCount: 1,
      hasPreviousVersion: artifact.has_previous_version === true || Number(artifact.version || 1) > 1,
      source: "artifact",
    });
  }

  for (const message of [...(detail?.messages || [])].reverse()) {
    if (message.kind !== "artifact_card") continue;
    const content = message.content || {};
    const title = content.name || content.artifact_id || "Generated output";
    const key = normalizeWorkspaceKey(title);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      key,
      title,
      status: content.publication_status === "pending_review" ? "waiting_human" : "returned",
      summary: content.publication_status === "pending_review"
        ? "Generated and verified. Review and save it from this Task or Inbox."
        : content.summary || "Generated output from the task conversation.",
      detail: content.publication_status === "pending_review"
        ? content.pending_relative_path || content.mime_type || ""
        : content.mime_type || "",
      uri: content.storage_uri || "",
      artifactId: content.artifact_id || "",
      mimeType: content.mime_type || "",
      artifactCount: 1,
      hasPreviousVersion: content.has_previous_version === true || Number(content.version || 1) > 1,
      source: "artifact-message",
    });
  }

  for (const output of requestedOutputs) {
    const key = normalizeWorkspaceKey(output);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      key,
      title: formatWorkspaceLabel(output),
      status: "requested",
      summary: "Requested by the mission contract and still waiting for a returned output.",
      detail: "",
      uri: "",
      artifactCount: 0,
      source: "requested-output",
    });
  }

  return items;
}
