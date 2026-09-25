import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import ts from "typescript";

const serviceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtureSource = path.join(serviceRoot, "scripts", "desktop-harness-acceptance-fixture.ts");
const generatedFixture = path.join(serviceRoot, "scripts", `.desktop-harness-acceptance-fixture-${process.pid}.mjs`);
const dataDir = path.join(serviceRoot, "..", "..", "tmp", "desktop-harness-acceptance", `resume-test-${randomUUID()}`);
const providerKey = "resume-only-fixture-integration-key-at-least-32-characters";

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

function startFixture(port, resumeOnly) {
  const child = spawn(process.execPath, ["--experimental-sqlite", generatedFixture], {
    cwd: serviceRoot,
    env: {
      ...process.env,
      MY_MATE_DESKTOP_ACCEPTANCE_DATA_DIR: dataDir,
      MY_MATE_DESKTOP_ACCEPTANCE_PROVIDER_PORT: String(port),
      MY_MATE_DESKTOP_ACCEPTANCE_RESUME_ONLY: resumeOnly ? "1" : "0",
      MY_MATE_PROVIDER_SECRET_KEY: providerKey,
      MY_MATE_DESKTOP_ACCEPTANCE_RELATIONAL_PRIMARY: resumeOnly ? "" : "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  return { child, output: () => output };
}

async function waitForHealth(port, expectedMode) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/__fixture/health`);
      const body = await response.json();
      if (body.ok && body.mode === expectedMode) return body;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Fixture did not become healthy in ${expectedMode} mode.`);
}

async function stop(child) {
  if (!child) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  await exited;
}

function fingerprint() {
  const database = new DatabaseSync(path.join(dataDir, "_storage", "control-plane.sqlite3"), { readOnly: true });
  try {
    return JSON.stringify({
      provider: database.prepare("SELECT connection_id, workspace_id, agent_runtime, provider, protocol, base_url, models_json, default_model, credential_source, credential_env, secret_present, status, metadata_json FROM provider_connections WHERE connection_id = ?")
        .all("desktop-acceptance-default-provider"),
      definitions: database.prepare("SELECT agent_id, workspace_id, latest_version, published_version, status FROM agent_definitions WHERE workspace_id = ? AND agent_id IN (?, ?, ?) ORDER BY agent_id")
        .all("default", "default-agent", "desktop-acceptance-worker", "desktop-acceptance-reviewer"),
      versions: database.prepare("SELECT agent_id, version, provider_connection_id, model, role, model_policy_json FROM agent_versions WHERE workspace_id = ? AND agent_id IN (?, ?, ?) ORDER BY agent_id, version")
        .all("default", "default-agent", "desktop-acceptance-worker", "desktop-acceptance-reviewer"),
    });
  } finally {
    database.close();
  }
}

function recordPersistedRejection() {
  const database = new DatabaseSync(path.join(dataDir, "_storage", "control-plane.sqlite3"));
  try {
    const dagId = `acceptance-resume-${randomUUID()}`;
    database.exec("PRAGMA foreign_keys = OFF");
    database.prepare("INSERT INTO relational_dag_proposals (proposal_id, session_id, mission_id, status, source_message_id, source_revision, source_option, compiled_agent_dag_id, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(`proposal-${randomUUID()}`, "resume-test-session", null, "confirmed", null, null, null, dagId, "2026-09-17T00:00:00.000Z", "2026-09-17T00:00:00.000Z", JSON.stringify({ objective: "ACCEPTANCE_PLAN_RESUMETEST reviewer recovery" }));
    database.prepare("INSERT INTO relational_agent_dag_events (event_id, dag_id, node_id, sequence, state_revision, type, payload_json, payload_schema_version, idempotency_key, lease_id, fencing_token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(`event-${randomUUID()}`, dagId, "reviewer", 1, 1, "node.waiting_human", JSON.stringify({ accepted: false }), 1, `event-${randomUUID()}`, null, null, "2026-09-17T00:00:00.000Z");
  } finally {
    database.close();
  }
}

test("resume-only fixture serves existing Desktop records without changing Provider or Agent fingerprints", { timeout: 60_000 }, async (t) => {
  let seeded;
  let resumed;
  fs.writeFileSync(generatedFixture, ts.transpileModule(fs.readFileSync(fixtureSource, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }, fileName: fixtureSource,
  }).outputText);
  t.after(async () => {
    await stop(resumed?.child);
    await stop(seeded?.child);
    fs.rmSync(generatedFixture, { force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const seedPort = await freePort();
  seeded = startFixture(seedPort, false);
  await waitForHealth(seedPort, "seed");
  await stop(seeded.child);
  const before = fingerprint();
  recordPersistedRejection();

  const resumedPort = await freePort();
  resumed = startFixture(resumedPort, true);
  const health = await waitForHealth(resumedPort, "resume-only");
  assert.equal(health.mode, "resume-only");
  const reviewer = await fetch(`http://127.0.0.1:${resumedPort}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "Return exactly one raw JSON object with: verdict for acceptance_review_resumetest" }] }),
  });
  assert.match((await reviewer.json()).content[0].text, /"verdict":"accepted"/);
  assert.deepEqual(JSON.parse(fingerprint()), JSON.parse(before));
});
