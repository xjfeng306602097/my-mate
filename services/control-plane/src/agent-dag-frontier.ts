/**
 * Pure scheduling decision for queued DAG nodes.
 *
 * The runner owns state changes (skipping nodes, waiting for a retry, and
 * execution).  Keeping the selection here side-effect free makes the
 * dependency/routing contract independently testable and prevents that
 * policy from being duplicated across recovery paths.
 */
export interface FrontierRouteState {
  explicit: boolean;
  satisfied: boolean;
  resolved: boolean;
}

export interface FrontierNode {
  status: string;
}

export interface DagFrontier<TNode extends FrontierNode> {
  dependencySkipped: TNode[];
  candidates: TNode[];
  waitingForRetry: TNode[];
  availableCandidates: TNode[];
}

export function computeFrontier<TNode extends FrontierNode>(input: {
  nodes: readonly TNode[];
  now: number;
  routeState: (node: TNode) => FrontierRouteState;
  dependenciesResolved: (node: TNode) => boolean;
  dependenciesSatisfied: (node: TNode) => boolean;
  retryNotBefore: (node: TNode) => number;
}): DagFrontier<TNode> {
  const queued = input.nodes.filter((node) => node.status === "queued");
  const dependencySkipped = queued.filter((node) => {
    const route = input.routeState(node);
    return route.explicit
      ? route.resolved && !route.satisfied
      : input.dependenciesResolved(node) && !input.dependenciesSatisfied(node);
  });
  const candidates = queued.filter((node) => {
    const route = input.routeState(node);
    return route.explicit ? route.satisfied : input.dependenciesSatisfied(node);
  });
  const waitingForRetry = candidates.filter((node) => input.retryNotBefore(node) > input.now);
  return {
    dependencySkipped,
    candidates,
    waitingForRetry,
    availableCandidates: candidates.filter((node) => input.retryNotBefore(node) <= input.now),
  };
}
