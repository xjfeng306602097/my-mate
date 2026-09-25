function hasVersionedMissionWorkspaceSnapshot(snapshot) {
  return Boolean(
    snapshot &&
    typeof snapshot.workspace_contract_version === "number" &&
    snapshot.workspace_contract_version > 0,
  );
}

export function missionProjectionOf(value = null) {
  return value?.mission_projection || value?.mission?.mission_projection || null;
}

export function missionSnapshotOf(value = null) {
  return value?.mission_snapshot || value?.mission?.mission_snapshot || null;
}

export function missionSpecContractOf(value = null) {
  const projection = missionProjectionOf(value);
  if (projection?.spec?.executionContract) return projection.spec;
  return value?.mission_spec_contract || value?.mission?.mission_spec_contract || value?.session?.mission_spec_contract || null;
}

export function missionSpecOf(value = null) {
  const projection = missionProjectionOf(value);
  if (projection?.spec) return projection.spec;
  const snapshot = missionSnapshotOf(value);
  if (hasVersionedMissionWorkspaceSnapshot(snapshot)) {
    return snapshot.spec || value?.mission_spec || value?.session?.mission_spec || null;
  }
  return value?.mission_spec || value?.mission?.mission_spec || snapshot?.spec || value?.session?.mission_spec || null;
}

export function missionViewOf(value = null) {
  const projection = missionProjectionOf(value);
  return projection?.view || value?.mission_view || value?.mission?.mission_view || null;
}
