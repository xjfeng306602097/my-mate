export function createAsyncResourceState() {
  return { phase: "idle", error: "", lastUpdatedAt: "" };
}

export function beginAsyncResource(state, { hasData = false } = {}) {
  return {
    ...(state || createAsyncResourceState()),
    phase: hasData ? "stale" : "loading",
    error: "",
  };
}

export function resolveAsyncResource(state, itemCount = 0, updatedAt = new Date().toISOString()) {
  return {
    ...(state || createAsyncResourceState()),
    phase: itemCount > 0 ? "ready" : "empty",
    error: "",
    lastUpdatedAt: updatedAt,
  };
}

export function rejectAsyncResource(state, error, { hasData = false } = {}) {
  return {
    ...(state || createAsyncResourceState()),
    phase: hasData ? "stale" : "error",
    error: error instanceof Error ? error.message : String(error || "Request failed."),
  };
}

export function asyncResourcePresentation(state, itemCount = 0) {
  const phase = state?.phase || "idle";
  if ((phase === "loading" || phase === "idle") && itemCount === 0) return "loading";
  if (phase === "error" && itemCount === 0) return "error";
  if (phase === "empty" && itemCount === 0) return "empty";
  if (phase === "stale") return "stale";
  return "ready";
}
