import assert from "node:assert/strict";
import test from "node:test";

import { getMcpServerSecrets, setMcpServerSecrets } from "../src/mcp-secret-store.js";
import { resetTestRoot } from "./helpers.js";

test("MCP managed secrets require an explicit sufficiently strong master key", () => {
  resetTestRoot();
  const previousMcpKey = process.env.MY_MATE_MCP_SECRET_KEY;
  const previousProviderKey = process.env.MY_MATE_PROVIDER_SECRET_KEY;
  try {
    delete process.env.MY_MATE_MCP_SECRET_KEY;
    delete process.env.MY_MATE_PROVIDER_SECRET_KEY;
    assert.throws(
      () => setMcpServerSecrets({ serverId: "missing-key", workspaceId: "default", secrets: { TOKEN: "secret" } }),
      /MY_MATE_MCP_SECRET_KEY or MY_MATE_PROVIDER_SECRET_KEY is required/u,
    );
    process.env.MY_MATE_MCP_SECRET_KEY = "too-short";
    assert.throws(
      () => setMcpServerSecrets({ serverId: "short-key", workspaceId: "default", secrets: { TOKEN: "secret" } }),
      /MY_MATE_MCP_SECRET_KEY must be a 32-byte base64\/hex key or at least 32 characters/u,
    );
    process.env.MY_MATE_MCP_SECRET_KEY = "mcp-secret-test-master-key-with-32-characters";
    setMcpServerSecrets({ serverId: "configured", workspaceId: "default", secrets: { TOKEN: "secret" } });
    assert.deepEqual(getMcpServerSecrets("configured", "default"), { TOKEN: "secret" });
  } finally {
    if (previousMcpKey === undefined) delete process.env.MY_MATE_MCP_SECRET_KEY;
    else process.env.MY_MATE_MCP_SECRET_KEY = previousMcpKey;
    if (previousProviderKey === undefined) delete process.env.MY_MATE_PROVIDER_SECRET_KEY;
    else process.env.MY_MATE_PROVIDER_SECRET_KEY = previousProviderKey;
  }
});
