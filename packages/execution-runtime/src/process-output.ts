import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

export interface OutputReference {
  store: "process-output-v1";
  relative_path: string;
  bytes: number;
  sha256: string;
}
export interface ProcessOutput {
  stdout: string;
  stderr: string;
  stdout_ref?: OutputReference;
  stderr_ref?: OutputReference;
}

const PAGE_BYTES = 2_048;
const DEFAULT_INLINE_BYTES = 8 * 1024;
const DEFAULT_DISK_BYTES = 64 * 1024 * 1024;
const outputError = (code: string, message: string) => Object.assign(new Error(message), { code });
const continuation = (value: number) => (value & 0xc0) === 0x80;
function utf8Tail(value: Buffer): string {
  let start = 0;
  while (start < value.length && continuation(value[start]!)) start++;
  return value.subarray(start).toString("utf8");
}

/** Capture raw bytes once; only the bounded preview is retained in memory. */
export class ProcessOutputCapture {
  private readonly streams = {
    stdout: { bytes: 0, tail: Buffer.alloc(0), hash: createHash("sha256"), fd: null as number | null, file: "" },
    stderr: { bytes: 0, tail: Buffer.alloc(0), hash: createHash("sha256"), fd: null as number | null, file: "" },
  };
  private finished: ProcessOutput | null = null;
  private failed: Error | null = null;
  private readonly inline: number;
  private readonly disk: number;
  constructor(private readonly directory: string, options: { inlineBytes?: number; diskBytes?: number } = {}) {
    this.inline = options.inlineBytes ?? DEFAULT_INLINE_BYTES;
    this.disk = options.diskBytes ?? DEFAULT_DISK_BYTES;
    if (!Number.isSafeInteger(this.inline) || this.inline < 4 || this.inline > 64 * 1024
      || !Number.isSafeInteger(this.disk) || this.disk < this.inline || this.disk > 256 * 1024 * 1024) {
      throw outputError("process_output_invalid_limit", "Invalid process output limits.");
    }
  }
  append(stream: "stdout" | "stderr", value: Buffer | string): void {
    if (this.finished || this.failed) throw this.failed || outputError("process_output_closed", "Output capture is closed.");
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const state = this.streams[stream];
    try {
      if (state.bytes + chunk.length > this.disk) throw outputError("process_output_limit", `Process ${stream} exceeded the ${this.disk}-byte disk limit.`);
      if (state.fd === null && state.bytes + chunk.length > this.inline) {
        fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        state.file = `${randomUUID()}.${stream}.txt`;
        state.fd = fs.openSync(path.join(this.directory, state.file), fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
        fs.writeFileSync(state.fd, state.tail);
      }
      if (state.fd !== null) fs.writeFileSync(state.fd, chunk);
      state.bytes += chunk.length;
      state.hash.update(chunk);
      state.tail = Buffer.from(Buffer.concat([state.tail, chunk]).subarray(-this.inline));
    } catch (error) {
      this.failed = error instanceof Error ? error : new Error(String(error));
      this.close();
      throw this.failed;
    }
  }
  close(): void {
    for (const state of Object.values(this.streams)) {
      if (state.fd !== null) { fs.closeSync(state.fd); state.fd = null; }
    }
  }
  finish(): ProcessOutput {
    if (this.failed) throw this.failed;
    if (this.finished) return this.finished;
    this.close();
    const result: ProcessOutput = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"] as const) {
      const state = this.streams[name];
      result[name] = utf8Tail(state.tail);
      if (state.file) result[`${name}_ref`] = {
        store: "process-output-v1", relative_path: state.file, bytes: state.bytes, sha256: state.hash.digest("hex"),
      };
    }
    return this.finished = result;
  }
}

/** Verify the same bytes that supply the page, avoiding a hash/read race. */
export function readOutputPage(directory: string, reference: OutputReference, page: number) {
  if (reference.store !== "process-output-v1" || !/^[a-f0-9-]{36}\.(stdout|stderr)\.txt$/u.test(reference.relative_path)
    || !/^[a-f0-9]{64}$/u.test(reference.sha256) || !Number.isSafeInteger(reference.bytes) || reference.bytes < 0
    || reference.bytes > 256 * 1024 * 1024 || !Number.isSafeInteger(page) || page < 1) {
    throw outputError("process_output_invalid_reference", "Invalid stored process output reference.");
  }
  const count = Math.max(1, Math.ceil(reference.bytes / PAGE_BYTES));
  if (page > count) throw Object.assign(outputError("process_output_page_out_of_range", "Stored output page is out of range."), { page_count: count });
  const root = fs.realpathSync(directory);
  const filename = path.join(root, reference.relative_path);
  const stat = fs.lstatSync(filename, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || path.dirname(fs.realpathSync(filename)) !== root) throw outputError("process_output_invalid_reference", "Stored output must be a regular file in its private directory.");
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  const startGrid = (page - 1) * PAGE_BYTES, endGrid = Math.min(page * PAGE_BYTES, reference.bytes);
  const windowStart = Math.max(0, startGrid - 3), windowEnd = Math.min(reference.bytes, endGrid + 3);
  const pieces: Buffer[] = [];
  const hash = createHash("sha256");
  let offset = 0;
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    // Windows lstat may report device 0 while fstat reports the volume ID.
    // Compare known device IDs, exact 64-bit inode IDs, and the verified bytes.
    if (!opened.isFile() || opened.size !== BigInt(reference.bytes) || opened.ino !== stat.ino
      || stat.dev !== 0n && opened.dev !== stat.dev) throw outputError("process_output_digest_mismatch", "Stored output identity or size changed.");
    const buffer = Buffer.alloc(64 * 1024);
    let bytes;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      if (offset + bytes > reference.bytes) throw outputError("process_output_digest_mismatch", "Stored output grew during verification.");
      const chunk = buffer.subarray(0, bytes); hash.update(chunk);
      const left = Math.max(windowStart, offset), right = Math.min(windowEnd, offset + bytes);
      if (right > left) pieces.push(Buffer.from(chunk.subarray(left - offset, right - offset)));
      offset += bytes;
    }
    if (offset !== reference.bytes || hash.digest("hex") !== reference.sha256) throw outputError("process_output_digest_mismatch", "Stored output digest changed.");
  } finally { fs.closeSync(fd); }
  const window = Buffer.concat(pieces);
  let start = startGrid - windowStart, end = endGrid - windowStart;
  while (start < window.length && continuation(window[start]!)) start++;
  while (end < window.length && continuation(window[end]!)) end++;
  return { content: window.subarray(start, end).toString("utf8"), encoding: "utf8", page, page_count: count,
    byte_offset: windowStart + start, next_byte_offset: windowStart + end, original_bytes: reference.bytes, page_protocol_version: "raw-utf8-v1" };
}

export async function captureProcessOutput(input: {
  executable: string; args: string[]; directory: string; timeout: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv;
}): Promise<ProcessOutput> {
  input.signal?.throwIfAborted();
  const capture = new ProcessOutputCapture(input.directory);
  return await new Promise((resolve, reject) => {
    const child = spawn(input.executable, input.args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: input.env });
    let failure: Error | null = null;
    const stop = (error: Error) => { failure ||= error; child.kill(); };
    const abort = () => stop(input.signal?.reason instanceof Error ? input.signal.reason : outputError("ABORT_ERR", "Output capture aborted."));
    const timer = setTimeout(() => stop(outputError("ETIMEDOUT", "Output capture timed out.")), input.timeout);
    input.signal?.addEventListener("abort", abort, { once: true });
    if (input.signal?.aborted) abort();
    child.once("error", error => { failure ||= error; });
    for (const name of ["stdout", "stderr"] as const) child[name].on("data", (chunk: Buffer) => {
      if (failure) return;
      try { capture.append(name, chunk); } catch (error) { stop(error instanceof Error ? error : new Error(String(error))); }
    });
    child.once("close", code => {
      clearTimeout(timer); input.signal?.removeEventListener("abort", abort);
      if (failure) { capture.close(); reject(failure); return; }
      try {
        const output = capture.finish();
        if (code !== 0) reject(Object.assign(new Error(output.stderr || `Process exited with code ${code}.`), { code, ...output }));
        else resolve(output);
      } catch (error) { capture.close(); reject(error); }
    });
  });
}
