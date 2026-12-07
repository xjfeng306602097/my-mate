// Live, in-memory web host & failed-URL circuit shared by every sub-agent session of one Agent DAG.
// Sessions of the same DAG run concurrently, so state is looked up at call time, not copied at creation.
const TTL_MS = 60 * 60 * 1000;
const MAX_SCOPES = 256;
const MAX_HOSTS_PER_SCOPE = 256;
const MAX_FAILED_URLS_PER_SCOPE = 256;
const MAX_SEARCH_CACHE_PER_SCOPE = 64;
const SEARCH_CACHE_TTL_MS = 60 * 1000;
const SEARCH_OUTAGE_THRESHOLD = 2;
const SEARCH_OUTAGE_BASE_BACKOFF_MS = 20_000;
const SEARCH_OUTAGE_MAX_BACKOFF_MS = 120_000;

export interface SharedFailedWebUrlRecord {
  code: string;
  http_status?: number;
  message?: string;
  recovery_hint?: string;
  original_action_id?: string;
}

export interface SharedSearchBackoffState {
  active: boolean;
  retry_after_ms: number;
  consecutive_failures: number;
  last_code: string;
  challenge_providers: string[];
}

export interface SharedWebCircuitSnapshot {
  blocked_hosts_count: number;
  blocked_hosts: string[];
  failed_urls_count: number;
  search_cache_entries: number;
  search_outage_active: boolean;
  search_consecutive_failures: number;
  search_backoff_remaining_ms: number;
  search_challenge_providers: string[];
}

interface Scope {
  touched_at: number;
  hosts: Map<string, string>;
  server_errors: Map<string, number>;
  relay_rate_limits: Map<string, number>;
  failed_urls: Map<string, SharedFailedWebUrlRecord>;
  host_challenge_urls: Map<string, Set<string>>;
  search_cache: Map<string, { expires_at: number; result: Record<string, unknown> }>;
  search_outage: {
    consecutive_failures: number;
    backoff_until: number;
    last_code: string;
    challenge_providers: Set<string>;
  };
}

const scopes = new Map<string, Scope>();

export function webHostScopeKeyForSession(session: { workspace_id?: string; metadata?: Record<string, unknown> }): string | undefined {
  const dagId = session.metadata?.agent_dag_id;
  return typeof dagId === "string" && dagId.trim() ? `${session.workspace_id || "default"}:${dagId.trim()}` : undefined;
}

function scopeFor(key: string, create: boolean): Scope | undefined {
  const now = Date.now();
  for (const [id, scope] of scopes) if (now - scope.touched_at > TTL_MS) scopes.delete(id);
  let scope = scopes.get(key);
  if (!scope && create) {
    while (scopes.size >= MAX_SCOPES) scopes.delete(scopes.keys().next().value as string);
    scope = {
      touched_at: now,
      hosts: new Map(),
      server_errors: new Map(),
      relay_rate_limits: new Map(),
      failed_urls: new Map(),
      host_challenge_urls: new Map(),
      search_cache: new Map(),
      search_outage: {
        consecutive_failures: 0,
        backoff_until: 0,
        last_code: "",
        challenge_providers: new Set(),
      },
    };
    scopes.set(key, scope);
  }
  if (scope) scope.touched_at = now;
  return scope;
}

export function sharedBlockedWebHost(key: string, host: string): string | undefined {
  return scopeFor(key, false)?.hosts.get(host);
}

export function shareBlockedWebHost(key: string, host: string, reason: string): void {
  const scope = scopeFor(key, true)!;
  if (!scope.hosts.has(host) && scope.hosts.size >= MAX_HOSTS_PER_SCOPE) scope.hosts.delete(scope.hosts.keys().next().value as string);
  if (!scope.hosts.has(host)) scope.hosts.set(host, reason);
}

/** Records one 5xx from a host and returns the scope-wide count. */
export function shareWebHostServerError(key: string, host: string): number {
  const scope = scopeFor(key, true)!;
  const count = (scope.server_errors.get(host) || 0) + 1;
  if (scope.server_errors.size >= MAX_HOSTS_PER_SCOPE && !scope.server_errors.has(host)) scope.server_errors.delete(scope.server_errors.keys().next().value as string);
  scope.server_errors.set(host, count);
  return count;
}

/** Returns a terminal failed-URL receipt already observed by a sibling node in this DAG. */
export function sharedFailedWebUrl(key: string, url: string): SharedFailedWebUrlRecord | undefined {
  return scopeFor(key, false)?.failed_urls.get(url);
}

/** Shares a compact terminal URL failure across sibling nodes of the same DAG so dead URLs are never re-fetched. */
export function shareFailedWebUrl(key: string, url: string, record: SharedFailedWebUrlRecord): void {
  const scope = scopeFor(key, true)!;
  if (!scope.failed_urls.has(url) && scope.failed_urls.size >= MAX_FAILED_URLS_PER_SCOPE) {
    scope.failed_urls.delete(scope.failed_urls.keys().next().value as string);
  }
  if (!scope.failed_urls.has(url)) scope.failed_urls.set(url, { ...record });
}

/** Records a distinct challenge/access-denied URL on a host across the DAG and returns the scope-wide distinct URL count. */
export function shareWebHostChallengeUrl(key: string, host: string, url: string): number {
  const scope = scopeFor(key, true)!;
  let urls = scope.host_challenge_urls.get(host);
  if (!urls) {
    if (scope.host_challenge_urls.size >= MAX_HOSTS_PER_SCOPE) {
      scope.host_challenge_urls.delete(scope.host_challenge_urls.keys().next().value as string);
    }
    urls = new Set<string>();
    scope.host_challenge_urls.set(host, urls);
  }
  urls.add(url);
  return urls.size;
}

/** Records one HTTP 429 from a shared relay/archive bucket across the DAG and returns the scope-wide count. */
export function shareWebRelayRateLimit(key: string, bucket: string): number {
  const scope = scopeFor(key, true)!;
  const count = (scope.relay_rate_limits.get(bucket) || 0) + 1;
  if (scope.relay_rate_limits.size >= MAX_HOSTS_PER_SCOPE && !scope.relay_rate_limits.has(bucket)) {
    scope.relay_rate_limits.delete(scope.relay_rate_limits.keys().next().value as string);
  }
  scope.relay_rate_limits.set(bucket, count);
  return count;
}

/** Looks up a live DAG-scoped search receipt so sibling nodes reuse identical queries without re-scraping. */
export function sharedSearchResult(key: string, cacheKey: string, nowMs = Date.now()): Record<string, unknown> | undefined {
  const scope = scopeFor(key, false);
  if (!scope) return undefined;
  const entry = scope.search_cache.get(cacheKey);
  if (!entry) return undefined;
  if (entry.expires_at <= nowMs) {
    scope.search_cache.delete(cacheKey);
    return undefined;
  }
  return structuredClone(entry.result);
}

/** Stores a usable DAG-scoped search result for sibling nodes. */
export function shareSearchResult(key: string, cacheKey: string, result: Record<string, unknown>, nowMs = Date.now()): void {
  const scope = scopeFor(key, true)!;
  for (const [existingKey, existing] of scope.search_cache) {
    if (existing.expires_at <= nowMs) scope.search_cache.delete(existingKey);
  }
  if (!scope.search_cache.has(cacheKey) && scope.search_cache.size >= MAX_SEARCH_CACHE_PER_SCOPE) {
    scope.search_cache.delete(scope.search_cache.keys().next().value as string);
  }
  scope.search_cache.set(cacheKey, { expires_at: nowMs + SEARCH_CACHE_TTL_MS, result: structuredClone(result) });
}

/** Checks whether the DAG's shared web_search outage backoff window is currently active. */
export function sharedSearchBackoff(key: string, nowMs = Date.now()): SharedSearchBackoffState {
  const scope = scopeFor(key, false);
  if (!scope) {
    return { active: false, retry_after_ms: 0, consecutive_failures: 0, last_code: "", challenge_providers: [] };
  }
  const remaining = Math.max(0, scope.search_outage.backoff_until - nowMs);
  return {
    active: remaining > 0,
    retry_after_ms: remaining,
    consecutive_failures: scope.search_outage.consecutive_failures,
    last_code: scope.search_outage.last_code,
    challenge_providers: [...scope.search_outage.challenge_providers],
  };
}

/** Records a DAG-wide all-provider search failure (e.g. web_search_challenge / web_redirect_limit) and opens a shared backoff window after repeated hits. */
export function recordSharedSearchFailure(
  key: string,
  info: { code: string; challengeProviders?: string[]; nowMs?: number },
): SharedSearchBackoffState {
  const scope = scopeFor(key, true)!;
  const now = info.nowMs ?? Date.now();
  scope.search_outage.consecutive_failures += 1;
  scope.search_outage.last_code = info.code;
  for (const provider of info.challengeProviders || []) scope.search_outage.challenge_providers.add(provider);
  if (scope.search_outage.consecutive_failures >= SEARCH_OUTAGE_THRESHOLD) {
    const exponent = Math.min(4, scope.search_outage.consecutive_failures - SEARCH_OUTAGE_THRESHOLD);
    const duration = Math.min(SEARCH_OUTAGE_MAX_BACKOFF_MS, SEARCH_OUTAGE_BASE_BACKOFF_MS * (2 ** exponent));
    scope.search_outage.backoff_until = Math.max(scope.search_outage.backoff_until, now + duration);
  }
  return sharedSearchBackoff(key, now);
}

/** Clears the DAG-wide shared search outage backoff after any usable search response. */
export function recordSharedSearchSuccess(key: string): void {
  const scope = scopeFor(key, false);
  if (!scope) return;
  scope.search_outage.consecutive_failures = 0;
  scope.search_outage.backoff_until = 0;
  scope.search_outage.last_code = "";
  scope.search_outage.challenge_providers.clear();
}

/** Returns a compact observability snapshot of the live web circuit state for one DAG scope. */
export function getSharedWebCircuitSnapshot(key: string, nowMs = Date.now()): SharedWebCircuitSnapshot {
  const scope = scopeFor(key, false);
  if (!scope) {
    return {
      blocked_hosts_count: 0,
      blocked_hosts: [],
      failed_urls_count: 0,
      search_cache_entries: 0,
      search_outage_active: false,
      search_consecutive_failures: 0,
      search_backoff_remaining_ms: 0,
      search_challenge_providers: [],
    };
  }
  const remaining = Math.max(0, scope.search_outage.backoff_until - nowMs);
  return {
    blocked_hosts_count: scope.hosts.size,
    blocked_hosts: [...scope.hosts.keys()].slice(0, 20),
    failed_urls_count: scope.failed_urls.size,
    search_cache_entries: scope.search_cache.size,
    search_outage_active: remaining > 0,
    search_consecutive_failures: scope.search_outage.consecutive_failures,
    search_backoff_remaining_ms: remaining,
    search_challenge_providers: [...scope.search_outage.challenge_providers],
  };
}

export function resetAgentDagWebHostCircuitForTests(): void {
  scopes.clear();
}
