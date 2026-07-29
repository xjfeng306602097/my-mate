export function nextLiveEnduranceTargets(targets, completedTarget, status) {
  if (status === 0) return targets.filter((target) => target > completedTarget);
  return [];
}

export function skippedLiveEnduranceResults(targets, completedTarget, status) {
  return targets.filter((target) => target > completedTarget).map((target) => ({
    target,
    status: null,
    skipped: true,
    reason: `Previous ${completedTarget.toLocaleString()} target failed with exit ${status}.`,
  }));
}
