import assert from "node:assert/strict";
import { fork, execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check: () => boolean) {
  const deadline = Date.now() + 15_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, "Driver cleanup did not finish");
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

for (const mode of ["hard crash", "normal close", "pipe loss"]) test(`desktop driver tree stops after controller ${mode}`, { skip: process.platform !== "win32", timeout: 25_000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-driver-crash-"));
  const owner = fork(path.resolve("test/fixtures/desktop-driver-owner.mjs"), [directory], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  const [ready] = await once(owner, "message") as [{ supervisor: number }];
  const pids = [owner.pid!, ready.supervisor];
  try {
    await until(() => fs.existsSync(path.join(directory, "effects")));
    pids.push(...["driver.pid", "leaf.pid"].map(name => Number(fs.readFileSync(path.join(directory, name), "utf8"))));
    const exited = once(owner, "exit");
    if (mode === "hard crash") owner.kill("SIGKILL"); else owner.send(mode === "pipe loss" ? "drop-pipe" : "close");
    await exited;
    await until(() => pids.every(pid => !alive(pid)));
    if (mode !== "hard crash") assert.equal(fs.existsSync(path.join(directory, "paused")), mode === "pipe loss");
    const effects = fs.readFileSync(path.join(directory, "effects"), "utf8");
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(fs.readFileSync(path.join(directory, "effects"), "utf8"), effects);
  } finally {
    for (const pid of pids) if (alive(pid)) execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
