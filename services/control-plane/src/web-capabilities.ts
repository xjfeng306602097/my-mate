import { parseHTML } from "linkedom";
import {
  recordSharedSearchFailure,
  recordSharedSearchSuccess,
  sharedSearchBackoff,
  sharedSearchResult,
  shareSearchResult,
} from "./agent-dag-web-host-circuit.js";
import { recordWebRelayThrottled, recordWebSearchOutcome } from "./control-plane-metrics.js";
import { isSamePublisherLink, publicationLinkPriority } from "./research-findings.js";
import {
  fakeIpRemediationHint,
  getWebNetworkDiagnostics,
  safeWebRequest,
  WebNetworkError,
  type SafeWebResponse,
  type WebNetworkTimings,
} from "./web-network.js";
import { extractWebDocument } from "./web-document-reader.js";
import { unavailableWebPage } from "./web-page-status.js";
import {
  isRelayWebHost,
  noteRelayHostRateLimited,
  noteRelayHostSucceeded,
  resetRelayHostLimiterForTests,
  withKeylessSearchGate,
  withRelayHostTokenBucket,
} from "./web-relay-limiter.js";

type WebRequest = typeof safeWebRequest;
let webRequest: WebRequest = safeWebRequest;

export function setWebRequestForTests(request: WebRequest | null): void {
  webRequest = request || safeWebRequest;
  providerHealth.clear();
  providerCooldowns.clear();
  preferredSearchProviders.clear();
  sharedWebPages.clear();
  if (!request) resetRelayHostLimiterForTests();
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

function decodeBody(body: Uint8Array, contentType = ""): string {
  const bom = body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf ? "utf-8"
    : body[0] === 0xff && body[1] === 0xfe ? "utf-16le"
    : body[0] === 0xfe && body[1] === 0xff ? "utf-16be" : undefined;
  const header = contentType.match(/\bcharset\s*=\s*["']?\s*([a-z0-9._:-]+)/iu)?.[1];
  const meta = /html/iu.test(contentType) ? new TextDecoder().decode(body.subarray(0, 1024))
    .match(/<meta\b[^>]*\bcharset\s*=\s*["']?\s*([a-z0-9._:-]+)/iu)?.[1] : undefined;
  try { return new TextDecoder(bom || header || meta || "utf-8").decode(body); }
  catch { return new TextDecoder("utf-8").decode(body); }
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

function structuredJobMetadata(document: ReturnType<typeof parseHTML>["document"]): string[] {
  const jobMetadata: string[] = [];
  // Read embedded source data, without executing scripts or requiring login.
  const visitJob = (value: unknown, depth = 0): void => {
    if (depth > 8 || jobMetadata.length >= 20 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const item of value.slice(0, 100)) visitJob(item, depth + 1); return; }
    const data = value as Record<string, unknown>;
    if ([data["@type"]].flat().includes("JobPosting")) {
      const fields = ["title", "hiringOrganization", "jobLocation", "baseSalary", "salaryCurrency", "employmentType", "datePosted", "validThrough"];
      jobMetadata.push(`JobPosting (embedded source data): ${JSON.stringify(Object.fromEntries(fields.filter(key => data[key] !== undefined).map(key => [key, data[key]]))).slice(0, 12000)}`);
    }
    if (data["@graph"]) visitJob(data["@graph"], depth + 1);
  };
  for (const script of [...document.querySelectorAll('script[type="application/ld+json"]')].slice(0, 30)) {
    try { visitJob(JSON.parse(script.textContent || "")); } catch { /* malformed metadata is not evidence */ }
  }
  return jobMetadata;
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
  const subject = query.replace(/\b(?:site|filetype|ext|inurl):\S+/giu, " ");
  return [...new Set([...new Intl.Segmenter("zh", { granularity: "word" }).segment(subject.toLowerCase())]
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
 * of the query: one word for a one-word query, otherwise at least two
 * and about a third of its words. A page whose only overlap is in the
 * snippet does not count, because encyclopedia and portal snippets mention
 * almost everything. Results with no overlap count only when they are in
 * another script than a Chinese query, which is how an English source for a
 * Chinese question looks.
 */
export function hasUsableSearchResults(query: string, results: WebSearchResult[]): boolean {
  const words = queryWords(query);
  if (!words.length) return true;
  if (topicalSearchResults(words, results).length) return true;
  const anyOverlap = results.some((result) => words.some((word) => textHasWord(`${result.title} ${result.description}`.toLowerCase(), word)));
  if (anyOverlap || !CJK.test(query)) return false;
  const otherScript = results.filter((result) =>
    !CJK.test(result.title) &&
    !NUMERIC_ENCYCLOPEDIA_FALLBACK.test(result.title) &&
    (result.title.match(/\p{L}{2,}/gu) || []).length >= 2);
  return otherScript.length > 0 && otherScript.length * 2 >= results.length;
}

function topicalSearchResults(words: string[], results: WebSearchResult[], needed = Math.max(Math.min(2, words.length), Math.min(3, Math.ceil(words.length * 0.35)))): WebSearchResult[] {
  return results.filter(({ title }) => words.filter(word => textHasWord(title.toLowerCase(), word)).length >= needed);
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
    assertSearchPage(decodeBody(response.body, response.headers["content-type"]));
    const { document } = parseHTML(decodeBody(response.body, response.headers["content-type"]));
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
    assertSearchPage(decodeBody(response.body, response.headers["content-type"]));
    const { document } = parseHTML(decodeBody(response.body, response.headers["content-type"]));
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
    assertSearchPage(decodeBody(response.body, response.headers["content-type"]));
    const { document } = parseHTML(decodeBody(response.body, response.headers["content-type"]));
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
    const parsed = JSON.parse(decodeBody(response.body, response.headers["content-type"])) as { web?: { results?: unknown[] } };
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
    const parsed = JSON.parse(decodeBody(response.body, response.headers["content-type"])) as { results?: unknown[] };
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
  return [...keyed, ...healthy, ...degraded];
}

export function searchProviderConfigurationSummary(env: NodeJS.ProcessEnv = process.env): {
  configured_provider: string;
  keyed_providers: string[];
  keyed_api_configured: boolean;
  recommended_env_vars: string[];
} {
  const configuredProvider = (env.MY_MATE_WEB_SEARCH_PROVIDER || "auto").trim().toLowerCase();
  const keyedProviders = [
    ...(env.BRAVE_SEARCH_API_KEY?.trim() ? ["brave"] : []),
    ...(env.TAVILY_API_KEY?.trim() ? ["tavily"] : []),
  ];
  return {
    configured_provider: configuredProvider,
    keyed_providers: keyedProviders,
    keyed_api_configured: keyedProviders.length > 0,
    recommended_env_vars: ["TAVILY_API_KEY", "BRAVE_SEARCH_API_KEY"],
  };
}

function buildSearchDiagnostics(input: {
  challengeOrRedirectProviders: string[];
  fakeIpDetected: boolean;
  sharedBackoffActive?: boolean;
  retryAfterMs?: number;
}): Record<string, unknown> {
  const config = searchProviderConfigurationSummary();
  const hints: string[] = [];
  if (!config.keyed_api_configured) {
    hints.push("Configure TAVILY_API_KEY or BRAVE_SEARCH_API_KEY to avoid keyless HTML search engine anti-bot challenges (web_search_challenge / web_redirect_limit).");
  }
  if (input.fakeIpDetected) {
    hints.push(fakeIpRemediationHint());
  }
  return {
    keyed_api_configured: config.keyed_api_configured,
    keyed_providers: config.keyed_providers,
    recommended_env_vars: config.recommended_env_vars,
    challenge_or_redirect_providers: input.challengeOrRedirectProviders,
    fake_ip_detected: input.fakeIpDetected,
    ...(input.sharedBackoffActive ? { shared_backoff_active: true, retry_after_ms: input.retryAfterMs ?? 0 } : {}),
    remediation: hints.join(" ") || "Fetch a known authoritative URL directly with web_fetch or retry after provider cooldown expires.",
  };
}

export async function searchWeb(
  query: string,
  limit: number,
  filters?: { allowedDomains?: string[]; blockedDomains?: string[]; scopeKey?: string },
): Promise<Record<string, unknown>> {
  const configured = configuredSearchProvider();
  const candidates = configured
    ? [configured]
    : automaticSearchProviderOrder(query).map((id) => searchProviders.get(id)!);
  const scopeKey = filters?.scopeKey?.trim() || undefined;
  const searchCacheKey = scopeKey
    ? JSON.stringify([
        query.trim().toLowerCase().replace(/\s+/gu, " "),
        limit,
        [...(filters?.allowedDomains || [])].map((item) => item.toLowerCase()).sort(),
        [...(filters?.blockedDomains || [])].map((item) => item.toLowerCase()).sort(),
      ])
    : "";
  if (scopeKey) {
    const cached = sharedSearchResult(scopeKey, searchCacheKey);
    if (cached) return { ...cached, shared_search_cache_hit: true };
    const backoff = sharedSearchBackoff(scopeKey);
    const hasKeyedCandidate = candidates.some((candidate) => candidate.id === "brave" || candidate.id === "tavily");
    if (backoff.active && !configured && !hasKeyedCandidate) {
      const fakeIpDetected = getWebNetworkDiagnostics().fake_ip_detections_total > 0;
      const diagnostics = buildSearchDiagnostics({
        challengeOrRedirectProviders: backoff.challenge_providers,
        fakeIpDetected,
        sharedBackoffActive: true,
        retryAfterMs: backoff.retry_after_ms,
      });
      return {
        ok: false,
        provider: candidates[0]!.id,
        query,
        results: [],
        result_count: 0,
        search_status: "unavailable",
        code: "web_search_unavailable",
        shared_search_backoff: true,
        retry_after_ms: backoff.retry_after_ms,
        search_diagnostics: diagnostics,
        message: "Shared DAG search backoff is active after repeated keyless search engine failures across sibling nodes. Fetch a known authoritative URL directly with web_fetch or report the evidence gap; configure TAVILY_API_KEY or BRAVE_SEARCH_API_KEY for reliable parallel search.",
        attempts: [{
          provider: candidates[0]!.id,
          status: "unavailable",
          code: backoff.last_code || "web_search_unavailable",
          elapsed_ms: 0,
          skipped: true,
          retry_after_ms: backoff.retry_after_ms,
        }],
        untrusted_content: true,
      };
    }
  }
  const attempts: Array<{ provider: string; status: string; code?: string; result_count?: number; elapsed_ms: number; network_timings?: WebNetworkTimings; skipped?: boolean; retry_after_ms?: number }> = [];
  // Engines are tried in turn. When all of them time out the Agent waited the
  // whole deadline for nothing (26.7 s in session r1uxqv), so keep it short:
  // a healthy engine answers in 1 to 3 seconds.
  const deadline = Date.now() + 14_000;
  const words = queryWords(query);
  let translationFallback: { provider: string; results: WebSearchResult[] } | null = null;
  const response = (provider: string, results: WebSearchResult[]) => ({
    ok: true, provider, query, results, result_count: results.length, search_status: "results", attempts, untrusted_content: true,
    ...(filters?.allowedDomains?.length ? { allowed_domains: filters.allowedDomains } : {}),
    ...(filters?.blockedDomains?.length ? { blocked_domains: filters.blockedDomains } : {}),
  });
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
      const keyless = candidate.id !== "brave" && candidate.id !== "tavily";
      const runCandidate = () => candidate.search(query, limit, Math.min(6_000, remainingMs), res => { networkTimings = res.network_timings; });
      const results = keyless
        ? await withKeylessSearchGate(candidate.id, runCandidate, { bypassDelay: webRequest !== safeWebRequest })
        : await runCandidate();
      const allowed = new Set((filters?.allowedDomains || []).map((domain) => domain.toLowerCase().replace(/^\*\./u, "")));
      const blocked = new Set((filters?.blockedDomains || []).map((domain) => domain.toLowerCase().replace(/^\*\./u, "")));
      const filtered = results.filter((item) => { try { const host = new URL(item.url).hostname.toLowerCase(); return (!allowed.size || [...allowed].some((domain) => host === domain || host.endsWith(`.${domain}`))) && ![...blocked].some((domain) => host === domain || host.endsWith(`.${domain}`)); } catch { return false; } });
      const topical = topicalSearchResults(words, filtered);
      const translated = !topical.length && filtered.length > 0 && hasUsableSearchResults(query, filtered);
      const attemptStatus = !filtered.length ? "no_results" : topical.length ? "results" : translated ? "unconfirmed_translation" : "unrelated_results";
      recordWebSearchOutcome(candidate.id, attemptStatus);
      attempts.push({ provider: candidate.id, status: attemptStatus, result_count: filtered.length,
        elapsed_ms: performance.now() - attemptStarted, ...(networkTimings ? { network_timings: networkTimings } : {}) });
      if (translated) {
        translationFallback ??= { provider: candidate.id, results: filtered };
        continue;
      }
      recordProviderOutcome(candidate.id, topical.length > 0);
      if (topical.length) {
        providerCooldowns.delete(candidate.id);
        if (!configured) preferredSearchProviders.set(CJK.test(query), candidate.id);
        const payload = response(candidate.id, topicalSearchResults(words, filtered, words.length ? 1 : 0));
        if (scopeKey) {
          recordSharedSearchSuccess(scopeKey);
          shareSearchResult(scopeKey, searchCacheKey, payload);
        }
        return payload;
      }
    } catch (error) {
      // A URL policy failure is terminal. An untrusted certificate invalidates
      // that engine, but other configured engines each have their own TLS connection.
      const code = error instanceof WebNetworkError ? error.code : "web_search_response_invalid";
      if (/^web_url_/u.test(code) || configured && /^web_tls_/u.test(code)) throw error;
      if (["web_search_challenge", "web_redirect_limit", "web_request_timeout", "web_response_timeout", "web_request_failed", "web_response_read_failed",
        "web_dns_failed", "web_dns_empty", "web_dns_timeout", "web_fake_ip_resolution_failed", "web_tls_certificate_untrusted"].includes(code) ||
        code === "web_search_http_error" && /HTTP (?:40[12348]|429|5\d{2})\b/u.test(String((error as Error).message))) {
        // Back off exponentially for an engine that keeps timing out (60 s → 10 min);
        // otherwise every parallel DAG worker pays a full 6 s timeout on it again.
        const priorFailures = providerHealth.get(candidate.id)?.failures || 0;
        providerCooldowns.set(candidate.id, { until: Date.now() + Math.min(600_000, 60_000 * 2 ** Math.min(priorFailures, 4)), code });
      }
      recordWebSearchOutcome(candidate.id, code);
      const failureTimings = error instanceof WebNetworkError ? error.network_timings || networkTimings : networkTimings;
      attempts.push({ provider: candidate.id, status: "unavailable", code, elapsed_ms: performance.now() - attemptStarted,
        ...(failureTimings ? { network_timings: failureTimings } : {}) });
      recordProviderOutcome(candidate.id, false);
    }
  }
  if (translationFallback) {
    if (scopeKey) recordSharedSearchSuccess(scopeKey);
    return {
      ...response(translationFallback.provider, translationFallback.results),
      relevance: "unconfirmed_translation",
      message: "These cross-language discovery results have no confirmed title match. Verify relevance in the source before using any of them.",
    };
  }
  // Every engine failed or answered off-topic: rewording the query rarely
  // helps, so say so instead of letting the Agent spend its budget on it.
  const degraded = attempts.length > 0 && attempts.every((attempt) => attempt.status !== "no_results");
  const unavailable = degraded || attempts.every((attempt) => attempt.status === "unavailable");
  const queryRefinementAvailable = unavailable && attempts.some(attempt => attempt.status === "unrelated_results");
  const challengeOrRedirectProviders = [...new Set(
    attempts.filter((attempt) => attempt.code === "web_search_challenge" || attempt.code === "web_redirect_limit").map((attempt) => attempt.provider),
  )];
  const fakeIpDetected = attempts.some((attempt) => attempt.network_timings?.fake_ip_detected === true || attempt.code === "web_fake_ip_resolution_failed")
    || getWebNetworkDiagnostics().fake_ip_detections_total > 0;
  let sharedBackoffState: ReturnType<typeof recordSharedSearchFailure> | null = null;
  if (unavailable && scopeKey && !queryRefinementAvailable && !configured && !searchProviderConfigurationSummary().keyed_api_configured) {
    const primaryCode = attempts.find((attempt) => attempt.code === "web_search_challenge" || attempt.code === "web_redirect_limit")?.code
      || attempts.find((attempt) => attempt.code)?.code
      || "web_search_unavailable";
    sharedBackoffState = recordSharedSearchFailure(scopeKey, {
      code: primaryCode,
      challengeProviders: challengeOrRedirectProviders,
    });
  }
  const searchDiagnostics = unavailable
    ? buildSearchDiagnostics({
        challengeOrRedirectProviders,
        fakeIpDetected,
        sharedBackoffActive: sharedBackoffState?.active,
        retryAfterMs: sharedBackoffState?.retry_after_ms,
      })
    : undefined;
  return {
    ok: !unavailable,
    provider: candidates[0]!.id,
    query,
    results: [],
    result_count: 0,
    search_status: unavailable ? "unavailable" : "no_results",
    ...(unavailable ? { code: "web_search_unavailable" } : {}),
    ...(queryRefinementAvailable ? { query_refinement_available: true } : {}),
    ...(searchDiagnostics ? { search_diagnostics: searchDiagnostics } : {}),
    ...(sharedBackoffState?.active ? { shared_search_backoff: true, retry_after_ms: sharedBackoffState.retry_after_ms } : {}),
    message: queryRefinementAvailable
      ? "A search engine answered with off-topic results. Try one shorter query focused on the required subject, or use web_fetch on an exact source URL already known or returned by a retrieved page. Do not guess URL paths, repeat unavailable engines, or present snippets as verified evidence."
      : degraded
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
  publication_links?: Array<{ text: string; url: string }>;
  evidence_kind: "link_index" | "page" | "table";
} {
  const { document } = parseHTML(html);
  const jobMetadata = structuredJobMetadata(document);
  const publisher = new URL(sourceUrl);
  const publications = new Map<string, { text: string; url: string }>();
  for (const anchor of document.querySelectorAll("a[href]")) {
    const text = normalizedText(anchor.textContent || "").slice(0, 160);
    if (!publicationLinkPriority(text)) continue;
    const url = publicResultUrl(anchor.getAttribute("href") || "", sourceUrl);
    if (!url || url.length > 2048 || !isSamePublisherLink(publisher, new URL(url)) || publications.has(url)) continue;
    publications.set(url, { text, url });
  }
  for (const selector of ["script", "style", "noscript", "template", "svg", "canvas", "iframe", "nav", "footer", '[role="navigation"]']) {
    for (const node of [...document.querySelectorAll(selector)]) node.remove();
  }
  for (const header of [...document.querySelectorAll("header")]) {
    if (!header.closest("article, main")) header.remove();
  }
  const title = normalizedText(document.querySelector("title")?.textContent || "");
  const description = normalizedText(
    document.querySelector('meta[name="description"]')?.getAttribute("content") || "",
  );
  // Some publishers serve an HTML fragment (for example, a top-level pre).
  // The parser's document.body getter can synthesize an empty body for it.
  const root = document.querySelector("article") || document.querySelector("main") || document.querySelector("body") || document;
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
  const blocks = new Set<Node>(root.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,pre,blockquote,tr"));
  let pendingText = "";
  const flushText = () => { const text = normalizedText(pendingText); if (text) lines.push(text); pendingText = ""; };
  const visit = (node: typeof root): void => {
    const tag = "tagName" in node ? String(node.tagName).toLowerCase() : "";
    if (!blocks.has(node)) {
      const separate = /^(?:div|section|dl|dt|dd|br)$/u.test(tag);
      if (separate) flushText();
      for (const child of [...node.childNodes]) {
        if (child.nodeType === 3) pendingText += ` ${child.textContent || ""}`;
        else if (child.nodeType === 1) visit(child as typeof root);
      }
      if (separate) flushText();
      return;
    }
    flushText();
    const text = normalizedText(node.textContent || "");
    if (!text) return;
    if (/^h[1-6]$/u.test(tag)) lines.push(`${"#".repeat(Number(tag[1]))} ${text}`);
    else if (tag === "li") lines.push(`- ${text}`);
    else if (tag === "pre") lines.push(`\`\`\`\n${node.textContent?.trim() || ""}\n\`\`\``);
    else if (tag === "blockquote") lines.push(`> ${text}`);
    else if (tag === "tr") {
      const cells = [...node.querySelectorAll("th,td")].map((cell) => normalizedText(cell.textContent || "")).filter(Boolean);
      if (cells.length) lines.push(cells.join(" | "));
    } else lines.push(text);
  };
  visit(root);
  flushText();
  const body = lines.length ? lines.join("\n\n") : normalizedText(root.textContent || "");
  const content = [body, ...jobMetadata].filter(Boolean).join("\n\n");
  return {
    title: title || new URL(sourceUrl).hostname,
    description,
    content,
    links: links.sort((a, b) => Number(/\.(?:pdf|xlsx?|csv|docx?)(?:[?#]|$)/iu.test(b.url)) - Number(/\.(?:pdf|xlsx?|csv|docx?)(?:[?#]|$)/iu.test(a.url))).slice(0, 100),
    ...(publications.size ? { publication_links: [...publications.values()].sort((a, b) => publicationLinkPriority(b.text) - publicationLinkPriority(a.text)).slice(0, 20) } : {}),
    evidence_kind: root.querySelector("table tr td") ? "table" : links.some((link) => /\.(?:pdf|xlsx?|csv|docx?)(?:[?#]|$)/iu.test(link.url)) ? "link_index" : "page",
  };
}

async function readWeb(input: {
  url: string;
  max_chars: number;
  format: "text" | "html";
  find?: string;
}): Promise<Record<string, unknown>> {
  let targetHost = "";
  try { targetHost = new URL(input.url).hostname.toLowerCase(); } catch { targetHost = ""; }
  const executeFetch = () => webRequest({
    url: input.url,
    headers: { accept: "text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9,*/*;q=0.2" },
  });
  const response = targetHost && isRelayWebHost(targetHost)
    ? await withRelayHostTokenBucket(targetHost, executeFetch, {
        bypassDelay: webRequest !== safeWebRequest,
        onThrottled: (bucket) => recordWebRelayThrottled(bucket),
      })
    : await executeFetch();
  if (response.status < 200 || response.status >= 300) {
    if (response.status === 429 && targetHost && isRelayWebHost(targetHost)) {
      const retryAfterSec = Number(response.headers["retry-after"]);
      noteRelayHostRateLimited(targetHost, Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1_000 : undefined);
    }
    const code = response.status === 401 || response.status === 403
      ? "web_fetch_access_denied"
      : response.status === 429
        ? "web_fetch_rate_limited"
        : response.status >= 500
          ? "web_fetch_server_error"
          : "web_fetch_http_error";
    throw new WebNetworkError(code, `Web page returned HTTP ${response.status}.`, response.network_timings);
  }
  if (targetHost && isRelayWebHost(targetHost)) noteRelayHostSucceeded(targetHost);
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
  const raw = decodeBody(response.body, contentType);
  const extracted = contentType.includes("html") || contentType.includes("xhtml")
    ? extractedHtml(raw, response.url)
    : { title: new URL(response.url).hostname, description: "", content: raw };
  const unavailable = unavailableWebPage(extracted.title, extracted.content);
  if (unavailable) throw new WebNetworkError(unavailable === "challenge" ? "web_fetch_challenge" : "web_fetch_not_found",
    `Web page returned HTTP ${response.status} with ${unavailable === "challenge" ? "a verification or access challenge" : "a missing-page error"} instead of source content. Use another authorized source.`, response.network_timings);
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
    ...("links" in extracted ? { links: extracted.links, publication_links: extracted.publication_links, evidence_kind: extracted.evidence_kind } : { evidence_kind: /^(?:text\/csv|text\/tab-separated-values)(?:;|$)/u.test(contentType) ? "table" : "page" }),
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
