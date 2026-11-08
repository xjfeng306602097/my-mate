import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebNetworkError } from "./web-network.js";

export async function extractWebDocument(bytes: Uint8Array, format: "pdf" | "xlsx"): Promise<{ content: string; truncated: boolean; pages?: number; rows?: number }> {
  if (bytes.byteLength > 2 * 1024 * 1024) throw new WebNetworkError("web_document_too_large", "Web document exceeds the 2 MiB download limit.");
  // PDF.js loads native canvas code even for text extraction. A worker thread
  // shares the host address space: native faults on Windows cannot be caught.
  // Use a disposable process and wait for its actual exit before accepting output.
  const child = spawn(process.execPath, ["--max-old-space-size=128", "--max-semi-space-size=16", "--stack-size=4096",
    fileURLToPath(new URL("./web-document-extractor.mjs", import.meta.url))], {
    serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  return await new Promise((resolve, reject) => {
    let result: { ok?: boolean; content?: string; truncated: boolean; pages?: number; rows?: number } | null = null;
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
      else reject(new WebNetworkError("web_document_unreadable", "The document could not be read safely. It may be encrypted, scanned, malformed, or exceed extraction limits; use a text/CSV source or report the evidence gap."));
    });
    child.send({ bytes, format }, error => {
      if (!error) return;
      failure = new WebNetworkError("web_document_unreadable", "The document parser could not accept the input.");
      child.kill();
    });
  });
}
