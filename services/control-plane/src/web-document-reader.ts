import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebNetworkError } from "./web-network.js";
import { spawnIsolated } from "./spawn-isolated.js";

class DocumentParserExitError extends WebNetworkError {}

export async function extractWebDocument(bytes: Uint8Array, format: "pdf" | "xlsx", launch?: () => ChildProcess): Promise<{ content: string; truncated: boolean; pages?: number; rows?: number }> {
  if (bytes.byteLength > 2 * 1024 * 1024) throw new WebNetworkError("web_document_too_large", "Web document exceeds the 2 MiB download limit.");
  try { return await extractAttempt(bytes, format, launch); }
  catch (error) {
    if (!(error instanceof DocumentParserExitError)) throw error;
    // Native parser teardown can crash on Windows. Retry the same downloaded
    // bytes once in a fresh process; never refetch or accept a crashed receipt.
    return await extractAttempt(bytes, format, launch);
  }
}

type ExtractionResult = { content: string; truncated: boolean; pages?: number; rows?: number };
type ParserResult = { ok?: boolean; content?: string; parser_error?: string; truncated: boolean; pages?: number; rows?: number };
const PARSER_ARGS = ["--max-old-space-size=128", "--max-semi-space-size=16", "--stack-size=4096", fileURLToPath(new URL("./web-document-extractor.mjs", import.meta.url))];

function acceptParserResult(code: number | null, result: ParserResult | null): ExtractionResult {
  if (code === 0 && result?.ok === true && typeof result.content === "string") return { ...result, content: result.content };
  if (code !== 0) throw new DocumentParserExitError("web_document_unreadable", "The isolated document parser exited unexpectedly; the downloaded bytes were retained for one bounded retry.");
  throw new WebNetworkError("web_document_unreadable", `The document could not be read safely (${result?.parser_error || "no parser result"}). It may be encrypted, scanned, malformed, or exceed extraction limits; use a text/CSV source or report the evidence gap.`);
}

/**
 * Windows path: stdio JSON lines through spawnIsolated, because an IPC channel
 * cannot cross the Job Object wrapper. The parser then lives inside the job and
 * a timeout kills the whole tree.
 */
export async function extractAttemptIsolated(bytes: Uint8Array, format: "pdf" | "xlsx", spawner: typeof spawnIsolated = spawnIsolated): Promise<ExtractionResult> {
  let run;
  try {
    run = await spawner(process.execPath, PARSER_ARGS, {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, input: JSON.stringify({ bytes: Buffer.from(bytes).toString("base64"), format }),
      timeoutMs: 10_000, maxBuffer: 8 * 1024 * 1024, clientTool: true, limits: { memoryMiB: 1024 },
    });
  } catch (error) {
    if ((error as { code?: string }).code === "native_isolation_unavailable") throw error;
    throw new WebNetworkError("web_document_unreadable", "The bounded document parser could not complete.");
  }
  if (run.timedOut) throw new WebNetworkError("web_document_timeout", "Document text extraction exceeded 10 seconds.");
  let result: ParserResult | null = null;
  const line = run.stdout.trim().split("\n").filter(Boolean).at(-1);
  try { result = line ? JSON.parse(line) as ParserResult : null; } catch { result = null; }
  return acceptParserResult(run.code, result);
}

async function extractAttempt(bytes: Uint8Array, format: "pdf" | "xlsx", launch?: () => ChildProcess): Promise<ExtractionResult> {
  if (!launch && process.platform === "win32") return extractAttemptIsolated(bytes, format);
  // PDF.js loads native canvas code even for text extraction. A worker thread
  // shares the host address space: native faults on Windows cannot be caught.
  // Use a disposable process and wait for its actual exit before accepting output.
  const child = launch ? launch() : spawn(process.execPath, ["--max-old-space-size=128", "--max-semi-space-size=16", "--stack-size=4096",
    fileURLToPath(new URL("./web-document-extractor.mjs", import.meta.url))], {
    serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  return await new Promise((resolve, reject) => {
    let result: { ok?: boolean; content?: string; parser_error?: string; truncated: boolean; pages?: number; rows?: number } | null = null;
    let failure: WebNetworkError | null = null;
    const timer = setTimeout(() => {
      failure = new WebNetworkError("web_document_timeout", "Document text extraction exceeded 10 seconds.");
      child.kill();
    }, 10_000);
    child.once("message", (message) => { result = message as typeof result; });
    child.once("error", () => {
      failure = new WebNetworkError("web_document_unreadable", "The bounded document parser could not complete.");
      child.kill();
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (code === 0 && result?.ok === true && typeof result.content === "string") resolve({ ...result, content: result.content });
      else if (code !== 0) reject(new DocumentParserExitError("web_document_unreadable", "The isolated document parser exited unexpectedly; the downloaded bytes were retained for one bounded retry."));
      else reject(new WebNetworkError("web_document_unreadable", `The document could not be read safely (${result?.parser_error || "no parser result"}). It may be encrypted, scanned, malformed, or exceed extraction limits; use a text/CSV source or report the evidence gap.`));
    });
    child.send({ bytes, format }, error => {
      if (!error) return;
      failure = new WebNetworkError("web_document_unreadable", "The document parser could not accept the input.");
      child.kill();
    });
  });
}
