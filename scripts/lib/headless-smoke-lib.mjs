import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Extract the JSON summary object printed by `my-mate exec --output json` (tolerates leading noise). */
export function parseExecJson(stdout) {
  const text = String(stdout || "");
  const start = text.indexOf("{");
  if (start < 0) throw new Error("No JSON object in CLI output");
  return JSON.parse(text.slice(start, text.lastIndexOf("}") + 1));
}

/** Returns the secret values (>= 6 chars) that occur in any of the given texts. */
export function findSecretLeaks(texts, secrets) {
  const hay = texts.map(String).join("\n");
  return secrets.filter((s) => s && s.length >= 6 && hay.includes(s));
}

/** Tool-role messages of an OpenAI chat request body, content parsed as JSON when possible. */
export function toolResultsFromBody(body) {
  return (body?.messages || []).filter((m) => m.role === "tool").map((m) => {
    const raw = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    try { return { name: m.name, tool_call_id: m.tool_call_id, raw, value: JSON.parse(raw) }; } catch { return { name: m.name, tool_call_id: m.tool_call_id, raw, value: null }; }
  });
}

/** All message text of a request body flattened (system + user + tool). */
export function flattenMessages(body) {
  return (body?.messages || []).map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
}

/** Kill a child process and its descendants (taskkill /T on Windows, process group elsewhere). */
export function killTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else { try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } }
  } catch { /* already gone */ }
}

export function peakRssMb() {
  return Math.round(process.resourceUsage().maxRSS / 1024);
}

/** Preview the bound transaction, apply the reviewed change set, then verify disk independently. */
export async function verifyHeadlessDelivery({ api, apply, sessionId, workspace, files, unchangedFiles = {}, onStep = () => {} }) {
  const detail = await api(`/api/sessions/${encodeURIComponent(sessionId)}`);
  const changeSetId = detail.workspace_change_set?.change_set_id;
  assert.ok(changeSetId, "No reviewable Change Set was produced");
  // The session projection omits file digests; fetch the durable review record.
  const changeSet = await api(`/api/runtime/workspace-change-sets/${encodeURIComponent(changeSetId)}`);
  assert.equal(changeSet.change_set_id, changeSetId);
  assert.equal(changeSet.session_id, sessionId, "Change Set belongs to another session");
  assert.equal(path.resolve(changeSet.source_root), path.resolve(workspace), "Change Set targets another workspace");
  assert.equal(changeSet.status, "pending", "Change Set must await review before application");
  assert.deepEqual(changeSet.changes.map(change => change.relative_path).sort(), files.map(file => file.path).sort(), "Unexpected changed files");
  const previews = [];
  for (const file of files) {
    assert.equal(fs.readFileSync(path.join(workspace, file.path), "utf8"), file.before, "Source changed before reviewed application");
    const entry = detail.workspace_sandbox_files?.find(item => item.relative_path === file.path);
    assert.ok(entry?.transaction_id, `Missing sandbox transaction for ${file.path}`);
    const query = new URLSearchParams({ path: file.path, transaction_id: entry.transaction_id });
    const preview = await api(`/api/sessions/${encodeURIComponent(sessionId)}/workspace-sandbox-file?${query}`);
    const digest = createHash("sha256").update(file.after).digest("hex");
    assert.equal(preview.sandbox_preview, true, "Response is not a sandbox preview");
    assert.equal(preview.content, file.after, "Preview content does not satisfy the task");
    assert.equal(preview.sha256, digest, "Preview digest does not match the expected content");
    assert.equal(changeSet.changes.find(change => change.relative_path === file.path)?.after_sha256, digest, "Reviewed Change Set differs from preview");
    previews.push({ path: file.path, transaction_id: entry.transaction_id, sha256: digest });
  }
  onStep("preview-verified");
  const idempotencyKey = `headless-delivery:${sessionId}:${changeSet.change_set_id}`;
  const applied = await apply(changeSet.change_set_id, idempotencyKey);
  assert.equal(applied.change_set_id, changeSet.change_set_id, "Apply receipt belongs to a different Change Set");
  assert.equal(applied.status, "applied", "Change Set application did not succeed");
  onStep("change-set-applied");
  const replay = await apply(changeSet.change_set_id, idempotencyKey);
  assert.equal(replay.change_set_id, changeSet.change_set_id);
  assert.equal(replay.status, "applied");
  assert.equal(replay.idempotency_replayed, true, "Repeated application did not reuse its receipt");
  onStep("apply-replayed");
  const expected = { ...unchangedFiles, ...Object.fromEntries(files.map(file => [file.path, file.after])) };
  const verifier = spawnSync(process.execPath, ["--input-type=module", "-e",
    'import assert from "node:assert/strict";import fs from "node:fs";for(const [file,expected] of Object.entries(JSON.parse(process.argv[1])))assert.equal(fs.readFileSync(file,"utf8"),expected,file);console.log("Independent file verification passed");',
    JSON.stringify(expected)], {
    cwd: workspace, encoding: "utf8", timeout: 10000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, ELECTRON_RUN_AS_NODE: "1" },
  });
  assert.equal(verifier.status, 0, `Independent file verification failed: ${verifier.error?.message || verifier.stderr}`);
  onStep("independent-verification-passed");
  const settled = await api(`/api/sessions/${encodeURIComponent(sessionId)}`);
  assert.equal(settled.workspace_change_set?.status, "applied", "Session did not settle the applied Change Set");
  return { change_set_id: changeSet.change_set_id, previews, apply_replayed: true, independent_verification_exit_code: verifier.status };
}
