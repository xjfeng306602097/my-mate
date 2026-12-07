import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import * as tls from "node:tls";
import { Agent, fetch as undiciFetch } from "undici";
import { CapabilityToolError } from "./capability-registry.js";
import { recordWebFakeIpDetection } from "./control-plane-metrics.js";

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const TRUSTED_DOH_URLS = [
  "https://dns.google/resolve",
  "https://cloudflare-dns.com/dns-query",
  "https://dns.alidns.com/resolve",
  "https://doh.pub/dns-query",
];
const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".lan", ".internal", ".home", ".test"];
const SENSITIVE_REDIRECT_HEADERS = ["authorization", "cookie", "proxy-authorization", "x-api-key"];
const TLS_TRUST_ERROR_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

const blockedAddresses = new BlockList();
const fakeIpAddresses = new BlockList();
fakeIpAddresses.addSubnet("198.18.0.0", 15, "ipv4");
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) blockedAddresses.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) blockedAddresses.addSubnet(network, prefix, "ipv6");

export class WebNetworkError extends CapabilityToolError {
  constructor(readonly code: string, message: string, readonly network_timings?: WebNetworkTimings) {
    super(code, message);
  }
}

export const BROWSER_DNS_FAILURE = "browser_fake_ip_resolution_failed";

/** Older receipts wrapped a page-size limit as a host transport failure. */
export function normalizeWebFailureCode(code: unknown, message: unknown): string {
  return code === "web_request_failed" && /^Web request to .+ failed: Web response exceeds \d+ bytes\.$/u.test(String(message || ""))
    ? "web_response_too_large" : String(code || "");
}

export interface WebNetworkTimings {
  elapsed_ms: number;
  dns_ms: number;
  request_count: number;
  connect_ms: number;
  tls_ms: number;
  first_byte_ms: number;
  download_ms: number;
  fake_ip_detected?: boolean;
}

export interface WebNetworkDiagnostics {
  fake_ip_detections_total: number;
  fake_ip_doh_resolved_total: number;
  fake_ip_doh_failed_total: number;
  fake_ip_sample_hosts: string[];
  last_fake_ip_detected_at: string | null;
}

const webNetworkDiag = {
  fake_ip_detections_total: 0,
  fake_ip_doh_resolved_total: 0,
  fake_ip_doh_failed_total: 0,
  fake_ip_sample_hosts: new Set<string>(),
  last_fake_ip_detected_at: null as string | null,
};

export function getWebNetworkDiagnostics(): WebNetworkDiagnostics {
  return {
    fake_ip_detections_total: webNetworkDiag.fake_ip_detections_total,
    fake_ip_doh_resolved_total: webNetworkDiag.fake_ip_doh_resolved_total,
    fake_ip_doh_failed_total: webNetworkDiag.fake_ip_doh_failed_total,
    fake_ip_sample_hosts: [...webNetworkDiag.fake_ip_sample_hosts],
    last_fake_ip_detected_at: webNetworkDiag.last_fake_ip_detected_at,
  };
}

export function resetWebNetworkDiagnosticsForTests(): void {
  webNetworkDiag.fake_ip_detections_total = 0;
  webNetworkDiag.fake_ip_doh_resolved_total = 0;
  webNetworkDiag.fake_ip_doh_failed_total = 0;
  webNetworkDiag.fake_ip_sample_hosts.clear();
  webNetworkDiag.last_fake_ip_detected_at = null;
}

export function fakeIpRemediationHint(hostname?: string): string {
  const target = hostname ? ` for ${hostname}` : "";
  return `Proxy Fake-IP (198.18.0.0/15) was detected${target}. Add domestic/government domains (e.g. *.gov.cn) to your proxy Fake-IP bypass list or switch DNS to real-IP mode, and configure TAVILY_API_KEY or BRAVE_SEARCH_API_KEY for stable web search.`;
}

export interface SafeWebResponse {
  url: string;
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
  network_timings?: WebNetworkTimings;
}

interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

function normalizedHostname(url: URL): string {
  return url.hostname.toLowerCase().replace(/\.$/u, "");
}

function blockedHostname(hostname: string): boolean {
  return hostname === "localhost" || BLOCKED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

function blockedAddress(address: string, family: number): boolean {
  if (family === 6 && address.toLowerCase().startsWith("::ffff:")) {
    const mapped = address.slice("::ffff:".length);
    if (isIP(mapped) === 4) return blockedAddresses.check(mapped, "ipv4");
  }
  return blockedAddresses.check(address, family === 6 ? "ipv6" : "ipv4");
}

function fakeIpAddress(address: string, family: number): boolean {
  return family === 4 && fakeIpAddresses.check(address, "ipv4");
}

export interface ResolvePublicWebUrlOptions {
  lookupImpl?: (hostname: string) => Promise<ResolvedAddress[]>;
  dohFetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

async function systemLookup(hostname: string): Promise<ResolvedAddress[]> {
  const items = await lookup(hostname, { all: true, verbatim: true });
  return items.map((item) => ({ address: item.address, family: item.family as 4 | 6 }));
}

/**
 * Behind a Fake-IP proxy every request and every redirect hop paid a DNS over
 * HTTPS round trip (0.1 to 1 s in session i1ztlp), and one slow spell of the
 * resolvers failed every search engine in a row. A verified public answer is
 * reused for a few minutes, and for an hour when the resolvers cannot be
 * reached. Connections stay pinned to the verified addresses either way, so
 * this narrows the rebinding window rather than widening it. The cache is per
 * resolver transport so an injected one never shares answers with the real one.
 */
const TRUSTED_DNS_FRESH_MS = 5 * 60_000;
const TRUSTED_DNS_STALE_MS = 60 * 60_000;
const TRUSTED_DNS_REFRESH_TIMEOUT_MS = 2_000;
const TRUSTED_DNS_CACHE_LIMIT = 512;
interface TrustedDnsEntry { addresses: ResolvedAddress[]; resolved_at: number }
const trustedDnsCaches = new WeakMap<typeof fetch, Map<string, TrustedDnsEntry>>();

function trustedDnsCacheFor(fetchImpl: typeof fetch): Map<string, TrustedDnsEntry> {
  let cache = trustedDnsCaches.get(fetchImpl);
  if (!cache) trustedDnsCaches.set(fetchImpl, cache = new Map());
  return cache;
}

async function trustedPublicDnsLookup(hostname: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<ResolvedAddress[]> {
  installSystemCaCertificates();
  const controller = new AbortController();
  const requestSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
  const resolveType = async (baseUrl: string, type: "A" | "AAAA"): Promise<ResolvedAddress[]> => {
    const url = new URL(baseUrl);
    url.searchParams.set("name", hostname);
    url.searchParams.set("type", type);
    const response = await fetchImpl(url, {
      headers: { accept: "application/dns-json" },
      redirect: "error",
      signal: requestSignal,
    });
    if (!response.ok) throw new Error(`Trusted DNS resolver returned HTTP ${response.status}.`);
    const body = await response.json() as {
      Status?: unknown;
      Answer?: Array<{ type?: unknown; data?: unknown }>;
    };
    if (body.Status !== 0) throw new Error(`Trusted DNS resolver returned status ${String(body.Status)}.`);
    return (body.Answer || []).flatMap((answer) => {
      if (typeof answer.data !== "string") return [];
      const family = isIP(answer.data);
      if ((answer.type === 1 && family === 4) || (answer.type === 28 && family === 6)) {
        return [{ address: answer.data, family: family as 4 | 6 }];
      }
      return [];
    });
  };
  const attempts = TRUSTED_DOH_URLS.map(async (baseUrl) => {
    const ipv4 = await resolveType(baseUrl, "A");
    const addresses = ipv4.length ? ipv4 : await resolveType(baseUrl, "AAAA");
    if (addresses.length) return addresses;
    throw new Error("Trusted DNS resolver returned no addresses.");
  });
  let addresses: ResolvedAddress[];
  try {
    addresses = await Promise.any(attempts);
  } catch (error) {
    throw error instanceof AggregateError && error.errors[0] instanceof Error
      ? error.errors[0]
      : error;
  } finally {
    controller.abort();
  }
  const unique = [...new Map(addresses.map((item) => [`${item.family}:${item.address}`, item])).values()];
  return unique;
}

let systemCaInstalled = false;

function installSystemCaCertificates(): void {
  if (systemCaInstalled) return;
  const nodeTls = tls as typeof tls & {
    getCACertificates?: (type: "bundled" | "system" | "extra" | "default") => string[];
    setDefaultCACertificates?: (certificates: string[]) => void;
  };
  if (typeof nodeTls.getCACertificates === "function" && typeof nodeTls.setDefaultCACertificates === "function") {
    const certificates = [...new Set([...nodeTls.getCACertificates("default"), ...nodeTls.getCACertificates("system")])];
    nodeTls.setDefaultCACertificates(certificates);
  }
  systemCaInstalled = true;
}

function nestedErrorCode(error: unknown): string {
  let current = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const code = "code" in current ? String((current as { code?: unknown }).code || "") : "";
    if (code) return code;
    current = "cause" in current ? (current as { cause?: unknown }).cause : null;
  }
  return "";
}

const RETRYABLE_PUBLIC_ADDRESS_ERRORS = new Set(["ECONNRESET", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT", "EPIPE"]);

/** Retry only addresses already checked by the public URL policy. */
export async function requestVerifiedAddresses<T>(
  addresses: ResolvedAddress[],
  signal: AbortSignal,
  request: (address: ResolvedAddress) => Promise<T>,
): Promise<T> {
  const candidates = addresses.slice(0, 4);
  for (const [index, address] of candidates.entries()) {
    signal.throwIfAborted();
    try {
      return await request(address);
    } catch (error) {
      if (index === candidates.length - 1 || !RETRYABLE_PUBLIC_ADDRESS_ERRORS.has(nestedErrorCode(error))) throw error;
    }
  }
  throw new WebNetworkError("web_dns_empty", "No verified public address was available.");
}

export async function resolvePublicWebUrl(value: string | URL, options: ResolvePublicWebUrlOptions = {}): Promise<{
  url: URL;
  addresses: ResolvedAddress[];
  fakeIpDetected?: boolean;
}> {
  const timeoutMs = Math.min(10_000, Math.max(1, options.timeoutMs ?? 10_000));
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      resolvePublicWebUrlAddresses(value, { ...options, signal }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new WebNetworkError("web_dns_timeout", `Public DNS verification timed out after ${timeoutMs} ms.`));
          controller.abort();
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}

async function resolvePublicWebUrlAddresses(value: string | URL, options: ResolvePublicWebUrlOptions): Promise<{
  url: URL;
  addresses: ResolvedAddress[];
  fakeIpDetected?: boolean;
}> {
  let url: URL;
  try {
    url = value instanceof URL ? new URL(value) : new URL(value);
  } catch {
    throw new WebNetworkError("web_url_invalid", "A valid absolute web URL is required.");
  }
  if (!(["http:", "https:"] as string[]).includes(url.protocol)) {
    throw new WebNetworkError("web_url_scheme_blocked", "Only HTTP and HTTPS URLs are supported.");
  }
  if (url.username || url.password) {
    throw new WebNetworkError("web_url_credentials_blocked", "Credentials cannot be embedded in a web URL.");
  }
  const hostname = normalizedHostname(url);
  if (!hostname || blockedHostname(hostname)) {
    throw new WebNetworkError("web_url_private_blocked", "Private and local network hostnames are not available to Web tools.");
  }
  const literalFamily = isIP(hostname);
  let resolved = literalFamily
    ? [{ address: hostname, family: literalFamily as 4 | 6 }]
    : await (options.lookupImpl || systemLookup)(hostname).catch((error) => {
        throw new WebNetworkError(
          "web_dns_failed",
          `DNS lookup failed for ${hostname}: ${error instanceof Error ? error.message : "unknown error"}`,
        );
      });
  if (!resolved.length) throw new WebNetworkError("web_dns_empty", `DNS returned no addresses for ${hostname}.`);
  options.signal?.throwIfAborted();
  let addresses = resolved.map((item) => ({ address: item.address, family: item.family as 4 | 6 }));
  let trustedDns: { cache: Map<string, TrustedDnsEntry>; fresh: boolean } | null = null;
  let fakeIpDetected = false;
  if (
    literalFamily === 0 &&
    addresses.length > 0 &&
    addresses.every((item) => fakeIpAddress(item.address, item.family))
  ) {
    fakeIpDetected = true;
    webNetworkDiag.fake_ip_detections_total += 1;
    webNetworkDiag.last_fake_ip_detected_at = new Date().toISOString();
    if (webNetworkDiag.fake_ip_sample_hosts.size < 12) webNetworkDiag.fake_ip_sample_hosts.add(hostname);
    recordWebFakeIpDetection();
    const fetchImpl = options.dohFetchImpl || fetch;
    const cache = trustedDnsCacheFor(fetchImpl);
    const cached = cache.get(hostname);
    const age = cached ? Date.now() - cached.resolved_at : Number.POSITIVE_INFINITY;
    if (cached && age < TRUSTED_DNS_FRESH_MS) {
      addresses = cached.addresses;
      webNetworkDiag.fake_ip_doh_resolved_total += 1;
    } else {
      const usableStale = cached && age < TRUSTED_DNS_STALE_MS ? cached : null;
      try {
        // With an earlier answer to fall back on, a slow resolver is not worth
        // the request's whole deadline.
        const signal = usableStale
          ? AbortSignal.any([AbortSignal.timeout(TRUSTED_DNS_REFRESH_TIMEOUT_MS), ...(options.signal ? [options.signal] : [])])
          : options.signal;
        resolved = await trustedPublicDnsLookup(hostname, fetchImpl, signal);
        addresses = resolved.map((item) => ({ address: item.address, family: item.family as 4 | 6 }));
        trustedDns = { cache, fresh: true };
        webNetworkDiag.fake_ip_doh_resolved_total += 1;
      } catch (error) {
        options.signal?.throwIfAborted();
        if (!usableStale) {
          webNetworkDiag.fake_ip_doh_failed_total += 1;
          throw new WebNetworkError(
            "web_fake_ip_resolution_failed",
            `The public hostname resolved only to a proxy Fake-IP, and trusted public DNS verification failed: ${error instanceof Error ? error.message : "unknown error"}. ${fakeIpRemediationHint(hostname)}`,
          );
        }
        addresses = usableStale.addresses;
        webNetworkDiag.fake_ip_doh_resolved_total += 1;
      }
    }
  }
  if (addresses.some((item) => blockedAddress(item.address, item.family))) {
    throw new WebNetworkError(
      "web_url_private_blocked",
      "The URL resolves to a private, local, reserved, or non-routable network address.",
    );
  }
  if (trustedDns?.fresh) {
    // Only answers that passed the private-address check are kept.
    trustedDns.cache.delete(hostname);
    trustedDns.cache.set(hostname, { addresses, resolved_at: Date.now() });
    if (trustedDns.cache.size > TRUSTED_DNS_CACHE_LIMIT) trustedDns.cache.delete(trustedDns.cache.keys().next().value!);
  }
  return { url, addresses, ...(fakeIpDetected ? { fakeIpDetected: true } : {}) };
}

function pinnedAgent(addresses: ResolvedAddress[]): Agent {
  installSystemCaCertificates();
  return new Agent({
    connect: {
      lookup: ((
        _hostname: string,
        options: { family?: number; all?: boolean },
        callback: (error: Error | null, address: unknown, family?: number) => void,
      ) => {
        const requestedFamily = typeof options?.family === "number" ? options.family : 0;
        const eligible = requestedFamily === 4 || requestedFamily === 6
          ? addresses.filter((item) => item.family === requestedFamily)
          : addresses;
        const selected = eligible[0];
        if (!selected) {
          callback(new Error("No public DNS address matches the requested network family."), "");
          return;
        }
        if (options?.all) {
          callback(null, eligible.map((item) => ({ address: item.address, family: item.family })));
          return;
        }
        callback(null, selected.address, selected.family);
      }) as never,
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: 250,
    },
    pipelining: 0,
    connections: 1,
  });
}

function pinnedNodeRequest(input: {
  url: URL;
  addresses: ResolvedAddress[];
  method: "GET" | "POST";
  headers: Headers;
  body?: string;
  timeoutMs: number;
  signal: AbortSignal;
  maximumBytes: number;
  timings: WebNetworkTimings;
}): Promise<Response> {
  installSystemCaCertificates();
  const started = performance.now();
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const requestOptions = {
      method: input.method,
      signal: input.signal,
      headers: Object.fromEntries(input.headers.entries()),
      lookup: ((
        _hostname: string,
        options: { family?: number; all?: boolean },
        callback: (error: Error | null, address: unknown, family?: number) => void,
      ) => {
        const requestedFamily = typeof options?.family === "number" ? options.family : 0;
        const eligible = requestedFamily === 4 || requestedFamily === 6
          ? input.addresses.filter((item) => item.family === requestedFamily)
          : input.addresses;
        if (!eligible.length) {
          callback(new Error("No public DNS address matches the requested network family."), "");
          return;
        }
        if (options?.all) {
          callback(null, eligible.map((item) => ({ address: item.address, family: item.family })));
          return;
        }
        callback(null, eligible[0]!.address, eligible[0]!.family);
      }) as never,
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: 250,
    } as Parameters<typeof httpsRequest>[1];
    const request = (input.url.protocol === "https:" ? httpsRequest : httpRequest)(input.url, requestOptions, (response) => {
      const headersReceived = performance.now();
      input.timings.first_byte_ms += headersReceived - started;
      const chunks: Uint8Array[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer) => {
        if (settled) return;
        total += chunk.byteLength;
        if (total > input.maximumBytes) {
          request.destroy(new WebNetworkError("web_response_too_large", `Web response exceeds ${input.maximumBytes} bytes.`));
          return;
        }
        chunks.push(new Uint8Array(chunk));
      });
      response.on("end", () => {
        if (settled) return;
        input.timings.download_ms += performance.now() - headersReceived;
        settled = true;
        const headers = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (Array.isArray(value)) headers.set(name, value.join(", "));
          else if (value !== undefined) headers.set(name, String(value));
        }
        resolve(new Response(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))), {
          status: response.statusCode || 500,
          headers,
        }));
      });
      response.on("error", finishReject);
    });
    request.on("socket", socket => {
      let connectedAt = started;
      socket.once("connect", () => {
        connectedAt = performance.now();
        input.timings.connect_ms += connectedAt - started;
      });
      socket.once("secureConnect", () => {
        input.timings.tls_ms += performance.now() - connectedAt;
      });
    });
    request.setTimeout(input.timeoutMs, () => {
      request.destroy(Object.assign(new Error(`Web request timed out after ${input.timeoutMs} ms.`), { name: "TimeoutError" }));
    });
    request.on("error", finishReject);
    if (input.method === "POST" && input.body !== undefined) request.write(input.body);
    request.end();
  });
}

export async function createPinnedPublicFetch(baseUrl: string | URL): Promise<{
  url: URL;
  fetch: typeof fetch;
  close: () => Promise<void>;
}> {
  const resolved = await resolvePublicWebUrl(baseUrl);
  const agent = pinnedAgent(resolved.addresses);
  const origin = resolved.url.origin;
  const pinnedFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const requestUrl = input instanceof Request
      ? new URL(input.url)
      : input instanceof URL
        ? new URL(input)
        : new URL(input);
    if (requestUrl.origin !== origin) {
      throw new WebNetworkError(
        "web_cross_origin_blocked",
        "Pinned public requests cannot leave the configured origin.",
      );
    }
    const response = await undiciFetch(requestUrl, {
      ...init,
      redirect: "manual",
      dispatcher: agent,
    } as never);
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new WebNetworkError(
        "web_redirect_blocked",
        "Pinned public requests do not follow redirects. Configure the final endpoint URL.",
      );
    }
    return response as unknown as Response;
  };
  return {
    url: resolved.url,
    fetch: pinnedFetch as typeof fetch,
    close: async () => { await agent.close(); },
  };
}

async function readBoundedBody(response: Response, maximumBytes: number): Promise<Uint8Array> {
  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (declaredLength > maximumBytes) {
    throw new WebNetworkError("web_response_too_large", `Web response exceeds ${maximumBytes} bytes.`);
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel();
        throw new WebNetworkError("web_response_too_large", `Web response exceeds ${maximumBytes} bytes.`);
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function responseHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  return headers;
}

export async function safeWebRequest(input: {
  url: string | URL;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeout_ms?: number;
  max_bytes?: number;
  same_origin_redirects?: boolean;
}): Promise<SafeWebResponse> {
  const started = performance.now();
  const timings: WebNetworkTimings = { elapsed_ms: 0, dns_ms: 0, request_count: 0, connect_ms: 0, tls_ms: 0, first_byte_ms: 0, download_ms: 0 };
  let current = input.url instanceof URL ? new URL(input.url) : new URL(input.url);
  let method = input.method || "GET";
  let body = input.body;
  let headers = new Headers(input.headers || {});
  headers.set("user-agent", USER_AGENT);
  if (!headers.has("accept-language")) headers.set("accept-language", "zh-CN,zh;q=0.9,en;q=0.8");
  if (!headers.has("cache-control")) headers.set("cache-control", "no-cache");
  if (!headers.has("pragma")) headers.set("pragma", "no-cache");
  headers.set("accept-encoding", "identity");
  const timeoutMs = Math.min(60_000, Math.max(1_000, Math.floor(input.timeout_ms || DEFAULT_TIMEOUT_MS)));
  const deadlineSignal = AbortSignal.timeout(timeoutMs);
  const deadline = Date.now() + timeoutMs;
  const maximumBytes = Math.min(10 * 1024 * 1024, Math.max(1_024, Math.floor(input.max_bytes || DEFAULT_MAX_BYTES)));

  for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount += 1) {
    if (deadlineSignal.aborted || Date.now() >= deadline) throw new WebNetworkError("web_request_timeout", `Web request timed out after ${timeoutMs} ms.`);
    const dnsStarted = performance.now();
    let resolved: Awaited<ReturnType<typeof resolvePublicWebUrl>>;
    try {
      resolved = await resolvePublicWebUrl(current, { timeoutMs: Math.max(1, deadline - Date.now()), signal: deadlineSignal });
      if (resolved.fakeIpDetected) timings.fake_ip_detected = true;
    } catch (error) {
      timings.elapsed_ms = performance.now() - started;
      if (error instanceof WebNetworkError) {
        if (error.code === "web_fake_ip_resolution_failed") timings.fake_ip_detected = true;
        throw new WebNetworkError(error.code, error.message, timings);
      }
      throw error;
    } finally {
      timings.dns_ms += performance.now() - dnsStarted;
    }
    let response: Response;
    try {
      deadlineSignal.throwIfAborted();
      const requestAddress = (addresses: ResolvedAddress[]) => {
        timings.request_count += 1;
        return pinnedNodeRequest({
          url: resolved.url,
          addresses,
          method,
          headers,
          body: method === "GET" ? undefined : body,
          timeoutMs,
          signal: deadlineSignal,
          maximumBytes,
          timings,
        });
      };
      response = method === "GET"
        ? await requestVerifiedAddresses(resolved.addresses, deadlineSignal, address => requestAddress([address]))
        : await requestAddress(resolved.addresses);
    } catch (error) {
      timings.elapsed_ms = performance.now() - started;
      if (error instanceof WebNetworkError) throw new WebNetworkError(error.code, error.message, timings);
      const timedOut = error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name);
      const errorCode = nestedErrorCode(error);
      const tlsTrustFailed = TLS_TRUST_ERROR_CODES.has(errorCode);
      throw new WebNetworkError(
        timedOut ? "web_request_timeout" : tlsTrustFailed ? "web_tls_certificate_untrusted" : "web_request_failed",
        timedOut
          ? `Web request to ${resolved.url.hostname} timed out after ${timeoutMs} ms.`
          : tlsTrustFailed
            ? `Web request to ${resolved.url.hostname} could not verify its TLS certificate (${errorCode}). Configure the trusted system certificate chain instead of disabling TLS verification.`
          : `Web request to ${resolved.url.hostname} failed: ${error instanceof Error ? error.message : "unknown error"}`,
        timings,
      );
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location) throw new WebNetworkError("web_redirect_invalid", "Web response redirected without a Location header.");
      if (redirectCount === MAX_REDIRECTS) {
        throw new WebNetworkError("web_redirect_limit", `Web request exceeded ${MAX_REDIRECTS} redirects.`);
      }
      const next = new URL(location, resolved.url);
      if (input.same_origin_redirects && next.origin !== resolved.url.origin) {
        throw new WebNetworkError("web_redirect_origin_changed", "The response redirected outside its configured origin.");
      }
      if (next.origin !== resolved.url.origin) {
        const nextHeaders = new Headers(headers);
        for (const name of SENSITIVE_REDIRECT_HEADERS) nextHeaders.delete(name);
        headers = nextHeaders;
      }
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
        headers.delete("content-type");
      }
      current = next;
      continue;
    }

    let responseBody: Uint8Array;
    try {
      responseBody = await readBoundedBody(response, maximumBytes);
    } catch (error) {
      if (error instanceof WebNetworkError) throw error;
      const timedOut = error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name);
      throw new WebNetworkError(
        timedOut ? "web_response_timeout" : "web_response_read_failed",
        timedOut
          ? `Web response from ${resolved.url.hostname} timed out while reading after ${timeoutMs} ms.`
          : `Web response from ${resolved.url.hostname} could not be read: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }

    return {
      url: resolved.url.toString(),
      status: response.status,
      headers: responseHeaders(response),
      body: responseBody,
      network_timings: { ...timings, elapsed_ms: performance.now() - started },
    };
  }
  throw new WebNetworkError("web_redirect_limit", `Web request exceeded ${MAX_REDIRECTS} redirects.`);
}
