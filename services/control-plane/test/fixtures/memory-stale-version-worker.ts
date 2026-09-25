const [memoryId, workspaceId, version] = process.argv.slice(2);
if (!memoryId || !workspaceId || !version) throw new Error("memory id, workspace id, and version are required");

const primary = await import("../../src/relational/memory/primary-store.js");
try {
  primary.writePrimaryMemoryTransaction({
    expectedMemoryVersions: [{ memory_id: memoryId, workspace_id: workspaceId, version: Number(version) }],
  });
  throw new Error("stale Memory version unexpectedly committed");
} catch (error) {
  if (!(error instanceof Error) || error.message !== "MEMORY_VERSION_CONFLICT") throw error;
  process.stdout.write("MEMORY_VERSION_CONFLICT\n");
}
