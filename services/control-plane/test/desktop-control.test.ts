import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { DesktopControl } from "../src/desktop-control.js";

async function contender(directory: string): Promise<{ child: ChildProcess; result: { ok: boolean; code?: string } }> {
  const child = fork(path.resolve("test/fixtures/desktop-control-child.ts"), [directory], {
    execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: { ...process.env, MY_MATE_DATA_DIR: path.join(directory, `cp-${Math.random()}`) },
  });
  const [result] = await once(child, "message");
  return { child, result: result as { ok: boolean; code?: string } };
}

test("desktop ownership is exclusive across processes and recovers after owner crash", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-desktop-mutex-"));
  const children: ChildProcess[] = [];
  try {
    const first = await contender(directory); children.push(first.child);
    assert.equal(first.result.ok, true);
    const second = await contender(directory); children.push(second.child);
    assert.deepEqual(second.result, { ok: false, code: "desktop_control_busy" });
    const exited = once(first.child, "exit"); first.child.kill(); await exited;
    const recovery = new DesktopControl({ directory });
    assert.deepEqual(await recovery.control("status"), { paused: true, busy: false });
    await assert.rejects(recovery.acquire(async () => {}), { code: "desktop_paused_for_user" });
    await recovery.control("resume");
    const next = await Promise.all([contender(directory), contender(directory)]);
    children.push(...next.map(item => item.child));
    assert.equal(next.filter(item => item.result.ok).length, 1);
    assert.equal(next.filter(item => item.result.code === "desktop_control_busy").length, 1);
  } finally {
    await Promise.all(children.filter(child => child.exitCode === null && child.signalCode === null).map(async child => {
      const exited = once(child, "exit"); child.kill(); await exited;
    }));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("human takeover stops the remote owner and persists until explicit user resume", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-desktop-pause-"));
  const owner = await contender(directory);
  const control = new DesktopControl({ directory });
  try {
    assert.equal(owner.result.ok, true);
    assert.deepEqual(await control.control("status"), { paused: false, busy: true });
    assert.deepEqual(await control.control("pause"), { paused: true, busy: false });
    assert.equal(fs.readFileSync(path.join(directory, "stopped.txt"), "utf8"), "stopped");
    await assert.rejects(control.acquire(async () => {}), { code: "desktop_paused_for_user" });
    const restarted = new DesktopControl({ directory });
    await assert.rejects(restarted.acquire(async () => {}), { code: "desktop_paused_for_user" });
    assert.deepEqual(await restarted.control("resume"), { paused: false, busy: false });
    await restarted.acquire(async () => {});
    assert.equal(restarted.assertActive(), undefined);
    restarted.release();
  } finally {
    control.release();
    if (owner.child.exitCode === null && owner.child.signalCode === null) {
      const exited = once(owner.child, "exit"); owner.child.kill(); await exited;
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
