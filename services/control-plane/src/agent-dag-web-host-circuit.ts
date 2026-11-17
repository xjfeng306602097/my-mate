// Live, in-memory web host circuit shared by every sub-agent session of one Agent DAG.
// Sessions of the same DAG run concurrently, so state is looked up at call time, not copied at creation.
const TTL_MS = 60 * 60 * 1000;
const MAX_SCOPES = 256;
const MAX_HOSTS_PER_SCOPE = 256;

interface Scope {
  touched_at: number;
  hosts: Map<string, string>;
  server_errors: Map<string, number>;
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
    scope = { touched_at: now, hosts: new Map(), server_errors: new Map() };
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

export function resetAgentDagWebHostCircuitForTests(): void {
  scopes.clear();
}
