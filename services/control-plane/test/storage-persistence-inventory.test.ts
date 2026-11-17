import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { assertPrimaryPersistenceCoverage, inspectPersistenceCoverage } from "../src/storage-persistence-inventory.js";

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE json_records(path TEXT PRIMARY KEY, parent_path TEXT NOT NULL, name TEXT NOT NULL, json_text TEXT NOT NULL)");
  return db;
}

test("persistence inventory classifies active roots and rejects unknown roots", () => {
  const db = database();
  try {
    db.prepare("INSERT INTO json_records(path,parent_path,name,json_text) VALUES(?,?,?,?)").run("sessions/s-1.json", "sessions", "s-1.json", "{}");
    db.prepare("INSERT INTO json_records(path,parent_path,name,json_text) VALUES(?,?,?,?)").run("observability-run-index/r-1.json", "observability-run-index", "r-1.json", "{}");
    const report = inspectPersistenceCoverage(db as never);
    assert.deepEqual(report.unclassified_roots, []);
    assert.equal(report.blocked_roots.length, 0);
    assert.equal(report.eligible, true);
    assert.equal(report.observed_roots.find((entry) => entry.root === "sessions")?.record_count, 1);
  } finally { db.close(); }
});

test("persistence inventory classifies internal metadata and orchestration mirrors", () => {
  const db = database();
  try {
    for (const root of ["_storage", "mission-deltas", "mission-interviews", "agent-capability-plans", "skill-host"]) {
      db.prepare("INSERT INTO json_records(path,parent_path,name,json_text) VALUES(?,?,?,?)").run(`${root}/record.json`, root, "record.json", "{}");
    }
    const report = inspectPersistenceCoverage(db as never);
    assert.deepEqual(report.unclassified_roots, []);
    assert.equal(report.eligible, true);
    assert.equal(report.observed_roots.find((entry) => entry.root === "_storage")?.classification, "derived_rebuildable");
    assert.equal(report.observed_roots.find((entry) => entry.root === "mission-deltas")?.classification, "relational_mirror");
    assert.equal(report.observed_roots.find((entry) => entry.root === "skill-host")?.domains.length, 0);
  } finally { db.close(); }
});

test("persistence inventory registers workflow authority and worker spool roots", () => {
  const db = database();
  try {
    for (const root of ["workflow-authority-claims", "runtime-worker-spool"]) {
      db.prepare("INSERT INTO json_records(path,parent_path,name,json_text) VALUES(?,?,?,?)").run(`${root}/record.json`, root, "record.json", "{}");
    }
    const report = inspectPersistenceCoverage(db as never);
    assert.deepEqual(report.unclassified_roots, []);
    assert.equal(report.eligible, true);
    assert.deepEqual(
      report.observed_roots.filter((entry) => entry.root.includes("workflow-authority") || entry.root.includes("runtime-worker"))
        .map((entry) => entry.root),
      ["runtime-worker-spool", "workflow-authority-claims"],
    );
  } finally { db.close(); }
});

test("primary coverage fails closed for an active blocked or unknown root", () => {
  const db = database();
  try {
    db.prepare("INSERT INTO json_records(path,parent_path,name,json_text) VALUES(?,?,?,?)").run("runs/run.json", "runs", "run.json", "{}");
    // The historical runs root is now a lossless relational mirror (workflow:0016)
    // and therefore no longer blocks workflow-runtime primary cutover.
    assert.doesNotThrow(() => assertPrimaryPersistenceCoverage(db as never, ["workflow-runtime"]));
    db.prepare("INSERT INTO json_records(path,parent_path,name,json_text) VALUES(?,?,?,?)").run("future-root/item.json", "future-root", "item.json", "{}");
    assert.throws(() => assertPrimaryPersistenceCoverage(db as never, ["conversation", "workflow-runtime", "registry", "memory", "artifact-governance"]), /RELATIONAL_PRIMARY_COVERAGE_UNCLASSIFIED/u);
  } finally { db.close(); }
});
