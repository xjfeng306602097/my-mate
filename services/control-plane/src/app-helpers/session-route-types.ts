export type PersistedMissionRouteState = {
  active_revision: number | null;
  active_option: "primary" | "alternative" | null;
  latest_revision: number | null;
  latest_option: "primary" | "alternative" | null;
  confirmed_revision: number | null;
  confirmed_option: "primary" | "alternative" | null;
  selected_template_id: string | null;
  selected_template_name: string | null;
  alternative_available: boolean;
  stale: boolean;
  stale_reason: string | null;
};

export type PersistedMissionRevisionLineage = {
  source_revision: number | null;
  source_option: "primary" | "alternative" | null;
  latest_revision: number | null;
  confirmed_revision: number | null;
  confirmed_option: "primary" | "alternative" | null;
};

export type SessionListVisibility = "active" | "archived" | "hidden" | "all";

export type SessionListFilters = {
  query: string | null;
  status: string | null;
  visibility: SessionListVisibility;
  includeArchived: boolean;
  includeHidden: boolean;
};
