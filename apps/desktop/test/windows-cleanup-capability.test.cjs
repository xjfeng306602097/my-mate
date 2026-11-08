const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { WindowsCleanupHost, cleanupRoots } = require("../src/windows-cleanup-capability.cjs");

async function fixture(context, options = {}) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "my-mate-cleanup-test-"));
  const canonical = await fs.promises.realpath(directory);
  const root = path.join(canonical, "Temp");
  await fs.promises.mkdir(root);
  context.after(() => fs.promises.rm(canonical, { recursive: true, force: true }));
  const old = path.join(root, "old.txt");
  const recent = path.join(root, "recent.txt");
  await fs.promises.writeFile(old, "old disposable fixture");
  await fs.promises.writeFile(recent, "recent fixture");
  const clock = { now: Date.now() + 9 * 24 * 60 * 60 * 1000 };
  await fs.promises.utimes(recent, new Date(clock.now), new Date(clock.now));
  let confirmations = 0;
  const host = new WindowsCleanupHost({
    planDirectory: path.join(canonical, "plans"), roots: { user_temp: root }, platform: "win32", now: () => clock.now,
    confirm: async (detail) => { confirmations += 1; assert.match(detail.detail, /cannot be undone/u); return true; },
    assertActive: async () => {}, ...options,
  });
  const scan = () => host.execute({ sessionId: "cleanup-session", capabilityId: "desktop_cleanup_scan", arguments: {} });
  const clean = (planId) => host.execute({ sessionId: "cleanup-session", actionId: "delete-action", capabilityId: "desktop_cleanup_execute", arguments: { plan_id: planId } });
  return { directory: canonical, root, old, recent, host, clock, scan, clean, confirmations: () => confirmations };
}

test("cleanup roots are fixed; missing environment values never turn into the working directory", () => {
  assert.deepEqual(cleanupRoots({}), {});
  const roots = cleanupRoots({ LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local", SystemRoot: "C:\\Windows" });
  assert.equal(Object.keys(roots).length, 5);
  assert.ok(Object.values(roots).every((root) => /Temp|CrashDumps|Minidump|WER/u.test(root)));
});

test("scan freezes measured old files; approval deletes only unchanged candidates and replay is idempotent", async (context) => {
  const fixtureData = await fixture(context);
  const scan = await fixtureData.scan();
  assert.equal(scan.candidate_count, 1);
  assert.equal(scan.deletion_performed, false);
  assert.equal(fixtureData.confirmations(), 0);
  await fs.promises.writeFile(path.join(fixtureData.root, "created-after-scan.txt"), "untouched");
  const receipt = await fixtureData.clean(scan.plan_id);
  assert.equal(receipt.deleted_count, 1);
  assert.equal(receipt.free_space_verified, false);
  assert.equal(fs.existsSync(fixtureData.old), false);
  assert.equal(fs.existsSync(fixtureData.recent), true);
  assert.equal(fs.existsSync(path.join(fixtureData.root, "created-after-scan.txt")), true);
  assert.equal(fixtureData.confirmations(), 1);
  const replay = await fixtureData.clean(scan.plan_id);
  assert.equal(replay.replayed, true);
  assert.equal(replay.deleted_count, 1);
  assert.equal(fixtureData.confirmations(), 1);
});

test("host cleanup refuses arbitrary C-drive paths, traversal, keys, sensitive files and young-file overrides", async (context) => {
  const fixtureData = await fixture(context);
  for (const target of [fixtureData.directory, path.join(fixtureData.root, "..", "outside.txt"), "../outside", "\\\\server\\share"]) {
    await assert.rejects(() => fixtureData.host.scan("cleanup-session", { target_path: target }), { code: "cleanup_path_denied" });
  }
  await assert.rejects(() => fixtureData.host.scan("cleanup-session", { min_age_hours: 0 }), { code: "cleanup_age_invalid" });
  await fs.promises.writeFile(path.join(fixtureData.root, ".env"), "secret");
  const scan = await fixtureData.scan();
  assert.equal(scan.candidate_count, 1);
  assert.ok(scan.unavailable.some((entry) => entry.code === "cleanup_path_denied"));
  await assert.rejects(() => fixtureData.host.load("cleanup-session", "../elsewhere"), { code: "cleanup_plan_invalid" });
});

test("denied confirmation, expired plans and cross-session plans never delete files", async (context) => {
  const fixtureData = await fixture(context, { confirm: async () => false });
  const scan = await fixtureData.scan();
  await assert.rejects(() => fixtureData.host.clean({ sessionId: "other-session", arguments: { plan_id: scan.plan_id } }), { code: "cleanup_plan_owner_mismatch" });
  await assert.rejects(() => fixtureData.clean(scan.plan_id), { code: "desktop_cleanup_denied" });
  assert.equal(fs.existsSync(fixtureData.old), true);
  fixtureData.clock.now += 31 * 60 * 1000;
  await assert.rejects(() => fixtureData.clean(scan.plan_id), { code: "cleanup_plan_expired" });
  assert.equal(fs.existsSync(fixtureData.old), true);
});

test("changed files and junctions are skipped without following links", async (context) => {
  const fixtureData = await fixture(context);
  const outside = path.join(fixtureData.directory, "outside");
  await fs.promises.mkdir(outside);
  await fs.promises.writeFile(path.join(outside, "protected.txt"), "outside cleanup");
  await fs.promises.symlink(outside, path.join(fixtureData.root, "junction"), "junction");
  const scan = await fixtureData.scan();
  assert.equal(scan.candidate_count, 1);
  assert.ok(scan.unavailable.some((entry) => entry.code === "cleanup_link_denied"));
  await fs.promises.appendFile(fixtureData.old, " changed");
  const result = await fixtureData.clean(scan.plan_id);
  assert.equal(result.deleted_count, 0);
  assert.equal(result.skipped_count, 1);
  assert.equal(fs.existsSync(fixtureData.old), true);
  assert.equal(fs.existsSync(path.join(outside, "protected.txt")), true);
});

test("persisted plans survive Desktop restart; interrupted execution requires a fresh scan", async (context) => {
  let checks = 0;
  const fixtureData = await fixture(context, { assertActive: async () => { if (++checks > 2) throw Object.assign(new Error("Stopped"), { code: "action_stopped" }); } });
  const scan = await fixtureData.scan();
  const restarted = new WindowsCleanupHost({ ...fixtureData.host, confirm: async () => true });
  assert.equal((await restarted.load("cleanup-session", scan.plan_id)).status, "ready");
  await assert.rejects(() => fixtureData.clean(scan.plan_id), { code: "action_stopped" });
  assert.equal(fs.existsSync(fixtureData.old), true);
  await assert.rejects(() => restarted.clean({ sessionId: "cleanup-session", arguments: { plan_id: scan.plan_id } }), { code: "cleanup_plan_interrupted" });
});

test("native approval cannot race another execution of the same plan", async (context) => {
  let approve;
  const waiting = new Promise((resolve) => { approve = resolve; });
  const fixtureData = await fixture(context, { confirm: () => waiting });
  const scan = await fixtureData.scan();
  const first = fixtureData.clean(scan.plan_id);
  await assert.rejects(() => fixtureData.clean(scan.plan_id), { code: "cleanup_plan_busy" });
  approve(false);
  await assert.rejects(() => first, { code: "desktop_cleanup_denied" });
  assert.equal(fs.existsSync(fixtureData.old), true);
});

test("confirmation timeout aborts the native prompt, releases busy and rejects late approval", async (context) => {
  let signal;
  let approve;
  const fixtureData = await fixture(context, {
    confirmationTimeoutMs: 30,
    confirm: (options) => { signal = options.signal; return new Promise((resolve) => { approve = resolve; }); },
  });
  const scan = await fixtureData.scan();
  await assert.rejects(() => fixtureData.clean(scan.plan_id), { code: "desktop_capability_timeout" });
  assert.equal(signal.aborted, true);
  assert.equal(fixtureData.host.busy.size, 0);
  approve(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fs.existsSync(fixtureData.old), true);
  fixtureData.host.confirm = async () => false;
  await assert.rejects(() => fixtureData.clean(scan.plan_id), { code: "desktop_cleanup_denied" });
  assert.equal(fs.existsSync(fixtureData.old), true);
});

test("a stopped or terminal action cancels waiting confirmation without deleting or retaining busy", async (context) => {
  let active = true;
  let signal;
  let shown;
  const ready = new Promise((resolve) => { shown = resolve; });
  const fixtureData = await fixture(context, {
    confirmationPollMs: 5,
    confirm: (options) => { signal = options.signal; shown(); return new Promise(() => {}); },
    assertActive: async () => { if (!active) throw Object.assign(new Error("Action is no longer active"), { code: "desktop_cleanup_action_invalid" }); },
  });
  const scan = await fixtureData.scan();
  const pending = fixtureData.clean(scan.plan_id);
  await ready;
  active = false;
  await assert.rejects(pending, { code: "desktop_cleanup_action_invalid" });
  assert.equal(signal.aborted, true);
  assert.equal(fixtureData.host.busy.size, 0);
  assert.equal(fs.existsSync(fixtureData.old), true);
});
