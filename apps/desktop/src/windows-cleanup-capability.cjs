const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { isWithinRoot, sensitivePathReason } = require("./workspace-capability.cjs");

const PLAN_TTL_MS = 30 * 60 * 1000;
const MAX_CANDIDATES = 500;
const MAX_SCANNED_ENTRIES = 20_000;
const MIN_AGE_MS = 24 * 60 * 60 * 1000;

function cleanupError(code, message) {
  return Object.assign(new Error(message), { code });
}

function cleanupRoots(env = process.env) {
  const local = env.LOCALAPPDATA;
  const windows = env.SystemRoot;
  return Object.fromEntries([
    ["user_temp", local && path.join(local, "Temp")],
    ["windows_temp", windows && path.join(windows, "Temp")],
    ["user_crash_dumps", local && path.join(local, "CrashDumps")],
    ["windows_crash_dumps", windows && path.join(windows, "Minidump")],
    ["error_reports", local && path.join(local, "Microsoft", "Windows", "WER")],
  ].filter(([, root]) => root));
}

async function checkedPath(root, target) {
  if (!path.isAbsolute(target) || !isWithinRoot(root, target) || sensitivePathReason(target)
    || target.split(path.sep).some((segment) => [".git", ".ssh", ".aws", ".azure", ".gnupg"].includes(segment.toLowerCase()))) {
    throw cleanupError("cleanup_path_denied", "Cleanup access is restricted to fixed temporary and diagnostic directories.");
  }
  const relative = path.relative(path.parse(root).root, target);
  let cursor = path.parse(root).root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    if (/[:\0]|[. ]$/u.test(segment)) throw cleanupError("cleanup_path_denied", "Ambiguous Windows paths are not eligible for cleanup.");
    cursor = path.join(cursor, segment);
    const stat = await fs.promises.lstat(cursor);
    if (stat.isSymbolicLink()) throw cleanupError("cleanup_link_denied", "Cleanup never follows symbolic links or directory junctions.");
  }
  const canonicalRoot = await fs.promises.realpath(root);
  const canonicalTarget = await fs.promises.realpath(target);
  if (canonicalRoot !== root || canonicalTarget !== target) {
    throw cleanupError("cleanup_path_changed", "Cleanup directory identity changed; scan its canonical path again.");
  }
  return await fs.promises.lstat(target);
}

class WindowsCleanupHost {
  constructor(options) {
    this.planDirectory = options.planDirectory;
    this.roots = options.roots || cleanupRoots();
    this.platform = options.platform || process.platform;
    this.confirm = options.confirm;
    this.assertActive = options.assertActive;
    this.now = options.now || Date.now;
    this.confirmationTimeoutMs = options.confirmationTimeoutMs ?? 5 * 60 * 1000;
    this.confirmationPollMs = options.confirmationPollMs ?? 1000;
    this.busy = new Set();
  }

  planFile(planId) {
    if (!/^cleanup_[a-f0-9-]{36}$/u.test(planId || "")) throw cleanupError("cleanup_plan_invalid", "A valid frozen cleanup plan is required.");
    return path.join(this.planDirectory, `${planId}.json`);
  }

  async save(plan) {
    await fs.promises.mkdir(this.planDirectory, { recursive: true });
    const target = this.planFile(plan.plan_id);
    const temporary = `${target}.${randomUUID()}.tmp`;
    await fs.promises.writeFile(temporary, JSON.stringify(plan), { mode: 0o600 });
    await fs.promises.rename(temporary, target);
  }

  async load(sessionId, planId) {
    const plan = JSON.parse(await fs.promises.readFile(this.planFile(planId), "utf8").catch(() => {
      throw cleanupError("cleanup_plan_missing", "Cleanup plan is unavailable. Scan again; no files were deleted.");
    }));
    if (plan.session_id !== sessionId) throw cleanupError("cleanup_plan_owner_mismatch", "Cleanup plans cannot be shared across task sessions.");
    return plan;
  }

  async execute(request) {
    if (this.platform !== "win32") throw cleanupError("cleanup_platform_unsupported", "This cleanup capability supports Windows only.");
    if (!request.sessionId) throw cleanupError("cleanup_session_required", "A task session is required.");
    if (request.capabilityId === "desktop_cleanup_scan") return await this.scan(request.sessionId, request.arguments || {});
    if (request.capabilityId === "desktop_cleanup_execute") return await this.clean(request);
    throw cleanupError("desktop_capability_unsupported", "Unknown Windows cleanup capability.");
  }

  async scan(sessionId, args) {
    const categories = args.categories || Object.keys(this.roots);
    if (!Array.isArray(categories) || !categories.length || categories.some((category) => !this.roots[category])) {
      throw cleanupError("cleanup_category_invalid", "Only fixed Windows cleanup categories may be scanned.");
    }
    const ageHours = args.min_age_hours ?? 168;
    if (!Number.isInteger(ageHours) || ageHours < 24 || ageHours > 8760) throw cleanupError("cleanup_age_invalid", "Cleanup requires files at least 24 hours old.");
    let targets = [...new Set(categories)].map((category) => ({ category, root: path.resolve(this.roots[category]), target: path.resolve(this.roots[category]) }));
    if (args.target_path !== undefined) {
      if (typeof args.target_path !== "string" || !path.isAbsolute(args.target_path) || args.target_path.startsWith("\\\\")) {
        throw cleanupError("cleanup_path_denied", "Cleanup target must be an absolute local path in a fixed cleanup directory.");
      }
      const target = path.resolve(args.target_path);
      targets = targets.filter(({ root }) => isWithinRoot(root, target)).map((scope) => ({ ...scope, target }));
      if (!targets.length) throw cleanupError("cleanup_path_denied", "This path is outside the permitted cleanup directories.");
    }
    const started = this.now();
    const candidates = [];
    const unavailable = [];
    let scanned = 0;
    let skipped = 0;
    let truncated = false;
    const queue = [...targets];
    while (queue.length) {
      if (scanned >= MAX_SCANNED_ENTRIES || candidates.length >= MAX_CANDIDATES || this.now() - started >= 15_000) {
        truncated = true;
        break;
      }
      const scope = queue.shift();
      try {
        const stat = await checkedPath(scope.root, scope.target);
        scanned += 1;
        if (stat.isDirectory()) {
          const directory = await fs.promises.opendir(scope.target);
          for await (const entry of directory) {
            if (scanned + queue.length >= MAX_SCANNED_ENTRIES || this.now() - started >= 15_000) { truncated = true; break; }
            queue.push({ ...scope, target: path.join(scope.target, entry.name) });
          }
        } else if (stat.isFile() && stat.nlink === 1 && started - Math.max(stat.mtimeMs, stat.birthtimeMs) >= ageHours * 60 * 60 * 1000) {
          candidates.push({ category: scope.category, root: scope.root, path: scope.target, size_bytes: stat.size, mtime_ms: stat.mtimeMs, birthtime_ms: stat.birthtimeMs, dev: stat.dev, ino: stat.ino });
        } else skipped += 1;
      } catch (error) {
        skipped += 1;
        if (unavailable.length < 20) unavailable.push({ path: scope.target, code: error.code || "cleanup_read_failed" });
      }
    }
    const plan = { plan_id: `cleanup_${randomUUID()}`, session_id: sessionId, created_at: started, expires_at: started + PLAN_TTL_MS, status: "ready", candidates, targets, truncated };
    await this.save(plan);
    return {
      ok: true, plan_id: plan.plan_id, expires_at: new Date(plan.expires_at).toISOString(),
      candidate_count: candidates.length, candidate_bytes: candidates.reduce((total, file) => total + file.size_bytes, 0),
      min_age_hours: ageHours, scanned_entries: scanned, skipped_entries: skipped, truncated,
      scope: targets.map(({ category, target }) => ({ category, path: target })),
      candidates: candidates.slice(0, 20).map((file) => ({ category: file.category, path: file.path, size_bytes: file.size_bytes })),
      unavailable, deletion_performed: false, confirmation_required: true,
      unsupported: ["Windows updates", "WinSxS", "Windows.old", "hibernation", "pagefile", "restore points", "arbitrary host commands"],
    };
  }

  async clean(request) {
    const planId = request.arguments?.plan_id;
    if (this.busy.has(planId)) throw cleanupError("cleanup_plan_busy", "This cleanup plan is already being reviewed or executed.");
    this.busy.add(planId);
    try {
      const plan = await this.load(request.sessionId, planId);
      if (plan.status === "completed") return { ...plan.receipt, replayed: true };
      if (plan.status !== "ready") throw cleanupError("cleanup_plan_interrupted", "Cleanup was interrupted. Scan again; completed deletions are not repeated.");
      if (this.now() >= plan.expires_at) throw cleanupError("cleanup_plan_expired", "Cleanup plan expired. Scan again before deleting any files.");
      if (!plan.candidates.length) return { ok: true, plan_id: planId, deleted_count: 0, deleted_bytes: 0, message: "No eligible files were found; no cleanup was performed." };
      if (!this.confirm || !this.assertActive) throw cleanupError("cleanup_confirmation_unavailable", "A live Desktop action and native user confirmation are required.");
      const confirmed = await this.awaitConfirmation(request, plan.expires_at, {
        title: "Delete old Windows cleanup files?",
        message: `Permanently delete ${plan.candidates.length} previously inspected files?`,
        detail: `Scope:\n${plan.targets.map(({ target }) => target).join("\n")}\n\nMeasured file bytes: ${plan.candidates.reduce((total, file) => total + file.size_bytes, 0)}\n${plan.truncated ? "Partial scan: only this frozen batch will be deleted.\n" : ""}\nFiles include:\n${plan.candidates.slice(0, 8).map((file) => file.path).join("\n")}\n\nThis cannot be undone. Recent or changed files are skipped. No directories, services, Windows components, hibernation, pagefiles or restore points are changed. Actual free space must be checked after cleanup.`,
      });
      if (!confirmed) throw cleanupError("desktop_cleanup_denied", "The user declined cleanup. No files were deleted.");
      await this.assertActive(request);
      if (this.now() >= plan.expires_at) throw cleanupError("cleanup_plan_expired", "Cleanup plan expired while awaiting confirmation. Scan again.");
      plan.status = "executing";
      await this.save(plan);
      const receipt = { ok: true, plan_id: planId, deleted_count: 0, deleted_bytes: 0, skipped_count: 0, failed_count: 0, items: [], free_space_verified: false };
      const deadline = this.now() + 45_000;
      for (const file of plan.candidates) {
        await this.assertActive(request);
        try {
          if (this.now() >= deadline) throw cleanupError("cleanup_execution_bounded", "Cleanup time limit reached; remaining files were not deleted.");
          if (this.roots[file.category] !== file.root) throw cleanupError("cleanup_scope_changed", "Cleanup directory configuration changed.");
          const stat = await checkedPath(file.root, file.path);
          if (!stat.isFile() || stat.nlink !== 1 || stat.size !== file.size_bytes || stat.mtimeMs !== file.mtime_ms || stat.birthtimeMs !== file.birthtime_ms || stat.dev !== file.dev || stat.ino !== file.ino || this.now() - Math.max(stat.mtimeMs, stat.birthtimeMs) < MIN_AGE_MS) {
            throw cleanupError("cleanup_file_changed", "This file changed or is no longer eligible; it was not deleted.");
          }
          await fs.promises.unlink(file.path);
          receipt.deleted_count += 1;
          receipt.deleted_bytes += file.size_bytes;
          receipt.items.push({ path: file.path, status: "deleted", size_bytes: file.size_bytes });
        } catch (error) {
          const skipped = ["ENOENT", "cleanup_file_changed", "cleanup_link_denied", "cleanup_path_changed", "cleanup_scope_changed", "cleanup_execution_bounded"].includes(error.code);
          if (skipped) receipt.skipped_count += 1;
          else receipt.failed_count += 1;
          receipt.items.push({ path: file.path, status: skipped ? "skipped" : "failed", code: error.code || "cleanup_delete_failed" });
        }
        plan.receipt = receipt;
        await this.save(plan);
      }
      plan.status = "completed";
      receipt.outcome = receipt.failed_count || receipt.skipped_count ? "partial" : "completed";
      await this.save(plan);
      return receipt;
    } finally {
      this.busy.delete(planId);
    }
  }

  async awaitConfirmation(request, expiresAt, presentation) {
    await this.assertActive(request);
    const controller = new AbortController();
    let timer;
    let poll;
    let checking = false;
    const cancelled = new Promise((_, reject) => {
      const cancel = (error) => {
        if (controller.signal.aborted) return;
        reject(error);
        controller.abort(error);
      };
      timer = setTimeout(() => cancel(cleanupError(
        "desktop_capability_timeout",
        "Cleanup confirmation expired. No files were deleted. Rescan cleanup to review a new plan; deletion requires a new native confirmation.",
      )), Math.max(1, Math.min(this.confirmationTimeoutMs, expiresAt - this.now())));
      poll = setInterval(async () => {
        if (checking || controller.signal.aborted) return;
        checking = true;
        try {
          await this.assertActive(request);
        } catch (error) {
          cancel(error);
        } finally {
          checking = false;
        }
      }, this.confirmationPollMs);
    });
    try {
      const confirmed = await Promise.race([
        cancelled,
        this.confirm({ ...presentation, signal: controller.signal }, request),
      ]);
      if (controller.signal.aborted) throw controller.signal.reason;
      return confirmed;
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
      controller.abort();
    }
  }
}

module.exports = { WindowsCleanupHost, cleanupRoots };
