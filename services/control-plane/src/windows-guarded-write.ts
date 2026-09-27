import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";

// Windows has no openat API in Node. Pin every ancestor without write/delete
// sharing, then rename the written file by HANDLE (never reopen its temp name).
// Keep source embedded so the compiled desktop package carries the helper too.
const source = String.raw`
using System;
using System.IO;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class GuardedWorkspaceWrite {
  [StructLayout(LayoutKind.Sequential)] struct Info {
    public uint Attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CreateDirectory(string name, IntPtr security);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Info info);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle handle, int kind, IntPtr info, uint size);
  static Exception Error(string operation) { return new IOException(operation + ": " + new Win32Exception(Marshal.GetLastWin32Error()).Message); }
  // Node supplies an absolute drive path. Extended Win32 names keep both the
  // output and its longer temporary name independent of legacy MAX_PATH.
  static string NativePath(string value) { return @"\\?\" + value; }
  static Info Inspect(SafeFileHandle handle) {
    Info info;
    if (!GetFileInformationByHandle(handle, out info)) throw Error("Inspect handle");
    if ((info.Attributes & 0x400) != 0) throw new IOException("workspace_symlink_rejected");
    return info;
  }
  static void Pin(string directory, List<SafeFileHandle> pins) {
    var handle = CreateFile(NativePath(directory), 0x80, 1, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
    if (handle.IsInvalid) { handle.Dispose(); throw Error("Pin workspace directory"); }
    pins.Add(handle);
    if ((Inspect(handle).Attributes & 0x10) == 0) throw new IOException("workspace_parent_not_directory");
  }
  public static void Write(string root, string relative, byte[] bytes) {
    var pins = new List<SafeFileHandle>();
    SafeFileHandle temporary = null;
    try {
      string volume = Path.GetPathRoot(root);
      if (volume.Length != 3 || volume[1] != ':') throw new IOException("workspace_root_unsupported");
      string current = volume;
      Pin(current, pins);
      foreach (string part in root.Substring(volume.Length).Split(new char[]{'\\','/'}, StringSplitOptions.RemoveEmptyEntries)) {
        current = Path.Combine(current, part);
        Pin(current, pins);
      }
      string[] segments = relative.Split('/');
      for (int index = 0; index < segments.Length - 1; index++) {
        current = Path.Combine(current, segments[index]);
        // Its parent remains pinned; a competing creator can only cause this
        // operation or the subsequent no-follow open to fail closed.
        if (!CreateDirectory(NativePath(current), IntPtr.Zero) && Marshal.GetLastWin32Error() != 183) throw Error("Create workspace directory");
        Pin(current, pins);
      }
      string target = Path.Combine(current, segments[segments.Length - 1]);
      using (var existing = CreateFile(NativePath(target), 0x80, 1, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
        if (!existing.IsInvalid) {
          var info = Inspect(existing);
          if ((info.Attributes & 0x10) != 0 || info.Links > 1) throw new IOException("workspace_target_rejected");
        } else {
          int code = Marshal.GetLastWin32Error();
          if (code != 2) throw Error("Inspect workspace target");
        }
      }
      string tempName = Path.Combine(current, ".my-mate-" + Guid.NewGuid().ToString("N") + ".tmp");
      temporary = CreateFile(NativePath(tempName), 0x40010000, 0, IntPtr.Zero, 1, 0x00200080, IntPtr.Zero);
      if (temporary.IsInvalid) throw Error("Create workspace file");
      using (var stream = new FileStream(temporary, FileAccess.Write)) {
        try {
        stream.Write(bytes, 0, bytes.Length);
        stream.Flush(true);
        byte[] name = System.Text.Encoding.Unicode.GetBytes(@"\??\" + target);
        int rootOffset = IntPtr.Size == 8 ? 8 : 4;
        int lengthOffset = rootOffset + IntPtr.Size;
        int nameOffset = lengthOffset + 4;
        // FileNameLength excludes the terminator, but Windows rename paths can
        // still inspect the following WCHAR. Keep it allocated and zeroed.
        int size = nameOffset + name.Length + 2;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try {
          for (int i = 0; i < size; i++) Marshal.WriteByte(buffer, i, 0);
          Marshal.WriteInt32(buffer, 0, 1);
          Marshal.WriteIntPtr(buffer, rootOffset, IntPtr.Zero);
          Marshal.WriteInt32(buffer, lengthOffset, name.Length);
          Marshal.Copy(name, 0, IntPtr.Add(buffer, nameOffset), name.Length);
          if (!SetFileInformationByHandle(temporary, 3, buffer, (uint)size)) throw Error("Rename workspace file handle");
        } finally { Marshal.FreeHGlobal(buffer); }
        } catch {
          // Delete the inode through the still-open handle, never a temp path
          // that another writer could have replaced.
          IntPtr disposition = Marshal.AllocHGlobal(4);
          try {
            Marshal.WriteInt32(disposition, 1);
            if (!SetFileInformationByHandle(temporary, 4, disposition, 4)) throw Error("Cleanup workspace file handle");
          } finally { Marshal.FreeHGlobal(disposition); }
          throw;
        }
      }
    } finally {
      if (temporary != null) temporary.Dispose();
      for (int i = pins.Count - 1; i >= 0; i--) pins[i].Dispose();
    }
  }
}
`;

const script = `$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\nAdd-Type -TypeDefinition @'\n${source}\n'@\ntry {\n $request = [Console]::In.ReadToEnd() | ConvertFrom-Json\n if ([string]::IsNullOrWhiteSpace([string]$request.receipt)) { throw "workspace_write_receipt_missing" }\n [GuardedWorkspaceWrite]::Write($request.root, $request.relative, [Convert]::FromBase64String($request.content))\n [Console]::Out.WriteLine("my-mate-guarded-write:" + [string]$request.receipt)\n} catch { [Console]::Error.WriteLine($_.Exception.ToString()); exit 1 }`;

export function writeWindowsWorkspaceFile(root: string, relative: string, content: string | Buffer): void {
  const executable = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const encodedScript = Buffer.from(script, "utf16le").toString("base64");
  let lastFailure: Error | undefined;
  // PowerShell can exit cleanly without flushing stdout when several isolated
  // Control Plane turns start the native helper at once (for example, after a
  // parallel DAG barrier). A missing receipt is ambiguous: the write may have
  // completed, so retry the same idempotent content before surfacing failure.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const receipt = randomUUID();
    const acknowledgement = `my-mate-guarded-write:${receipt}`;
    const startedAt = Date.now();
    const result = spawnSync(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodedScript], {
      input: JSON.stringify({ root: path.resolve(root), relative, content: Buffer.from(content).toString("base64"), receipt }),
      encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024,
    });
    if (!result.error && result.status === 0 && String(result.stdout || "").trim() === acknowledgement) return;
    const output = String(result.stdout || "").trim();
    const acknowledgementState = output === acknowledgement ? "matched" : output ? "mismatched" : "missing";
    const diagnostics = `status=${result.status ?? "null"} signal=${result.signal || "none"} error=${result.error ? "spawn_error" : "none"} pid=${result.pid} elapsed_ms=${Date.now() - startedAt} acknowledgement=${acknowledgementState} stdout_bytes=${Buffer.byteLength(String(result.stdout || ""))} stderr_bytes=${Buffer.byteLength(String(result.stderr || ""))}`;
    lastFailure = Object.assign(new Error(`Guarded Windows write failed: ${diagnostics}`), { code: "workspace_guarded_write_failed" });
    // A nonzero exit or explicit spawn/timeout error is deterministic; do not
    // hide it behind retries. Only retry a clean process with no matching proof.
    if (result.error || result.status !== 0) break;
  }
  throw lastFailure || Object.assign(new Error("Guarded Windows write failed."), { code: "workspace_guarded_write_failed" });
}
