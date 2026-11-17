import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function executeSmokeCommand(command, args, options = {}) {
  return execFileAsync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
    timeout: 120_000,
    ...options,
  });
}
