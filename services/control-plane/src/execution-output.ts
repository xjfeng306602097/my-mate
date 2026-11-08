import path from "node:path";
import { captureProcessOutput, ProcessOutputCapture, type ProcessOutput } from "@my-mate/execution-runtime/process-output";
import { CONVERSATION_CODING_WORKSPACES_DIR, RUNTIME_DOCKER_BIN } from "./config.js";

export function executionOutputDirectory(sessionId: string): string {
  return path.join(CONVERSATION_CODING_WORKSPACES_DIR, encodeURIComponent(sessionId), "process-output");
}

export function boundedExecutionOutput(sessionId: string, output: ProcessOutput): ProcessOutput {
  if (output.stdout_ref || output.stderr_ref) return output;
  const capture = new ProcessOutputCapture(executionOutputDirectory(sessionId));
  try {
    capture.append("stdout", output.stdout); capture.append("stderr", output.stderr);
    return capture.finish();
  } finally { capture.close(); }
}

export function captureDockerOutput(sessionId: string, container: string, options: Record<string, unknown>): Promise<ProcessOutput> {
  return captureProcessOutput({ executable: RUNTIME_DOCKER_BIN, args: ["logs", container],
    directory: executionOutputDirectory(sessionId), timeout: Number(options.timeout) || 15_000,
    signal: options.signal as AbortSignal | undefined, env: options.env as NodeJS.ProcessEnv | undefined });
}
