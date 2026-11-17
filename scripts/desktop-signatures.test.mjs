import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { verifyWindowsArtifactSignatures } from "./desktop-signatures.mjs";

test("a publish signature gate rejects untrusted, missing and partially covered artifacts", () => {
  const files = [path.resolve("setup.exe"), path.resolve("My Mate.exe")];
  const signed = files.map(file => ({ path: file, status: "Valid", signer_thumbprint: "public-certificate-thumbprint" }));
  assert.equal(verifyWindowsArtifactSignatures(files, () => signed).length, 2);
  for (const status of ["NotSigned", "HashMismatch", "NotTrusted", "UnknownError"]) {
    assert.throws(() => verifyWindowsArtifactSignatures(files, () => [signed[0], { ...signed[1], status }]), /Invalid Windows artifact signature/u);
  }
  assert.throws(() => verifyWindowsArtifactSignatures(files, () => [signed[0]]), /missing/u);
  assert.throws(() => verifyWindowsArtifactSignatures(files, () => signed.map(item => ({ ...item, signer_thumbprint: null }))), /Invalid Windows artifact signature/u);
  assert.throws(() => verifyWindowsArtifactSignatures([]), /absolute artifact paths/u);
});

test("native Authenticode rejects an unsigned file even with PowerShell syntax in its filename", { skip: process.platform !== "win32" }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-signature-"));
  const file = path.join(root, "unsigned'$name-验收.exe");
  fs.writeFileSync(file, "This is not a signed executable.");
  try { assert.throws(() => verifyWindowsArtifactSignatures([file]), /Invalid Windows artifact signature/u); }
  finally { fs.unlinkSync(file); fs.rmdirSync(root); }
});

test("native Authenticode accepts a trusted Windows executable", { skip: process.platform !== "win32" }, () => {
  const file = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  assert.equal(verifyWindowsArtifactSignatures([file])[0].status, "Valid");
});
