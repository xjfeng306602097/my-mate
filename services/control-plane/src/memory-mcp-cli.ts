import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMemoryMcpServer } from "./memory-mcp-server.js";

try {
  const server = createMemoryMcpServer({ apiUrl: process.env.MY_MATE_MEMORY_API_URL || "http://127.0.0.1:4030",
    token: process.env.MY_MATE_MEMORY_TOKEN || "", workspace: process.env.MY_MATE_MEMORY_WORKSPACE || "default",
    localDevelopment: process.env.MY_MATE_MEMORY_LOCAL_DEVELOPMENT === "1" });
  await server.connect(new StdioServerTransport());
} catch {
  process.stderr.write("My Mate Memory MCP failed to start. Check the Gateway URL, token and Workspace environment variables.\n");
  process.exitCode = 1;
}
