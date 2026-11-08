/**
 * Memory freshness labels. A recalled fact is only as good as its age, so the
 * model sees when each memory was last confirmed (Claude Code stamps a
 * `modified` time on memory files for the same reason).
 *
 * The frozen core snapshot lives in the stable, cacheable prompt prefix, so it
 * uses the absolute date only; per-turn recall may add a relative age.
 */

function validDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function memoryUpdatedDate(updatedAt: string | null | undefined): string | null {
  return validDate(updatedAt)?.toISOString().slice(0, 10) ?? null;
}

export function memoryRelativeAge(updatedAt: string | null | undefined, now: Date = new Date()): string | null {
  const date = validDate(updatedAt);
  if (!date) return null;
  const days = Math.floor((now.getTime() - date.getTime()) / 86_400_000);
  if (days < 1) return "today";
  if (days < 60) return `${days}d ago`;
  if (days < 730) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

/** `updated=2026-11-05` or `updated=2026-11-05 (3d ago)`; empty when unknown. */
export function memoryAgeField(updatedAt: string | null | undefined, options: { relative?: boolean; now?: Date } = {}): string {
  const date = memoryUpdatedDate(updatedAt);
  if (!date) return "";
  const relative = options.relative ? memoryRelativeAge(updatedAt, options.now) : null;
  return `; updated=${date}${relative ? ` (${relative})` : ""}`;
}

export const MEMORY_FRESHNESS_GUIDANCE = "Dates show when each memory was last updated; when an older memory conflicts with current evidence, trust the evidence.";
