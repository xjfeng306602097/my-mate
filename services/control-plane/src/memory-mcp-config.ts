import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Connection details contain placeholders only; credentials stay in the host. */
export function memoryMcpConnection(workspaceId: string, localDevelopment = false) {
  const built = fileURLToPath(new URL("./memory-mcp-cli.js", import.meta.url));
  const args = existsSync(built) ? [built] : ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("./memory-mcp-cli.ts", import.meta.url))];
  const desktopPort = Number(process.env.PORT);
  const apiUrl = process.env.MY_MATE_DESKTOP_RUNTIME === "1" && Number.isInteger(desktopPort) && desktopPort > 0 && desktopPort < 65535
    ? `http://127.0.0.1:${desktopPort + 1}` : "http://127.0.0.1:4030";
  const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: "1", MY_MATE_MEMORY_API_URL: apiUrl, MY_MATE_MEMORY_WORKSPACE: workspaceId,
    MY_MATE_MEMORY_TOKEN: localDevelopment ? "" : "<YOUR_GATEWAY_IDENTITY_TOKEN>" };
  if (localDevelopment) env.MY_MATE_MEMORY_LOCAL_DEVELOPMENT = "1";
  return { mcpServers: { "my-mate-memory": { command: process.execPath, args,
    env } } };
}
