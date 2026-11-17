import { fileURLToPath } from "node:url";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export class DesktopDriverTransport extends StdioClientTransport {
  constructor(input: { command: string; args: string[]; cwd: string; env: Record<string, string>; pauseFile: string }) {
    super({ command: process.execPath, args: [fileURLToPath(new URL("./desktop-driver-supervisor.mjs", import.meta.url)),
      JSON.stringify([input.command, input.args, input.pauseFile])], cwd: input.cwd, env: input.env, stderr: "ignore" });
  }

  override async close(): Promise<void> {
    // A driver killed during takeover may never drain its pipe. Queue the
    // notification before EOF without waiting for that backpressure signal.
    if (this.pid) void this.send({ jsonrpc: "2.0", method: "notifications/my-mate/driver-shutdown" }).catch(() => {});
    await super.close();
  }
}
