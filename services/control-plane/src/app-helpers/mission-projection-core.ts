import { type MissionWorkspaceProjection } from "../mission-workspace.js";
import { synchronizeAndMaterializeMission, type MissionMaterializerSource } from "../mission-materializer.js";

export function buildMaterializedMissionProjection(
  input: MissionMaterializerSource,
): MissionWorkspaceProjection {
  return synchronizeAndMaterializeMission(input).projection;
}
