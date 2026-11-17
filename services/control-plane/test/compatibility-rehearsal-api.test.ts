import assert from "node:assert/strict";
import test from "node:test";
import { getLegacyCompatibilityTelemetry } from "../src/legacy-compatibility-telemetry.js";
import { postJson, resetTestRoot, startTestServer } from "./helpers.js";

test("backup rehearsal API requires evidence and persists the supplied reference", async () => {
  resetTestRoot();
  const server = await startTestServer();
  try {
    const url = `${server.baseUrl}/api/agents/workflow-migration/backup-restore-rehearsal`;
    for (const evidence_ref of [undefined, "  ", "x".repeat(2049)]) {
      assert.equal((await postJson(url, { evidence_ref })).status, 400);
    }
    assert.equal(getLegacyCompatibilityTelemetry("default").backup_restore_rehearsal_at, null);
    const response = await postJson(url, { evidence_ref: "  output/restore-verified.json  " });
    assert.equal(response.status, 201);
    assert.equal(response.body.backup_restore_rehearsal_evidence_ref, "output/restore-verified.json");
    assert.equal(getLegacyCompatibilityTelemetry("default").removal_gate.backup_restore_rehearsed, true);
    assert.equal(getLegacyCompatibilityTelemetry("default").removal_gate.ready, false);
  } finally { await server.close(); }
});
