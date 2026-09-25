import type {
  MissionDetailResponse,
  MissionListItem,
  MissionProjection,
  MissionSpecContract,
  MissionSpecSummary,
  MissionSnapshot,
  MissionView,
  SessionDetailResponse,
} from "./types";

type MissionProjectionCarrier = {
  mission_projection?: MissionProjection | null;
  mission_spec?: MissionSpecSummary | null;
  mission_spec_contract?: MissionSpecContract | null;
  mission_snapshot?: MissionSnapshot | null;
  mission_view?: MissionView | null;
  mission?: {
    mission_projection?: MissionProjection | null;
    mission_spec?: MissionSpecSummary | null;
    mission_spec_contract?: MissionSpecContract | null;
    mission_snapshot?: MissionSnapshot | null;
    mission_view?: MissionView | null;
  } | null;
};

export type MissionProjectionSource =
  | MissionListItem
  | MissionDetailResponse
  | SessionDetailResponse
  | MissionProjectionCarrier
  | null
  | undefined;

function carrier(value: MissionProjectionSource): MissionProjectionCarrier | null {
  return value && typeof value === "object" ? value : null;
}

/**
 * Read the canonical projection first and keep all legacy compatibility in one
 * boundary. New screens should use missionSpecOf/missionViewOf instead of
 * reaching into mission_* fields directly.
 */
export function missionProjectionOf(value: MissionProjectionSource): MissionProjection | null {
  const source = carrier(value);
  return source?.mission_projection || source?.mission?.mission_projection || null;
}

export function missionSpecOf(value: MissionProjectionSource): MissionSpecSummary | MissionSpecContract | null {
  const source = carrier(value);
  const projection = missionProjectionOf(value);
  return projection?.spec
    || source?.mission_spec
    || source?.mission?.mission_spec
    || source?.mission_spec_contract
    || source?.mission?.mission_spec_contract
    || source?.mission_snapshot?.spec
    || source?.mission?.mission_snapshot?.spec
    || null;
}

export function missionViewOf(value: MissionProjectionSource): MissionView | null {
  const source = carrier(value);
  const projection = missionProjectionOf(value);
  return projection?.view
    || source?.mission_view
    || source?.mission?.mission_view
    || null;
}
