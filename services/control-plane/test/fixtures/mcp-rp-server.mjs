import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";

const server = new McpServer({ name: "my-mate-rp-mcp", version: "1.0.0" });
server.registerResource("small", "mem://small", { mimeType: "text/plain" },
  async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: "hello resource" }] }));
server.registerResource("big", "mem://big", { mimeType: "application/octet-stream" },
  async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/octet-stream", blob: Buffer.alloc(50_000, 7).toString("base64") }] }));
server.registerResource("item", new ResourceTemplate("mem://item/{id}", { list: undefined }), { mimeType: "text/plain" },
  async (uri, { id }) => ({ contents: [{ uri: uri.href, text: `item ${id}` }] }));
server.registerPrompt("greet", { description: "Greeting", argsSchema: { who: z.string() } },
  ({ who }) => ({ messages: [{ role: "user", content: { type: "text", text: `Say hi to ${who}` } }] }));
await server.connect(new StdioServerTransport());
