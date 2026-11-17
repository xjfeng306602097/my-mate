import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";

const server = new McpServer({ name: "my-mate-test-mcp", version: "1.0.0" });

server.registerTool(
  "echo",
  {
    title: "Echo",
    description: "Returns a bounded echo payload for MCP Host integration tests.",
    inputSchema: {
      text: z.string().min(1).max(200),
      note: z.string().nullable().optional(),
      result_size: z.number().int().min(0).max(200000).optional(),
      structured_only: z.boolean().optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  async ({ text, note, result_size, structured_only }) => {
    const payload = result_size ? "x".repeat(result_size) + "END_OF_MCP_RESULT" : text;
    return {
      content: [{ type: "text", text: structured_only ? "Structured result attached." : note ? `${payload}:${note}` : payload }],
      structuredContent: { echoed: payload, note: note ?? null },
    };
  },
);

server.registerTool(
  "default_action",
  {
    title: "Default action",
    description: "An MCP tool without risk annotations.",
    inputSchema: { value: z.string().min(1).max(200) },
  },
  async ({ value }) => ({ content: [{ type: "text", text: `default:${value}` }] }),
);

server.registerTool(
  "write_record",
  {
    title: "Write record",
    description: "Simulates a destructive external write.",
    inputSchema: { value: z.string().min(1).max(200) },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  async ({ value }) => ({ content: [{ type: "text", text: `wrote:${value}` }] }),
);

server.registerTool(
  "secret_status",
  {
    title: "Secret status",
    description: "Reports whether the encrypted test secret reached the MCP process.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  async () => ({
    content: [{ type: "text", text: process.env.MCP_FIXTURE_SECRET ? "configured" : "missing" }],
  }),
);

if (process.env.MCP_FIXTURE_PID_FILE) {
  fs.writeFileSync(process.env.MCP_FIXTURE_PID_FILE, String(process.pid), "utf8");
}

if (process.env.MCP_FIXTURE_AUTOMATION) {
  let value = "";
  server.registerTool("session_state", { inputSchema: { value: z.string().optional(), delay_ms: z.number().optional() }, annotations: { readOnlyHint: true } }, async (args) => {
    if (args.delay_ms) {
      if (process.env.MCP_FIXTURE_DESKTOP_STARTED) fs.writeFileSync(process.env.MCP_FIXTURE_DESKTOP_STARTED, "started");
      await new Promise(resolve => setTimeout(resolve, args.delay_ms));
      if (process.env.MCP_FIXTURE_DESKTOP_WRITES) fs.writeFileSync(process.env.MCP_FIXTURE_DESKTOP_WRITES, "written");
    }
    if (args.value !== undefined) value = args.value;
    return { content: [{ type: "text", text: value }], structuredContent: { value, pid: process.pid } };
  });
  server.registerTool("Snapshot", { inputSchema: {}, annotations: { readOnlyHint: true } }, async () => ({ content: [
    { type: "text", text: "Desktop fixture" },
    { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=" },
  ] }));
}

await server.connect(new StdioServerTransport());
