import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// Windows Job Object launcher. A PowerShell wrapper creates the job, assigns
// ITSELF to it, then starts the target, so the target and every descendant are
// born inside the job (no suspended-start race). Killing the wrapper (timeout)
// or the parent dying closes the job handle, and KILL_ON_JOB_CLOSE ends the
// whole tree. This is process containment only: no filesystem or network
// isolation, and no restricted/low-integrity token.
export interface JobObjectLimits {
  /** Max simultaneously active processes in the job (default 64). */
  activeProcesses?: number;
  /** Per-process and whole-job committed memory cap in MiB (default 2048). */
  memoryMiB?: number;
  /** Hard CPU cap across all cores, 1-100 percent (default 80). */
  cpuPercent?: number;
}

const source = String.raw`
using System;
using System.Runtime.InteropServices;
public static class MyMateJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long PerProc, PerJob; public uint Flags; public UIntPtr MinWs, MaxWs; public uint Active; public UIntPtr Affinity; public uint Priority, Sched; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong a,b,c,d,e,f; }
  [StructLayout(LayoutKind.Sequential)] struct Ext { public Basic B; public Io I; public UIntPtr ProcMem, JobMem, PeakProc, PeakJob; }
  [StructLayout(LayoutKind.Sequential)] struct Cpu { public uint Flags, Rate; }
  [StructLayout(LayoutKind.Sequential)] struct Ui { public uint Flags; }
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr a, string n);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j, int c, IntPtr i, uint l);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  static void Set<T>(IntPtr job, int cls, T v) where T : struct {
    int size = Marshal.SizeOf(typeof(T)); IntPtr buf = Marshal.AllocHGlobal(size);
    try { Marshal.StructureToPtr(v, buf, false); if (!SetInformationJobObject(job, cls, buf, (uint)size)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "SetInformationJobObject " + cls); }
    finally { Marshal.FreeHGlobal(buf); }
  }
  public static void Contain(uint active, ulong memBytes, uint cpuPercent) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    var e = new Ext();
    // KILL_ON_JOB_CLOSE | ACTIVE_PROCESS | PROCESS_MEMORY | JOB_MEMORY. BREAKAWAY_OK is deliberately absent.
    e.B.Flags = 0x2000 | 0x8 | 0x100 | 0x200; e.B.Active = active;
    e.ProcMem = (UIntPtr)memBytes; e.JobMem = (UIntPtr)memBytes;
    Set(job, 9, e);
    var c = new Cpu(); c.Flags = 0x1 | 0x4; c.Rate = cpuPercent * 100; Set(job, 15, c);
    // DESKTOP|DISPLAYSETTINGS|EXITWINDOWS|GLOBALATOMS|HANDLES|READCLIPBOARD|SYSTEMPARAMETERS|WRITECLIPBOARD
    var u = new Ui(); u.Flags = 0xFF; Set(job, 4, u);
    if (!AssignProcessToJobObject(job, System.Diagnostics.Process.GetCurrentProcess().Handle)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "AssignProcessToJobObject");
    // The job handle intentionally stays open until this wrapper exits.
  }
}
`;

/** Standard CommandLineToArgvW quoting for one argument. */
export function quoteWindowsArgument(value: string): string {
  if (value !== "" && !/[\s"]/u.test(value)) return value;
  let out = '"'; let slashes = 0;
  for (const ch of value) {
    if (ch === "\\") { slashes += 1; continue; }
    if (ch === '"') { out += "\\".repeat(slashes * 2 + 1) + '"'; slashes = 0; continue; }
    out += "\\".repeat(slashes) + ch; slashes = 0;
  }
  return out + "\\".repeat(slashes * 2) + '"';
}

const powershellPath = () => path.join(process.env.SystemRoot || "C:/Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const encode = (script: string) => Buffer.from(script, "utf16le").toString("base64");
let assemblyPath: string | null = null;

/** Compiles the C# helper once to a DLL keyed by source hash; later spawns only load it. */
export function ensureJobAssembly(): string {
  if (assemblyPath && fs.existsSync(assemblyPath)) return assemblyPath;
  const directory = path.join(process.env.MY_MATE_DATA_DIR || os.tmpdir(), "windows-job-helper");
  const dll = path.join(directory, `job-${createHash("sha256").update(source).digest("hex").slice(0, 16)}.dll`);
  if (!fs.existsSync(dll)) {
    fs.mkdirSync(directory, { recursive: true });
    const temporary = `${dll}.${process.pid}.tmp`;
    const compile = `$ErrorActionPreference='Stop'
Add-Type -OutputAssembly '${temporary.replace(/'/gu, "''")}' -OutputType Library -TypeDefinition @'
${source}
'@`;
    const result = spawnSync(powershellPath(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encode(compile)], { windowsHide: true, encoding: "utf8", timeout: 60_000 });
    if (result.status !== 0) { fs.rmSync(temporary, { force: true }); throw Object.assign(new Error(`Job Object helper compile failed: ${result.stderr || result.error?.message || ""}`), { code: "native_isolation_unavailable" }); }
    try { fs.renameSync(temporary, dll); } catch { fs.rmSync(temporary, { force: true }); }
  }
  return assemblyPath = dll;
}

const wrapper = (dll: string) => `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
Add-Type -Path '${dll.replace(/'/gu, "''")}'
$r = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:MY_MATE_JOB_REQUEST)) | ConvertFrom-Json
Remove-Item Env:MY_MATE_JOB_REQUEST
[MyMateJob]::Contain([uint32]$r.active, [uint64]$r.memory, [uint32]$r.cpu)
$p = New-Object Diagnostics.ProcessStartInfo
$f = [string]$r.file; $a = [string]$r.args
$app = Get-Command $f -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($app) { $f = $app.Source }
if ($f -match '\\.(cmd|bat)$') { $a = '/d /s /c ""' + $f + '" ' + $a + '"'; $f = $env:ComSpec }
$p.FileName = $f; $p.Arguments = $a; $p.UseShellExecute = $false
$c = [Diagnostics.Process]::Start($p); $c.WaitForExit(); exit $c.ExitCode`;

export function jobObjectLaunch(file: string, args: string[], limits: JobObjectLimits = {}): { executable: string; args: string[]; env: Record<string, string> } {
  const request = {
    file, args: args.map(quoteWindowsArgument).join(" "),
    active: Math.max(1, limits.activeProcesses ?? 64),
    memory: Math.max(64, limits.memoryMiB ?? 2048) * 1024 * 1024,
    cpu: Math.min(100, Math.max(1, limits.cpuPercent ?? 80)),
  };
  return {
    executable: `${process.env.SystemRoot || "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encode(wrapper(ensureJobAssembly()))],
    env: { MY_MATE_JOB_REQUEST: Buffer.from(JSON.stringify(request)).toString("base64") },
  };
}
