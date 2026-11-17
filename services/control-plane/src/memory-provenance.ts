import type { MemorySource, MemorySourceReference } from "./types.js";

const MAX_REFERENCES = 20;

/** Bound the prompt/store footprint while keeping the original and recent sources. */
export function mergeMemorySources(original: MemorySource, incoming: MemorySource, originalAt: string, observedAt = new Date().toISOString()): MemorySource {
  if (!incoming.session_id && !incoming.references?.length) return original;
  if (original.session_id === incoming.session_id && incoming.message_ids.every(id => original.message_ids.includes(id)) && !incoming.references?.length) return original;
  const references: MemorySourceReference[] = original.references?.map(ref => ({ ...ref, message_ids: [...ref.message_ids].slice(-5) })) || (original.session_id
    ? [{ session_id: original.session_id, message_ids: original.message_ids.slice(-5), observed_at: originalAt, title: null }] : []);
  const additions = incoming.references?.length ? incoming.references : incoming.session_id
    ? [{ session_id: incoming.session_id, message_ids: incoming.message_ids, observed_at: observedAt, title: null }] : [];
  let changed = false;
  for (const reference of additions) {
    const existing = references.find(item => item.session_id === reference.session_id);
    if (!existing) { references.push({ ...reference, message_ids: reference.message_ids.slice(-5) }); changed = true; }
    else {
      const ids = [...new Set([...existing.message_ids, ...reference.message_ids])].slice(-5);
      if (ids.join("\0") !== existing.message_ids.join("\0") || !existing.title && reference.title) {
        existing.message_ids = ids; existing.observed_at = reference.observed_at; existing.title ||= reference.title; changed = true;
      }
    }
  }
  if (!changed) return original;
  const truncated = references.length > MAX_REFERENCES || original.references_truncated || incoming.references_truncated;
  return { ...original, references: references.length > MAX_REFERENCES ? [references[0]!, ...references.slice(-(MAX_REFERENCES - 1))] : references,
    ...(truncated ? { references_truncated: true } : {}) };
}
