import { extractedHtml, findWebEvidence } from "./web-capabilities.js";

export function compactWebPageEvidence(content: Record<string, unknown>, query?: string, locator?: Record<string, unknown>, researchMetrics?: readonly string[]): Record<string, unknown> | null {
  if (typeof content.content !== "string") return null;
  let readable = content.content;
  let links = Array.isArray(content.links) ? content.links : [];
  if (content.format === "html" || /^\s*(?:<!doctype html|<html[\s>])/iu.test(readable)) {
    try {
      const extracted = extractedHtml(readable, String(content.url || "https://invalid.example/"));
      readable = extracted.content;
      links = extracted.links;
    } catch { /* Keep the original projection if a malformed receipt cannot be parsed. */ }
  }
  const page: Record<string, unknown> = { compacted: true, original_size_bytes: Buffer.byteLength(JSON.stringify(content), "utf8"),
    ...(readable !== content.content ? { excerpt_representation: "readable_html_text" } : {}),
    ...(locator ? { result_locator: locator } : {}) };
  const retainedLinks: unknown[] = [];
  for (const link of links.slice(0, 8)) {
    if (Buffer.byteLength(JSON.stringify([...retainedLinks, link]), "utf8") <= 1_600) retainedLinks.push(link);
  }
  if (retainedLinks.length) page.links = retainedLinks;
  const publicationCandidates = Array.isArray(content.source_index_candidates)
    ? content.source_index_candidates.filter((candidate): candidate is string => typeof candidate === "string").slice(0, 3) : [];
  if (publicationCandidates.length && Buffer.byteLength(JSON.stringify(publicationCandidates), "utf8") <= 900) {
    page.source_index_candidates = publicationCandidates;
  }
  for (const key of ["ok", "code", "url", "title", "source_label", "source_id", "status", "fetched_at", "evidence_kind", "document_format", "truncated",
    "message", "recovery_hint", "fetch_mode",
    "find", "find_match", "find_offset", "find_source_chars", "find_source_truncated", "find_representation", "find_match_kind"]) {
    const value = content[key];
    if (typeof value === "string") page[key] = new TextDecoder().decode(Buffer.from(value).subarray(0, key === "url" ? 2_048 : 300), { stream: true });
    else if (typeof value === "boolean" || typeof value === "number") page[key] = value;
  }
  for (let characters = 1_800; characters >= 200; characters = Math.floor(characters / 2)) {
    if (content.find_match === true && typeof content.find_excerpt === "string" && typeof content.find === "string") {
      page.find_excerpt = findWebEvidence(content.find_excerpt, content.find, Math.min(240, Math.floor(characters / 4))).find_excerpt;
      page.content_excerpt = readable.slice(0, Math.min(320, characters));
    } else page.content_excerpt = researchMetricExcerpts(readable, researchMetrics, characters) || webEvidenceExcerpt(readable, query, characters);
    if (characters < 1_800) delete page.links;
    if (Buffer.byteLength(JSON.stringify(page), "utf8") <= 5 * 1024) return page;
  }
  return null;
}

function researchMetricExcerpts(text: string, metrics: readonly string[] = [], maxChars: number): string {
  if (!metrics.length || text.length <= maxChars) return "";
  const labels = [...new Set(metrics.map(metric => metric.replace(/\s*[(（][^()（）]*[)）]/gu, "").trim()).filter(Boolean))];
  const locations = labels.map(label => findWebEvidence(text, label, 0)).filter(match => match.find_match === true)
    .slice(0, Math.max(1, Math.floor(maxChars / 120)));
  const separator = "\n...[excerpt]...\n";
  const windowSize = Math.floor(maxChars / Math.max(1, locations.length)) - separator.length;
  const ranges = locations.map(match => {
    const start = Math.max(0, Number(match.find_offset) - Math.min(52, Math.floor(windowSize / 3)));
    return { start, end: Math.min(text.length, start + windowSize) };
  }).sort((a, b) => a.start - b.start);
  const merged: typeof ranges = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push(range);
  }
  return merged.map(({ start, end }) => text.slice(start, end)).join(separator);
}

function queryTerms(query: string): string[] {
  const text = query.toLowerCase().replace(/https?:\/\/\S+/gu, " ")
    .replace(/今天|今日|现在|当前|最新|查询|查一下|怎么样|如何|请问|帮我|一下|联网|网页|网站/gu, " ");
  const words = text.match(/[a-z][a-z0-9_-]{2,}|[\u3400-\u9fff]{2,}/gu) || [];
  const stop = new Set(["the", "this", "that", "what", "how", "read", "page", "web", "today", "current", "latest", "please", "look", "search", "for", "and"]);
  return [...new Set(words.filter(word => !stop.has(word)).flatMap(word =>
    /^[\u3400-\u9fff]+$/u.test(word) ? Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2)) : [word]))];
}

/** Keep informative windows, including facts in the middle of navigation-heavy pages. */
export function webEvidenceExcerpt(text: string, query = "", maxChars = 1_800): string {
  if (text.length <= maxChars) return text;
  const terms = queryTerms(query);
  const windows: Array<{ start: number; text: string; score: number }> = [];
  for (let start = 0; start < text.length; start += 320) {
    const chunk = text.slice(start, start + 640);
    const lower = chunk.toLowerCase();
    const score = terms.filter(term => lower.includes(term)).length * 8 +
      Math.min(5, (chunk.match(/\d+(?:[.,]\d+)?\s*(?:%|°|℃|元|USD|percent|million|billion)|\d{4}-\d{2}-\d{2}/giu) || []).length);
    windows.push({ start, text: chunk, score });
  }
  const selected = [{ start: 0, text: text.slice(0, 320), score: 0 }];
  let remaining = maxChars - 320;
  for (const window of windows.sort((a, b) => b.score - a.score || a.start - b.start)) {
    if (remaining < 200) break;
    if (selected.some(item => window.start < item.start + item.text.length && item.start < window.start + window.text.length)) continue;
    const excerpt = window.text.slice(0, remaining - 20);
    selected.push({ ...window, text: excerpt });
    remaining -= excerpt.length + 20;
  }
  return selected.sort((a, b) => a.start - b.start).map(item => item.text).join("\n...[excerpt]...\n").slice(0, maxChars);
}

