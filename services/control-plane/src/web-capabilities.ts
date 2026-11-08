import { parseHTML } from "linkedom";
import { safeWebRequest, WebNetworkError, type SafeWebResponse, type WebNetworkTimings } from "./web-network.js";
import { extractWebDocument } from "./web-document-reader.js";
import { unavailableWebPage } from "./web-page-status.js";

type WebRequest = typeof safeWebRequest;
let webRequest: WebRequest = safeWebRequest;

export function setWebRequestForTests(request: WebRequest | null): void {
  webRequest = request || safeWebRequest;
  providerHealth.clear();
  providerCooldowns.clear();
  preferredSearchProviders.clear();
  sharedWebPages.clear();
}

export interface WebSearchResult {
  title: string;
  url: string;
  description: string;
  position: number;
}

interface WebSearchProvider {
  id: string;
  available(): boolean;
  search(query: string, limit: number, timeoutMs: number, onResponse?: (response: SafeWebResponse) => void): Promise<WebSearchResult[]>;
}

function decodeBody(body: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(body);
}

function normalizedText(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function publicResultUrl(value: string, baseUrl?: string): string | null {
  try {
    let url = new URL(value, baseUrl);
    if ((url.hostname === "duckduckgo.com" || url.hostname.endsWith(".duckduckgo.com")) && url.searchParams.get("uddg")) {
      url = new URL(url.searchParams.get("uddg")!);
    } else if ((url.hostname === "bing.com" || url.hostname.endsWith(".bing.com")) && url.pathname === "/ck/a") {
      const encoded = url.searchParams.get("u") || "";
      if (encoded.startsWith("a1")) url = new URL(Buffer.from(encoded.slice(2), "base64url").toString("utf8"));
    }
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

function assertSearchPage(html: string): void {
  const { document } = parseHTML(html);
  const title = document.querySelector("title")?.textContent || "";
  if (document.querySelector('[id*="captcha"], [class*="captcha"], #challenge-form') || /verify you are human|just a moment|access denied|验证|安全检查|访问异常/iu.test(title)) {
    throw new WebNetworkError("web_search_challenge", "The search engine returned a verification page instead of results.");
  }
}

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/u;

function queryWords(query: string): string[] {
  return [...new Set([...new Intl.Segmenter("zh", { granularity: "word" }).segment(query.toLowerCase())]
    .filter((part) => part.isWordLike && /\p{L}/u.test(part.segment) && part.segment.length >= 2)
    .map((part) => part.segment).filter((word) => !STOP_WORDS.has(word)))];
}

const STOP_WORDS = new Set(["the", "for", "and", "with", "from", "of", "in", "on", "at", "to", "by", "is", "an", "or", "vs"]);

// Latin words match whole words ("of" must not match "software"); CJK has no
// word boundaries, so its words match as substrings.
function textHasWord(text: string, word: string): boolean {
  if (!/^[\p{Script=Latin}\d]+$/u.test(word)) return text.includes(word);
  return new RegExp(`(?:^|[^\\p{L}\\d])${word}(?:$|[^\\p{L}\\d])`, "u").test(text);
}

const NUMERIC_ENCYCLOPEDIA_FALLBACK = /^\s*\d+\s*(?:$|[-–—|]\s*(?:wikipedia|wiktionary|维基百科|百度百科)|[（(]\s*(?:自然数|数字|数))/iu;

/**
 * Search engines that suspect a bot, or cannot parse a query, answer with
 * pages about one word of it (the city in "上海 程序员 薪资 2025 报告"
 * returns the Shanghai encyclopedia page) or about nothing in it (a
 * cigarette shop for a salary query). Those are not results (docs/146 U-29,
 * sessions vkmdo4 and bat45r). At least one result title must name enough
 * of the query: one word for a one- or two-word query, otherwise at least two
 * and about a third of its words. A page whose only overlap is in the
 * snippet does not count, because encyclopedia and portal snippets mention
 * almost everything. Results with no overlap count only when they are in
 * another script than a Chinese query, which is how an English source for a
 * Chinese question looks.
 */
export function hasUsableSearchResults(query: string, results: WebSearchResult[]): boolean {
  const words = queryWords(query);
  if (!words.length) return true;
  const needed = words.length >= 3 ? Math.max(2, Math.ceil(words.length * 0.35)) : 1;
  // Unrelated pages cannot pool separate keywords into one apparent match.
  if (results.some((result) => words.filter((word) => textHasWord(result.title.toLowerCase(), word)).length >= needed)) return true;
  const anyOverlap = results.some((result) => words.some((word) => textHasWord(`${result.title} ${result.description}`.toLowerCase(), word)));
  if (anyOverlap || !CJK.test(query)) return false;
  const otherScript = results.filter((result) =>
    !CJK.test(result.title) &&
    !NUMERIC_ENCYCLOPEDIA_FALLBACK.test(result.title) &&
    (result.title.match(/\p{L}{2,}/gu) || []).length >= 2);
  return otherScript.length > 0 && otherScript.length * 2 >= results.length;
}

const duckDuckGoProvider: WebSearchProvider = {
  id: "duckduckgo",
  available: () => true,
  async search(query, limit, timeoutMs, onResponse) {
    const response = await webRequest({
      url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
      timeout_ms: timeoutMs,
      headers: { accept: "text/html,application/xhtml+xml" },
      max_bytes: 1_500_000,
    });
    onResponse?.(response);
    if (response.status < 200 || response.status >= 300) {
      throw new WebNetworkError("web_search_http_error", `DuckDuckGo returned HTTP ${response.status}.`, response.network_timings);
    }
    assertSearchPage(decodeBody(response.body));
    const { document } = parseHTML(decodeBody(response.body));
    const candidates = [...document.querySelectorAll(".result")];
    const results: WebSearchResult[] = [];
    for (const candidate of candidates) {
      const anchor = candidate.querySelector(".result__a") as HTMLAnchorElement | null;
      const href = anchor?.getAttribute("href") || "";
      const url = publicResultUrl(href, response.url);
      const title = normalizedText(anchor?.textContent || "");
      if (!url || !title) continue;
      const snippet = normalizedText(candidate.querySelector(".result__snippet")?.textContent || "");
      results.push({ title, url, description: snippet, position: results.length + 1 });
      if (results.length >= limit) break;
    }
    return results;
  },
};

const bingProvider: WebSearchProvider = {
  id: "bing",
  available: () => true,
  async search(query, limit, timeoutMs, onResponse) {
    const response = await webRequest({
      url: `https://www.bing.com/search?q=${encodeURIComponent(query)}&count=${limit}`,
      timeout_ms: timeoutMs,
      headers: { accept: "text/html,application/xhtml+xml" },
      max_bytes: 1_500_000,
    });
    onResponse?.(response);
    if (response.status < 200 || response.status >= 300) {
      throw new WebNetworkError("web_search_http_error", `Bing returned HTTP ${response.status}.`, response.network_timings);
    }
    assertSearchPage(decodeBody(response.body));
    const { document } = parseHTML(decodeBody(response.body));
    const results: WebSearchResult[] = [];
    for (const candidate of [...document.querySelectorAll("li.b_algo")]) {
      const anchor = candidate.querySelector("h2 a") as HTMLAnchorElement | null;
      const url = publicResultUrl(anchor?.getAttribute("href") || "", response.url);
      const title = normalizedText(anchor?.textContent || "");
      if (!url || !title) continue;
      results.push({
        title,
        url,
        description: normalizedText(candidate.querySelector(".b_caption p")?.textContent || ""),
        position: results.length + 1,
      });
      if (results.length >= limit) break;
    }
    return results;
  },
};

const SO360_OWN_HOSTS = /(?:^|\.)(?:so\.com|360\.cn|360\.com)$/iu;

/**
 * 360 Search. From a mainland network it answered Chinese queries with
 * on-topic results while Bing returned one-word matches and DuckDuckGo a
 * challenge (docs/146 U-29). Each organic result carries its destination in
 * data-mdurl; 360's own video, image and "related searches" cards do not and
 * are skipped.
 */
const so360Provider: WebSearchProvider = {
  id: "so360",
  available: () => true,
  async search(query, limit, timeoutMs, onResponse) {
    const response = await webRequest({
      url: `https://www.so.com/s?q=${encodeURIComponent(query)}`,
      timeout_ms: timeoutMs,
      headers: { accept: "text/html,application/xhtml+xml" },
      max_bytes: 1_500_000,
    });
    onResponse?.(response);
    if (response.status < 200 || response.status >= 300) {
      throw new WebNetworkError("web_search_http_error", `360 Search returned HTTP ${response.status}.`, response.network_timings);
    }
    assertSearchPage(decodeBody(response.body));
    const { document } = parseHTML(decodeBody(response.body));
    const results: WebSearchResult[] = [];
    for (const candidate of [...document.querySelectorAll("li.res-list")]) {
      const anchor = candidate.querySelector("h3 a") as HTMLAnchorElement | null;
      if (!anchor) continue;
      const href = anchor.getAttribute("href") || "";
      const url = publicResultUrl(anchor.getAttribute("data-mdurl") || "", response.url) ||
        (/^https?:\/\/(?:www\.)?so\.com\/link\?/iu.test(href) ? null : publicResultUrl(href, response.url));
      const title = normalizedText(anchor.textContent || "");
      if (!url || !title || SO360_OWN_HOSTS.test(new URL(url).hostname)) continue;
      const snippet = candidate.querySelector(".res-desc, .res-comm-con, .res-rich p") || candidate.querySelector("p");
      results.push({ title, url, description: normalizedText(snippet?.textContent || ""), position: results.length + 1 });
      if (results.length >= limit) break;
    }
    return results;
  },
};

const braveProvider: WebSearchProvider = {
  id: "brave",
  available: () => Boolean(process.env.BRAVE_SEARCH_API_KEY?.trim()),
  async search(query, limit, timeoutMs, onResponse) {
    const response = await webRequest({
      url: `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`,
      timeout_ms: timeoutMs,
      headers: {
        accept: "application/json",
        "x-subscription-token": process.env.BRAVE_SEARCH_API_KEY || "",
      },
      max_bytes: 1_500_000,
    });
    onResponse?.(response);
    if (response.status < 200 || response.status >= 300) {
      throw new WebNetworkError("web_search_http_error", `Brave Search returned HTTP ${response.status}.`, response.network_timings);
    }
    const parsed = JSON.parse(decodeBody(response.body)) as { web?: { results?: unknown[] } };
    return (parsed.web?.results || []).flatMap((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const value = item as Record<string, unknown>;
      const url = typeof value.url === "string" ? publicResultUrl(value.url) : null;
      const title = typeof value.title === "string" ? normalizedText(value.title) : "";
      if (!url || !title) return [];
      return [{
        title,
        url,
        description: typeof value.description === "string" ? normalizedText(value.description) : "",
        position: index + 1,
      }];
    }).slice(0, limit);
  },
};

const tavilyProvider: WebSearchProvider = {
  id: "tavily",
  available: () => Boolean(process.env.TAVILY_API_KEY?.trim()),
  async search(query, limit, timeoutMs, onResponse) {
    const response = await webRequest({
      url: "https://api.tavily.com/search",
      timeout_ms: timeoutMs,
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        api_key: process.env.TAVILY_API_KEY || "",
        query,
        max_results: limit,
        search_depth: "basic",
        include_answer: false,
        include_raw_content: false,
      }),
      max_bytes: 1_500_000,
    });
    onResponse?.(response);
    if (response.status < 200 || response.status >= 300) {
      throw new WebNetworkError("web_search_http_error", `Tavily returned HTTP ${response.status}.`, response.network_timings);
    }
    const parsed = JSON.parse(decodeBody(response.body)) as { results?: unknown[] };
    return (parsed.results || []).flatMap((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const value = item as Record<string, unknown>;
      const url = typeof value.url === "string" ? publicResultUrl(value.url) : null;
      const title = typeof value.title === "string" ? normalizedText(value.title) : "";
      if (!url || !title) return [];
      return [{
        title,
        url,
        description: typeof value.content === "string" ? normalizedText(value.content) : "",
        position: index + 1,
      }];
    }).slice(0, limit);
  },
};

const searchProviders = new Map(
  [braveProvider, tavilyProvider, bingProvider, duckDuckGoProvider, so360Provider].map((provider) => [provider.id, provider]),
);
const PROVIDER_ALIASES = new Map([["360", "so360"], ["so", "so360"]]);

function configuredSearchProvider(): WebSearchProvider | null {
  const configured = (process.env.MY_MATE_WEB_SEARCH_PROVIDER || "auto").trim().toLowerCase();
  if (configured === "auto") return null;
  const provider = searchProviders.get(PROVIDER_ALIASES.get(configured) || configured);
  if (!provider) throw new Error(`Unknown Web Search provider: ${configured}.`);
  if (!provider.available()) throw new Error(`Web Search provider ${configured} is not configured.`);
  return provider;
}

// A keyless engine that keeps answering with unrelated pages or challenges is
// tried last for a while instead of first on every query.
const DEGRADED_AFTER = 3;
const DEGRADED_FOR_MS = 10 * 60_000;
const providerHealth = new Map<string, { failures: number; degradedUntil: number }>();
const providerCooldowns = new Map<string, { until: number; code: string }>();
const preferredSearchProviders = new Map<boolean, string>();

function recordProviderOutcome(providerId: string, usable: boolean, nowMs = Date.now()): void {
  if (usable) {
    providerHealth.delete(providerId);
    return;
  }
  const failures = (providerHealth.get(providerId)?.failures || 0) + 1;
  providerHealth.set(providerId, { failures, degradedUntil: failures >= DEGRADED_AFTER ? nowMs + DEGRADED_FOR_MS : 0 });
}

function providerDegraded(providerId: string, nowMs = Date.now()): boolean {
  return (providerHealth.get(providerId)?.degradedUntil || 0) > nowMs || (providerCooldowns.get(providerId)?.until || 0) > nowMs;
}

/**
 * Automatic order: a configured search API first, then the keyless engines.
 * Chinese queries go to 360 before Bing and DuckDuckGo; other queries keep
 * Bing and DuckDuckGo first. Reuse the last healthy engine for this language;
 * degraded engines move to the end.
 */
export function automaticSearchProviderOrder(query: string, nowMs = Date.now()): string[] {
  const keyed = [braveProvider, tavilyProvider].filter((provider) => provider.available()).map((provider) => provider.id);
  const keyless = CJK.test(query) ? ["so360", "bing", "duckduckgo"] : ["bing", "duckduckgo", "so360"];
  const healthy = keyless.filter((id) => !providerDegraded(id, nowMs));
  const preferred = preferredSearchProviders.get(CJK.test(query));
  if (preferred && healthy.includes(preferred)) healthy.unshift(...healthy.splice(healthy.indexOf(preferred), 1));
  const degraded = keyless.filter((id) => providerDegraded(id, nowMs));
  return [...keyed.slice(0, 1), ...healthy, ...degraded];
}

export async function searchWeb(query: string, limit: number, filters?: { allowedDomains?: string[]; blockedDomains?: string[] }): Promise<Record<string, unknown>> {
  const configured = configuredSearchProvider();
  const candidates = configured
    ? [configured]
    : automaticSearchProviderOrder(query).map((id) => searchProviders.get(id)!);
  const attempts: Array<{ provider: string; status: string; code?: string; result_count?: number; elapsed_ms: number; network_timings?: WebNetworkTimings; skipped?: boolean; retry_after_ms?: number }> = [];
  const deadline = Date.now() + 25_000;
  for (const candidate of candidates) {
    const cooldown = providerCooldowns.get(candidate.id);
    if (cooldown && cooldown.until > Date.now()) {
      attempts.push({ provider: candidate.id, status: "unavailable", code: cooldown.code, elapsed_ms: 0, skipped: true, retry_after_ms: cooldown.until - Date.now() });
      continue;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs < 1_000) break;
    const attemptStarted = performance.now();
    let networkTimings: WebNetworkTimings | undefined;
    try {
      const results = await candidate.search(query, limit, Math.min(8_000, remainingMs), response => { networkTimings = response.network_timings; });
      const allowed = new Set((filters?.allowedDomains || []).map((domain) => domain.toLowerCase().replace(/^\*\./u, "")));
      const blocked = new Set((filters?.blockedDomains || []).map((domain) => domain.toLowerCase().replace(/^\*\./u, "")));
      const filtered = results.filter((item) => { try { const host = new URL(item.url).hostname.toLowerCase(); return (!allowed.size || [...allowed].some((domain) => host === domain || host.endsWith(`.${domain}`))) && ![...blocked].some((domain) => host === domain || host.endsWith(`.${domain}`)); } catch { return false; } });
      const overlap = hasUsableSearchResults(query, filtered);
      attempts.push({ provider: candidate.id, status: !filtered.length ? "no_results" : overlap ? "results" : "unrelated_results", result_count: filtered.length,
        elapsed_ms: performance.now() - attemptStarted, ...(networkTimings ? { network_timings: networkTimings } : {}) });
      recordProviderOutcome(candidate.id, filtered.length > 0 && overlap);
      if (filtered.length && overlap) {
        providerCooldowns.delete(candidate.id);
        if (!configured) preferredSearchProviders.set(CJK.test(query), candidate.id);
        return { ok: true, provider: candidate.id, query, results: filtered, result_count: filtered.length, search_status: "results", attempts, untrusted_content: true, ...(filters?.allowedDomains?.length ? { allowed_domains: filters.allowedDomains } : {}), ...(filters?.blockedDomains?.length ? { blocked_domains: filters.blockedDomains } : {}) };
      }
    } catch (error) {
      // Policy failures cannot be bypassed by trying a different engine.
      const code = error instanceof WebNetworkError ? error.code : "web_search_response_invalid";
      if (/^web_(?:url_|tls_)/u.test(code)) throw error;
      if (["web_search_challenge", "web_redirect_limit", "web_request_timeout", "web_response_timeout", "web_request_failed", "web_response_read_failed",
        "web_dns_failed", "web_dns_empty", "web_dns_timeout", "web_fake_ip_resolution_failed"].includes(code) ||
        code === "web_search_http_error" && /HTTP (?:40[12348]|429|5\d{2})\b/u.test(String((error as Error).message))) {
        providerCooldowns.set(candidate.id, { until: Date.now() + 60_000, code });
      }
      const failureTimings = error instanceof WebNetworkError ? error.network_timings || networkTimings : networkTimings;
      attempts.push({ provider: candidate.id, status: "unavailable", code, elapsed_ms: performance.now() - attemptStarted,
        ...(failureTimings ? { network_timings: failureTimings } : {}) });
      recordProviderOutcome(candidate.id, false);
    }
  }
  // Every engine failed or answered off-topic: rewording the query rarely
  // helps, so say so instead of letting the Agent spend its budget on it.
  const degraded = attempts.length > 0 && attempts.every((attempt) => attempt.status !== "no_results");
  const unavailable = degraded || attempts.every((attempt) => attempt.status === "unavailable");
  return {
    ok: !unavailable,
    provider: candidates[0]!.id,
    query,
    results: [],
    result_count: 0,
    search_status: unavailable ? "unavailable" : "no_results",
    ...(unavailable ? { code: "web_search_unavailable" } : {}),
    message: degraded
      ? "The search engines returned only unrelated pages or were unavailable, so search is degraded right now. Rewording the query rarely helps: fetch a known authoritative URL with web_fetch, or report the evidence gap. Do not invent source links or values."
      : "No usable search evidence was retrieved. Use a known source URL or report the evidence gap; do not invent source links or values.",
    attempts,
    untrusted_content: true,
  };
}

export function findWebEvidence(content: string, find?: string, contextChars = 240): Record<string, unknown> {
  const needle = find?.trim().slice(0, 200);
  if (!needle) return {};
  let index = content.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase());
  let length = needle.length;
  let layoutMatch = false;
  if (index < 0) {
    // A label such as "Requires: Python" becomes "## Requires\n\nPython" in readable HTML.
    const words = needle.split(/:\s+|\s+/u).filter(Boolean);
    if (words.length > 1) {
      const match = new RegExp(words.map(word => word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("[\\s#:]{1,16}"), "iu").exec(content);
      if (match) { index = match.index; length = match[0].length; layoutMatch = true; }
    }
  }
  return { find: needle, find_match: index >= 0, find_offset: index, find_source_chars: content.length,
    find_match_kind: index >= 0 ? layoutMatch ? "layout_normalized" : "literal" : null,
    find_excerpt: index >= 0 ? content.slice(Math.max(0, index - contextChars), index + length + contextChars) : null };
}

export function extractedHtml(html: string, sourceUrl: string): {
  title: string;
  description: string;
  content: string;
  links: Array<{ text: string; url: string }>;
  evidence_kind: "link_index" | "page" | "table";
} {
  const { document } = parseHTML(html);
  for (const selector of ["script", "style", "noscript", "template", "svg", "canvas", "iframe", "nav", "header", "footer", '[role="navigation"]']) {
    for (const node of [...document.querySelectorAll(selector)]) node.remove();
  }
  const title = normalizedText(document.querySelector("title")?.textContent || "");
  const description = normalizedText(
    document.querySelector('meta[name="description"]')?.getAttribute("content") || "",
  );
  const root = document.querySelector("article") || document.querySelector("main") || document.body;
  if (!root) return { title, description, content: "", links: [], evidence_kind: "page" };
  const links: Array<{ text: string; url: string }> = [];
  const seenLinks = new Set<string>();
  for (const anchor of [...root.querySelectorAll("a[href]")]) {
    const url = publicResultUrl(anchor.getAttribute("href") || "", sourceUrl);
    if (!url || url.length > 2048) continue;
    const text = normalizedText(anchor.textContent || "").slice(0, 300);
    if (!seenLinks.has(url)) {
      links.push({ text, url });
      seenLinks.add(url);
    }
    // Keep the destination beside its label in the bounded text, even when
    // the original link was relative. Documents never execute these links.
    anchor.textContent = `${text || "Link"} (${url})`;
  }
  const lines: string[] = [];
  const blocks = new Set([...root.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,pre,blockquote,tr")]);
  for (const node of blocks) {
    let ancestor = node.parentElement;
    while (ancestor && ancestor !== root && !blocks.has(ancestor)) ancestor = ancestor.parentElement;
    if (ancestor && blocks.has(ancestor)) continue;
    const text = normalizedText(node.textContent || "");
    if (!text) continue;
    const tag = node.tagName.toLowerCase();
    if (/^h[1-6]$/u.test(tag)) lines.push(`${"#".repeat(Number(tag[1]))} ${text}`);
    else if (tag === "li") lines.push(`- ${text}`);
    else if (tag === "pre") lines.push(`\`\`\`\n${node.textContent?.trim() || ""}\n\`\`\``);
    else if (tag === "blockquote") lines.push(`> ${text}`);
    else if (tag === "tr") {
      const cells = [...node.querySelectorAll("th,td")].map((cell) => normalizedText(cell.textContent || "")).filter(Boolean);
      if (cells.length) lines.push(cells.join(" | "));
    } else lines.push(text);
  }
  const content = lines.length ? lines.join("\n\n") : normalizedText(root.textContent || "");
  return {
    title: title || new URL(sourceUrl).hostname,
    description,
    content,
    links: links.sort((a, b) => Number(/\.(?:pdf|xlsx?|csv|docx?)(?:[?#]|$)/iu.test(b.url)) - Number(/\.(?:pdf|xlsx?|csv|docx?)(?:[?#]|$)/iu.test(a.url))).slice(0, 100),
    evidence_kind: root.querySelector("table tr td") ? "table" : links.some((link) => /\.(?:pdf|xlsx?|csv|docx?)(?:[?#]|$)/iu.test(link.url)) ? "link_index" : "page",
  };
}

async function readWeb(input: {
  url: string;
  max_chars: number;
  format: "text" | "html";
  find?: string;
}): Promise<Record<string, unknown>> {
  const response = await webRequest({
    url: input.url,
    headers: { accept: "text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9,*/*;q=0.2" },
  });
  if (response.status < 200 || response.status >= 300) {
    const code = response.status === 401 || response.status === 403
      ? "web_fetch_access_denied"
      : response.status === 429
        ? "web_fetch_rate_limited"
        : response.status >= 500
          ? "web_fetch_server_error"
          : "web_fetch_http_error";
    throw new WebNetworkError(code, `Web page returned HTTP ${response.status}.`, response.network_timings);
  }
  const contentType = (response.headers["content-type"] || "application/octet-stream").toLowerCase();
  const binaryFormat = contentType.includes("application/pdf") ? "pdf"
    : contentType.includes("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") ? "xlsx" : null;
  if (binaryFormat) {
    const extracted = await extractWebDocument(response.body, binaryFormat);
    return {
      ok: true, url: response.url, status: response.status, fetched_at: new Date().toISOString(),
      ...(response.network_timings ? { network_timings: response.network_timings } : {}),
      content_type: contentType, format: "text", evidence_kind: "document", document_format: binaryFormat,
      content: extracted.content.slice(0, input.max_chars), truncated: extracted.truncated || extracted.content.length > input.max_chars,
      ...(extracted.pages !== undefined ? { pages: extracted.pages } : {}),
      ...(extracted.rows !== undefined ? { rows: extracted.rows } : {}), untrusted_content: true,
      ...findWebEvidence(extracted.content, input.find), ...(input.find?.trim() ? { find_source_truncated: extracted.truncated === true, find_representation: "text" } : {}),
    };
  }
  const textual = contentType.startsWith("text/") || /(?:json|xml|javascript|xhtml|yaml)/u.test(contentType);
  if (!textual) {
    throw new WebNetworkError(
      "web_fetch_binary_unsupported",
      `Web Fetch does not extract binary content of type ${contentType}.`,
    );
  }
  const raw = decodeBody(response.body);
  const extracted = contentType.includes("html") || contentType.includes("xhtml")
    ? extractedHtml(raw, response.url)
    : { title: new URL(response.url).hostname, description: "", content: raw };
  if (contentType.includes("html") || contentType.includes("xhtml")) {
    const unavailable = unavailableWebPage(extracted.title, extracted.content);
    if (unavailable) throw new WebNetworkError(unavailable === "challenge" ? "web_fetch_challenge" : "web_fetch_not_found",
      `Web page returned HTTP ${response.status} with ${unavailable === "challenge" ? "a verification or access challenge" : "a missing-page error"} instead of source content. Use another authorized source.`, response.network_timings);
  }
  const selected = input.format === "html" && contentType.includes("html") ? raw : extracted.content;
  if (!extracted.content.trim()) {
    throw new WebNetworkError("web_fetch_empty_content", `Web page returned HTTP ${response.status} without readable source content. Try another source.`, response.network_timings);
  }
  const truncated = selected.length > input.max_chars;
  const output = {
    ok: true,
    url: response.url,
    status: response.status,
    fetched_at: new Date().toISOString(),
    ...(response.network_timings ? { network_timings: response.network_timings } : {}),
    content_type: contentType,
    title: extracted.title,
    description: extracted.description,
    ...("links" in extracted ? { links: extracted.links, evidence_kind: extracted.evidence_kind } : { evidence_kind: /^(?:text\/csv|text\/tab-separated-values)(?:;|$)/u.test(contentType) ? "table" : "page" }),
    format: input.format,
    content: truncated ? selected.slice(0, input.max_chars) : selected,
    truncated,
    untrusted_content: true,
  };
  return { ...output, ...findWebEvidence(selected, input.find), ...(input.find?.trim() ? { find_source_truncated: false, find_representation: input.format } : {}) };
}

const MAX_CACHED_PAGE_CHARS = 2 * 1024 * 1024;
const MAX_SHARED_PAGE_BYTES = 16 * 1024 * 1024;
const sharedWebPages = new Map<string, { expires: number; bytes: number; result: Promise<Record<string, unknown>> }>();

function trimSharedWebPages(): void {
  // Redirect aliases share one entry. The 64-entry ceiling keeps this scan small.
  const bytes = () => [...new Set(sharedWebPages.values())].reduce((sum, entry) => sum + entry.bytes, 0);
  while (sharedWebPages.size > 64 || bytes() > MAX_SHARED_PAGE_BYTES) sharedWebPages.delete(sharedWebPages.keys().next().value!);
}

export async function fetchWeb(input: {
  url: string;
  max_chars: number;
  format: "text" | "html";
  find?: string;
  cache_scope?: string;
}): Promise<Record<string, unknown>> {
  if (!input.cache_scope) return readWeb(input);
  const target = new URL(input.url);
  target.hash = "";
  const cacheKey = (url: string) => JSON.stringify([input.cache_scope, input.format, url]);
  const key = cacheKey(target.toString());
  const now = Date.now();
  for (const [entryKey, entry] of sharedWebPages) if (entry.expires <= now) sharedWebPages.delete(entryKey);
  let entry = sharedWebPages.get(key);
  if (!entry && target.protocol === "https:" && !target.port) {
    const plainUrl = new URL(target);
    plainUrl.protocol = "http:";
    const plainEntry = sharedWebPages.get(cacheKey(plainUrl.toString()));
    if (plainEntry) {
      try {
        const plainResult = await plainEntry.result;
        if (plainResult.url === target.toString()) entry = plainEntry;
      } catch {}
    }
  }
  entry ||= sharedWebPages.get(key);
  const cacheHit = Boolean(entry);
  if (!entry) {
    while (sharedWebPages.size >= 64) sharedWebPages.delete(sharedWebPages.keys().next().value!);
    entry = { expires: now + 60_000, bytes: 0, result: readWeb({ ...input, max_chars: MAX_CACHED_PAGE_CHARS, find: undefined }) };
    sharedWebPages.set(key, entry);
  }
  let result: Record<string, unknown>;
  try {
    result = structuredClone(await entry.result);
    entry.bytes = (String(result.content || "").length + JSON.stringify({ ...result, content: undefined }).length) * 2;
    trimSharedWebPages();
  } catch (error) {
    if (sharedWebPages.get(key) === entry) sharedWebPages.delete(key);
    throw error;
  }
  const finalUrl = new URL(String(result.url));
  finalUrl.hash = "";
  const finalKey = cacheKey(finalUrl.toString());
  if (sharedWebPages.get(key) === entry && !sharedWebPages.has(finalKey)) {
    while (sharedWebPages.size >= 64) sharedWebPages.delete(sharedWebPages.keys().next().value!);
    sharedWebPages.set(finalKey, entry);
  }
  const content = String(result.content || "");
  const sourceTruncated = result.truncated === true;
  result.content = content.slice(0, input.max_chars);
  result.truncated = result.truncated === true || content.length > input.max_chars;
  if (cacheHit) {
    result.cache_hit = true;
    result.cache_scope = "task";
    result.source_network_timings = result.network_timings;
    delete result.network_timings;
  }
  Object.assign(result, findWebEvidence(content, input.find), input.find?.trim() ? { find_source_truncated: sourceTruncated, find_representation: result.format } : {});
  return result;
}
