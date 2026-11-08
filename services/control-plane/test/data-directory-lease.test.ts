import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";

import { acquireDataDirectoryLease } from "../src/data-directory-lease.js";

test("Control Plane refuses to share a live data directory and releases it cleanly", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-data-lease-"));
  const first = acquireDataDirectoryLease(dataDir, 4010);

  try {
    assert.throws(
      () => acquireDataDirectoryLease(dataDir, 4110),
      /MY_MATE_DATA_DIR_IN_USE.*pid=.*port=4010/,
    );
  } finally {
    first.release();
  }

  const second = acquireDataDirectoryLease(dataDir, 4110);
  second.release();
  assert.equal(fs.existsSync(path.join(dataDir, ".control-plane.lock")), false);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("Control Plane clears a stale lease when Windows reuses its PID", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-reused-pid-"));
  const lockDir = path.join(dataDir, ".control-plane.lock");
  fs.mkdirSync(lockDir);
  const startedAt = new Date(Date.now() - Math.max(120_000, (process.uptime() * 1_000) + 10_000));
  fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({
    owner_id: "previous-process",
    pid: process.pid,
    port: 4010,
    started_at: startedAt.toISOString(),
    data_dir: path.resolve(dataDir),
  }));

  const lease = acquireDataDirectoryLease(dataDir, 4110);
  try {
    assert.equal(lease.owner.port, 4110);
  } finally {
    lease.release();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Control Plane recovers a lease whose PID was reused by another process", { skip: process.platform !== "win32" }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-other-reused-pid-"));
  const lockDir = path.join(dataDir, ".control-plane.lock");
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { windowsHide: true, stdio: "ignore" });
  await once(child, "spawn");
  fs.mkdirSync(lockDir);
  try {
    const owner = { owner_id: "live-owner", pid: child.pid, port: 4010, started_at: new Date().toISOString(), data_dir: path.resolve(dataDir) };
    fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify(owner));
    assert.throws(() => acquireDataDirectoryLease(dataDir, 4110), /MY_MATE_DATA_DIR_IN_USE/);
    fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ ...owner, owner_id: "exited-owner", started_at: new Date(Date.now() - 120_000).toISOString() }));
    const lease = acquireDataDirectoryLease(dataDir, 4110);
    lease.release();
    assert.equal(child.exitCode, null, "Recycled PID belongs to a different live process and must not be killed.");
  } finally {
    const exited = once(child, "exit"); child.kill(); await exited;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
