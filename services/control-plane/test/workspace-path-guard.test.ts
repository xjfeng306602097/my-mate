import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import { resolveForRead, resolveForWrite, writeFileGuarded } from "../src/workspace-path-guard.js";

test("workspace path guard rejects traversal and symlink reads/writes", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-path-guard-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-path-outside-"));
  try {
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
    fs.mkdirSync(path.join(root, "safe"));
    assert.throws(() => resolveForRead(root, "../secret.txt"), /relative|traversal|escaped/u);
    try {
      fs.symlinkSync(outside, path.join(root, "link"), "junction");
    } catch {
      return;
    }
    assert.throws(() => resolveForRead(root, "link/secret.txt"), (error: unknown) => (error as { code?: string }).code === "workspace_symlink_rejected");
    assert.throws(() => writeFileGuarded(root, "link/new.txt", "blocked"), (error: unknown) => (error as { code?: string }).code === "workspace_symlink_rejected");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("guarded writes create missing parents and replace ordinary files atomically", { skip: process.platform !== "win32" && process.platform !== "linux" }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-path-write-"));
  try {
    const target = writeFileGuarded(root, "nested/result.txt", "hello");
    assert.equal(fs.readFileSync(target, "utf8"), "hello");
    writeFileGuarded(root, "nested/result.txt", "updated");
    assert.equal(fs.readFileSync(target, "utf8"), "updated");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("unsupported native guarded writers fail closed without creating or replacing files", { skip: process.platform === "win32" || process.platform === "linux" }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-unsupported-write-"));
  try {
    fs.writeFileSync(path.join(root, "existing.txt"), "original");
    for (const relative of ["existing.txt", "nested/result.txt"]) {
      assert.throws(() => writeFileGuarded(root, relative, "must not be written"),
        (error: unknown) => (error as { code?: string }).code === "workspace_guarded_write_unsupported");
    }
    assert.equal(fs.readFileSync(path.join(root, "existing.txt"), "utf8"), "original");
    assert.deepEqual(fs.readdirSync(root), ["existing.txt"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Windows guarded writes support deep sandbox paths including longer staging names", { skip: process.platform !== "win32" }, () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-long-write-"));
  const root = path.join(fixture, "sandbox-".repeat(15));
  fs.mkdirSync(root);
  try {
    const relative = `nested-${"x".repeat(50)}/report.txt`;
    const target = writeFileGuarded(root, relative, "long-path evidence");
    assert.equal(fs.readFileSync(target, "utf8"), "long-path evidence");
    writeFileGuarded(root, relative, "updated evidence");
    assert.equal(fs.readFileSync(target, "utf8"), "updated evidence");
    const deepRoot = path.join(root, "deep-".repeat(20));
    assert.ok(deepRoot.length > 260, "Exercise native Windows paths beyond MAX_PATH.");
    fs.mkdirSync(deepRoot);
    const deepFile = writeFileGuarded(deepRoot, "new/sub/report.txt", "deep evidence");
    assert.equal(fs.readFileSync(deepFile, "utf8"), "deep evidence");
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test("guarded write rejects a parent replaced after path validation", () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-path-swap-"));
  const root = path.join(fixture, "root");
  const outside = path.join(fixture, "outside");
  const parent = path.join(root, "sub");
  fs.mkdirSync(parent, { recursive: true });
  fs.mkdirSync(outside);
  const originalMkdir = fs.mkdirSync;
  let swapped = false;
  try {
    fs.mkdirSync = ((target: fs.PathLike, options: fs.MakeDirectoryOptions) => {
      const result = originalMkdir(target, options);
      if (String(target) === parent && !swapped) {
        swapped = true;
        fs.renameSync(parent, path.join(root, "old-sub"));
        fs.symlinkSync(outside, parent, "junction");
      }
      return result;
    }) as typeof fs.mkdirSync;
    try { writeFileGuarded(root, "sub/result.txt", "private payload"); } catch { /* A denied write is safe. */ }
    assert.equal(fs.existsSync(path.join(outside, "result.txt")), false, "never write through the substituted parent");
  } finally {
    fs.mkdirSync = originalMkdir;
    if (swapped) fs.unlinkSync(parent);
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test("Windows guarded writes remain confined during a real competing junction swap", { skip: process.platform !== "win32" }, async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-path-racer-"));
  const root = path.join(fixture, "root");
  const outside = path.join(fixture, "outside");
  const parent = path.join(root, "sub");
  fs.mkdirSync(parent, { recursive: true });
  fs.mkdirSync(outside);
  const attacker = spawn(process.execPath, ["-e", `
    const fs=require('node:fs');const [parent,outside]=process.argv.slice(1);const old=parent+'-old';
    process.stdout.write('ready\\n');
    const until=Date.now()+12000;while(Date.now()<until){
      try{fs.renameSync(parent,old);fs.symlinkSync(outside,parent,'junction');}catch{}
      try{if(fs.lstatSync(parent).isSymbolicLink())fs.unlinkSync(parent);}catch{}
      try{fs.renameSync(old,parent);}catch{}
    }
  `, parent, outside], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const ended = new Promise<void>((resolve) => attacker.once("exit", () => resolve()));
  try {
    await new Promise<void>((resolve, reject) => { attacker.stdout.once("data", () => resolve()); attacker.once("error", reject); });
    for (let i = 0; i < 4; i++) {
      try { writeFileGuarded(root, `sub/result-${i}.txt`, "private payload"); } catch { /* fail closed */ }
    }
    assert.deepEqual(fs.readdirSync(outside), [], "no temp file or payload may escape");
  } finally {
    attacker.kill();
    await ended;
    if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink()) fs.unlinkSync(parent);
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
