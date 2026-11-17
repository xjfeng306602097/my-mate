const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { DEFAULT_MAX_AGE_MS, pruneEvidenceDirectory } = require("../src/evidence-gc.cjs");

function createRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-evidence-gc-"));
}

function writeEvidence(ownerRoot, name, ageMs, now) {
  const filePath = path.join(ownerRoot, name);
  fs.writeFileSync(filePath, "png");
  const stamp = (now - ageMs) / 1000;
  fs.utimesSync(filePath, stamp, stamp);
  return filePath;
}

test("pruneEvidenceDirectory removes expired evidence and empty owner directories", () => {
  const root = createRoot();
  const now = Date.UTC(2026, 9, 22, 12, 0, 0);
  try {
    const taskRoot = path.join(root, "task-fresh");
    const staleRoot = path.join(root, "task-stale");
    fs.mkdirSync(taskRoot);
    fs.mkdirSync(staleRoot);
    const fresh = writeEvidence(taskRoot, `${now}-aaaaaaaaaaaa.png`, 60_000, now);
    const expired = writeEvidence(taskRoot, `${now - 1}-bbbbbbbbbbbb.png`, DEFAULT_MAX_AGE_MS + 60_000, now);
    const staleOnly = writeEvidence(staleRoot, `${now - 2}-cccccccccccc.png`, DEFAULT_MAX_AGE_MS + 60_000, now);
    const foreign = path.join(taskRoot, "notes.txt");
    fs.writeFileSync(foreign, "keep");

    const summary = pruneEvidenceDirectory(root, { now });
    assert.deepEqual(summary, { scanned: 3, removed: 2, owners: 2 });
    assert.equal(fs.existsSync(fresh), true);
    assert.equal(fs.existsSync(expired), false);
    assert.equal(fs.existsSync(staleOnly), false);
    assert.equal(fs.existsSync(staleRoot), false);
    assert.equal(fs.existsSync(taskRoot), true);
    assert.equal(fs.existsSync(foreign), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pruneEvidenceDirectory keeps the newest files up to the per-owner cap", () => {
  const root = createRoot();
  const now = Date.UTC(2026, 9, 22, 12, 0, 0);
  try {
    const ownerRoot = path.join(root, "task-count");
    fs.mkdirSync(ownerRoot);
    const paths = [];
    for (let index = 0; index < 5; index += 1) {
      paths.push(writeEvidence(ownerRoot, `${now - index}-${String(index).padStart(12, "a")}.png`, index * 1_000, now));
    }
    const summary = pruneEvidenceDirectory(root, { now, maxFilesPerOwner: 2, maxAgeMs: 0 });
    assert.deepEqual(summary, { scanned: 5, removed: 3, owners: 1 });
    assert.deepEqual(
      paths.map((filePath) => fs.existsSync(filePath)),
      [true, true, false, false, false],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pruneEvidenceDirectory ignores non-evidence files and missing roots", () => {
  const root = createRoot();
  try {
    fs.writeFileSync(path.join(root, "loose.png"), "png");
    fs.mkdirSync(path.join(root, "task-empty"));
    assert.deepEqual(pruneEvidenceDirectory(root), { scanned: 0, removed: 0, owners: 0 });
    assert.deepEqual(pruneEvidenceDirectory(path.join(root, "does-not-exist")), { scanned: 0, removed: 0, owners: 0 });
    assert.deepEqual(pruneEvidenceDirectory(""), { scanned: 0, removed: 0, owners: 0 });
    assert.equal(fs.existsSync(path.join(root, "task-empty")), true, "owners without evidence are not touched");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
