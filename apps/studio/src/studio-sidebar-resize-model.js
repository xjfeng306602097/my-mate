export const STUDIO_SIDEBAR_DEFAULT_WIDTH = 272;
export const STUDIO_SIDEBAR_MIN_WIDTH = 220;
export const STUDIO_SIDEBAR_MAX_WIDTH = 440;
export const STUDIO_WORKSPACE_MIN_WIDTH = 480;

export function clampStudioSidebarWidth(value, availableWidth = Number.POSITIVE_INFINITY) {
  const requested = Number.isFinite(Number(value))
    ? Math.round(Number(value))
    : STUDIO_SIDEBAR_DEFAULT_WIDTH;
  const viewportLimit = Number.isFinite(Number(availableWidth))
    ? Math.max(STUDIO_SIDEBAR_MIN_WIDTH, Math.round(Number(availableWidth)) - STUDIO_WORKSPACE_MIN_WIDTH)
    : STUDIO_SIDEBAR_MAX_WIDTH;
  const maximum = Math.min(STUDIO_SIDEBAR_MAX_WIDTH, viewportLimit);
  return Math.max(STUDIO_SIDEBAR_MIN_WIDTH, Math.min(maximum, requested));
}
