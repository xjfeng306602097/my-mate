import { Worker } from "node:worker_threads";
import { WebNetworkError } from "./web-network.js";

export async function extractWebDocument(bytes: Uint8Array, format: "pdf" | "xlsx"): Promise<{ content: string; truncated: boolean; pages?: number; rows?: number }> {
  if (bytes.byteLength > 2 * 1024 * 1024) throw new WebNetworkError("web_document_too_large", "Web document exceeds the 2 MiB download limit.");
  const worker = new Worker(new URL("./web-document-extractor.mjs", import.meta.url), {
    workerData: { bytes, format }, execArgv: [], stdout: true, stderr: true,
    resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
  });
  // Discard parser diagnostics: they can contain untrusted document content.
  worker.stdout?.resume(); worker.stderr?.resume();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new WebNetworkError("web_document_timeout", "Document text extraction exceeded 10 seconds.")), 10_000);
      worker.once("message", (result) => result?.ok === true && typeof result.content === "string"
        ? resolve(result)
        : reject(new WebNetworkError("web_document_unreadable", "The document could not be read safely. It may be encrypted, scanned, malformed, or exceed extraction limits; use a text/CSV source or report the evidence gap.")));
      worker.once("error", () => reject(new WebNetworkError("web_document_unreadable", "The bounded document parser could not complete.")));
      worker.once("exit", () => reject(new WebNetworkError("web_document_unreadable", "The document parser exited without a result.")));
    });
  } finally { clearTimeout(timer); await worker.terminate(); }
}
