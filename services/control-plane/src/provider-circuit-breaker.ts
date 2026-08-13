export type ProviderCircuitState = "closed" | "open" | "half_open";

interface CircuitEntry {
  failures: number;
  openedAtMs: number | null;
  halfOpenProbeActive: boolean;
}

const circuits = new Map<string, CircuitEntry>();
const FAILURE_THRESHOLD = 3;
const RESET_TIMEOUT_MS = 60_000;

function circuitKey(connectionId: string, model: string): string {
  return `${connectionId}\u0000${model}`;
}

export function getProviderCircuitState(
  connectionId: string,
  model: string,
  nowMs = Date.now(),
): { state: ProviderCircuitState; failures: number; retry_at: string | null } {
  const entry = circuits.get(circuitKey(connectionId, model));
  if (!entry || entry.failures < FAILURE_THRESHOLD || entry.openedAtMs === null) {
    return { state: "closed", failures: entry?.failures || 0, retry_at: null };
  }
  const retryAtMs = entry.openedAtMs + RESET_TIMEOUT_MS;
  return {
    state: nowMs >= retryAtMs ? "half_open" : "open",
    failures: entry.failures,
    retry_at: new Date(retryAtMs).toISOString(),
  };
}

export function acquireProviderCircuit(
  connectionId: string,
  model: string,
  nowMs = Date.now(),
): { allowed: boolean; state: ProviderCircuitState } {
  const key = circuitKey(connectionId, model);
  const state = getProviderCircuitState(connectionId, model, nowMs).state;
  if (state === "closed") return { allowed: true, state };
  if (state === "open") return { allowed: false, state };
  const entry = circuits.get(key)!;
  if (entry.halfOpenProbeActive) return { allowed: false, state };
  entry.halfOpenProbeActive = true;
  return { allowed: true, state };
}

/** Record one complete Provider round failure, after transport retries finish. */
export function recordProviderCircuitFailure(connectionId: string, model: string, nowMs = Date.now()): void {
  const key = circuitKey(connectionId, model);
  const current = circuits.get(key) || { failures: 0, openedAtMs: null, halfOpenProbeActive: false };
  const failures = current.failures + 1;
  circuits.set(key, {
    failures,
    openedAtMs: failures >= FAILURE_THRESHOLD ? nowMs : null,
    halfOpenProbeActive: false,
  });
}

export function recordProviderCircuitSuccess(connectionId: string, model: string): void {
  circuits.delete(circuitKey(connectionId, model));
}

/**
 * Allow one explicit, user-triggered recovery attempt to act as the half-open
 * probe without waiting for the passive reset window. Automatic retries never
 * call this path, and acquireProviderCircuit still fences concurrent probes.
 */
export function requestProviderCircuitRecoveryProbe(connectionId: string, model: string): boolean {
  const key = circuitKey(connectionId, model);
  const entry = circuits.get(key);
  if (!entry || entry.failures < FAILURE_THRESHOLD || entry.openedAtMs === null || entry.halfOpenProbeActive) {
    return false;
  }
  entry.openedAtMs = 0;
  entry.halfOpenProbeActive = false;
  return true;
}

export function resetProviderCircuitBreakersForTest(): void {
  circuits.clear();
}
