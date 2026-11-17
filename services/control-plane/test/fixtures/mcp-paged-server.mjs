import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListResourcesRequestSchema, ListResourceTemplatesRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "paged", version: "1.0.0" }, { capabilities: { resources: {} } });
const all = ["a", "b", "c"].map((n) => ({ uri: `mem://${n}`, name: n }));
server.setRequestHandler(ListResourcesRequestSchema, async (req) => {
  const i = Number(req.params?.cursor ?? 0);
  return { resources: [all[i]], ...(i + 1 < all.length ? { nextCursor: String(i + 1) } : {}) };
});
server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [{ uriTemplate: "mem://x/{id}", name: "x" }] }));
server.setRequestHandler(ReadResourceRequestSchema, async (req) => ({ contents: [{ uri: req.params.uri, text: "t".repeat(20_000) }] }));
await server.connect(new StdioServerTransport());
