// Shared concurrency & token-bucket pacing for public relay/archive hosts and
// keyless HTML search engines. Prevents parallel Agent DAG nodes from bursting
// simultaneous requests into r.jina.ai, web.archive.org, so.com, bing.com or
// duckduckgo.com and triggering immediate HTTP 429 / anti-bot challenges.

const RELAY_HOST_PATTERNS: Array<{ bucket: string; match: (hostname: string) => boolean }> = [
  { bucket: "r.jina.ai", match: (host) => host === "r.jina.ai" || host.endsWith(".jina.ai") },
  { bucket: "archive.org", match: (host) => host === "archive.org" || host.endsWith(".archive.org") },
  { bucket: "archive.today", match: (host) => /^(?:[^.]+\.)?archive\.(?:ph|today|is|li|md|vn)$/u.test(host) },
  { bucket: "webcache.googleusercontent.com", match: (host) => host === "webcache.googleusercontent.com" },
];

export interface RelayHostLimiterConfig {
  capacity: number;
  refillIntervalMs: number;
  rateLimitCooldownMs: number;
  maxCooldownMs: number;
  sleepImpl?: (ms: number) => Promise<void>;
  nowImpl?: () => number;
}

export interface KeylessSearchGateConfig {
  minIntervalMs: number;
  sleepImpl?: (ms: number) => Promise<void>;
  nowImpl?: () => number;
}

interface RelayBucketState {
  tokens: number;
  lastRefillAt: number;
  cooldownUntil: number;
  rateLimitHits: number;
  queue: Promise<void>;
  inFlight: number;
}

interface SearchGateState {
  lastStartedAt: number;
  queue: Promise<void>;
  inFlight: number;
}

const DEFAULT_RELAY_CONFIG: RelayHostLimiterConfig = {
  capacity: 2,
  refillIntervalMs: 1_500,
  rateLimitCooldownMs: 12_000,
  maxCooldownMs: 60_000,
};

const DEFAULT_SEARCH_GATE_CONFIG: KeylessSearchGateConfig = {
  minIntervalMs: 350,
};

let relayConfig: RelayHostLimiterConfig = { ...DEFAULT_RELAY_CONFIG };
let searchGateConfig: KeylessSearchGateConfig = { ...DEFAULT_SEARCH_GATE_CONFIG };

const relayBuckets = new Map<string, RelayBucketState>();
const searchGates = new Map<string, SearchGateState>();

let totalRelayThrottled = 0;
let totalRelayRateLimited = 0;
let totalSearchThrottled = 0;

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function nowMs(override?: () => number): number {
  return (override || relayConfig.nowImpl || Date.now)();
}

export function normalizeRelayHostBucket(hostname: string): string | null {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/u, "");
  if (!normalized) return null;
  for (const entry of RELAY_HOST_PATTERNS) {
    if (entry.match(normalized)) return entry.bucket;
  }
  return null;
}

export function isRelayWebHost(hostname: string): boolean {
  return normalizeRelayHostBucket(hostname) !== null;
}

function relayBucketFor(bucket: string): RelayBucketState {
  let state = relayBuckets.get(bucket);
  if (!state) {
    state = {
      tokens: relayConfig.capacity,
      lastRefillAt: nowMs(),
      cooldownUntil: 0,
      rateLimitHits: 0,
      queue: Promise.resolve(),
      inFlight: 0,
    };
    relayBuckets.set(bucket, state);
  }
  return state;
}

function refillRelayTokens(state: RelayBucketState, currentNow: number): void {
  if (relayConfig.refillIntervalMs <= 0) {
    state.tokens = relayConfig.capacity;
    state.lastRefillAt = currentNow;
    return;
  }
  const elapsed = Math.max(0, currentNow - state.lastRefillAt);
  const gained = Math.floor(elapsed / relayConfig.refillIntervalMs);
  if (gained > 0) {
    state.tokens = Math.min(relayConfig.capacity, state.tokens + gained);
    state.lastRefillAt += gained * relayConfig.refillIntervalMs;
    if (state.tokens >= relayConfig.capacity) state.lastRefillAt = currentNow;
  }
}

/**
 * Serializes requests to the same shared relay/archive host and enforces a
 * smooth token bucket so sibling DAG workers do not trip upstream HTTP 429s.
 */
export async function withRelayHostTokenBucket<T>(
  hostname: string,
  fn: () => Promise<T>,
  options: { bypassDelay?: boolean; onThrottled?: (bucket: string, waitMs: number) => void } = {},
): Promise<T> {
  const bucket = normalizeRelayHostBucket(hostname);
  if (!bucket) return fn();
  const state = relayBucketFor(bucket);
  const sleep = relayConfig.sleepImpl || defaultSleep;

  let release!: () => void;
  const nextTurn = new Promise<void>((resolve) => { release = resolve; });
  const prior = state.queue;
  state.queue = prior.then(() => nextTurn, () => nextTurn);

  await prior;
  state.inFlight += 1;
  try {
    const currentNow = nowMs();
    refillRelayTokens(state, currentNow);
    let waitMs = 0;
    if (state.cooldownUntil > currentNow) {
      waitMs = Math.max(waitMs, state.cooldownUntil - currentNow);
    }
    if (state.tokens < 1 && relayConfig.refillIntervalMs > 0) {
      const nextTokenAt = state.lastRefillAt + relayConfig.refillIntervalMs;
      waitMs = Math.max(waitMs, Math.max(0, nextTokenAt - currentNow));
    }
    if (waitMs > 0) {
      totalRelayThrottled += 1;
      options.onThrottled?.(bucket, waitMs);
      if (!options.bypassDelay) await sleep(waitMs);
      const afterWait = nowMs();
      refillRelayTokens(state, afterWait);
    }
    state.tokens = Math.max(0, state.tokens - 1);
    return await fn();
  } finally {
    state.inFlight = Math.max(0, state.inFlight - 1);
    release();
  }
}

export function noteRelayHostRateLimited(hostname: string, retryAfterMs?: number): {
  bucket: string | null;
  hits: number;
  cooldown_until: number;
} {
  const bucket = normalizeRelayHostBucket(hostname);
  if (!bucket) return { bucket: null, hits: 0, cooldown_until: 0 };
  const state = relayBucketFor(bucket);
  const currentNow = nowMs();
  state.tokens = 0;
  state.lastRefillAt = currentNow;
  state.rateLimitHits += 1;
  totalRelayRateLimited += 1;
  const backoff = Math.min(
    relayConfig.maxCooldownMs,
    Math.max(
      relayConfig.rateLimitCooldownMs * Math.min(4, 2 ** Math.max(0, state.rateLimitHits - 1)),
      Number.isFinite(retryAfterMs) && (retryAfterMs || 0) > 0 ? Math.floor(retryAfterMs!) : 0,
    ),
  );
  state.cooldownUntil = Math.max(state.cooldownUntil, currentNow + backoff);
  return { bucket, hits: state.rateLimitHits, cooldown_until: state.cooldownUntil };
}

export function noteRelayHostSucceeded(hostname: string): void {
  const bucket = normalizeRelayHostBucket(hostname);
  if (!bucket) return;
  const state = relayBuckets.get(bucket);
  if (!state) return;
  state.rateLimitHits = 0;
  state.cooldownUntil = 0;
}

/**
 * Serializes concurrent calls to the same keyless HTML search engine
 * (so360/bing/duckduckgo) so parallel DAG workers stagger scrapes instead of
 * triggering instant CAPTCHA/redirect-loop anti-bot responses.
 */
export async function withKeylessSearchGate<T>(
  providerId: string,
  fn: () => Promise<T>,
  options: { bypassDelay?: boolean; onThrottled?: (providerId: string, waitMs: number) => void } = {},
): Promise<T> {
  let state = searchGates.get(providerId);
  if (!state) {
    state = { lastStartedAt: 0, queue: Promise.resolve(), inFlight: 0 };
    searchGates.set(providerId, state);
  }
  const sleep = searchGateConfig.sleepImpl || defaultSleep;
  const currentTime = () => (searchGateConfig.nowImpl || Date.now)();

  let release!: () => void;
  const nextTurn = new Promise<void>((resolve) => { release = resolve; });
  const prior = state.queue;
  state.queue = prior.then(() => nextTurn, () => nextTurn);

  await prior;
  state.inFlight += 1;
  try {
    const currentNow = currentTime();
    const minGap = options.bypassDelay ? 0 : searchGateConfig.minIntervalMs;
    const waitMs = state.lastStartedAt > 0 && minGap > 0
      ? Math.max(0, state.lastStartedAt + minGap - currentNow)
      : 0;
    if (waitMs > 0) {
      totalSearchThrottled += 1;
      options.onThrottled?.(providerId, waitMs);
      await sleep(waitMs);
    }
    state.lastStartedAt = currentTime();
    return await fn();
  } finally {
    state.inFlight = Math.max(0, state.inFlight - 1);
    release();
  }
}

export interface RelayLimiterDiagnostics {
  relay_throttled_total: number;
  relay_rate_limited_total: number;
  keyless_search_throttled_total: number;
  relay_buckets: Array<{
    bucket: string;
    tokens: number;
    in_flight: number;
    rate_limit_hits: number;
    cooldown_remaining_ms: number;
  }>;
}

export function getRelayHostLimiterStats(): RelayLimiterDiagnostics {
  const currentNow = nowMs();
  return {
    relay_throttled_total: totalRelayThrottled,
    relay_rate_limited_total: totalRelayRateLimited,
    keyless_search_throttled_total: totalSearchThrottled,
    relay_buckets: [...relayBuckets.entries()].map(([bucket, state]) => {
      refillRelayTokens(state, currentNow);
      return {
        bucket,
        tokens: state.tokens,
        in_flight: state.inFlight,
        rate_limit_hits: state.rateLimitHits,
        cooldown_remaining_ms: Math.max(0, state.cooldownUntil - currentNow),
      };
    }),
  };
}

export function setRelayHostLimiterConfigForTests(config: Partial<RelayHostLimiterConfig> | null): void {
  relayConfig = config ? { ...DEFAULT_RELAY_CONFIG, ...config } : { ...DEFAULT_RELAY_CONFIG };
}

export function setKeylessSearchGateConfigForTests(config: Partial<KeylessSearchGateConfig> | null): void {
  searchGateConfig = config ? { ...DEFAULT_SEARCH_GATE_CONFIG, ...config } : { ...DEFAULT_SEARCH_GATE_CONFIG };
}

export function resetRelayHostLimiterForTests(): void {
  relayBuckets.clear();
  searchGates.clear();
  relayConfig = { ...DEFAULT_RELAY_CONFIG };
  searchGateConfig = { ...DEFAULT_SEARCH_GATE_CONFIG };
  totalRelayThrottled = 0;
  totalRelayRateLimited = 0;
  totalSearchThrottled = 0;
}
