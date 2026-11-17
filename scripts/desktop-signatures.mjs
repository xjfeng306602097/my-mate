import { execFileSync } from "node:child_process";
import path from "node:path";

function readWindowsSignatures(files) {
  if (process.platform !== "win32") throw new Error("Windows artifact signatures must be verified on Windows.");
  // Paths travel as JSON on stdin, never as PowerShell source.
  const command = "$ErrorActionPreference='Stop'; [Console]::InputEncoding=[Text.Encoding]::UTF8; [Console]::OutputEncoding=[Text.Encoding]::UTF8; $paths=ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd()); $items=@(foreach ($artifact in $paths) { $file=[string]$artifact; $s=Get-AuthenticodeSignature -LiteralPath $file; [PSCustomObject]@{path=$file;status=[string]$s.Status;signer_thumbprint=$s.SignerCertificate.Thumbprint} }); ConvertTo-Json -InputObject $items -Compress";
  const system = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0");
  return JSON.parse(execFileSync(path.join(system, "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", command], {
    input: JSON.stringify(files), encoding: "utf8", windowsHide: true, timeout: 30_000,
    env: { ...process.env, PSModulePath: path.join(system, "Modules") },
  }).replace(/^\uFEFF/u, ""));
}

export function verifyWindowsArtifactSignatures(files, inspect = readWindowsSignatures) {
  if (!files.length || files.some(file => typeof file !== "string" || !path.isAbsolute(file))) throw new Error("Signature verification requires absolute artifact paths.");
  const signatures = inspect(files);
  for (const file of files) {
    const signature = Array.isArray(signatures) && signatures.find(item => item.path === file);
    if (!signature || signature.status !== "Valid" || !signature.signer_thumbprint) {
      throw new Error(`Invalid Windows artifact signature: ${path.basename(file)} (${signature?.status || "missing"}).`);
    }
  }
  return signatures;
}
