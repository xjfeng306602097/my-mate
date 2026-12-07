import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { registerSkillHostRoutes } from "../src/routes/skill-host-routes.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";
import type { safeWebRequest } from "../src/web-network.js";
import { getJson, postJson, resetTestRoot } from "./helpers.js";

test("signed catalog packages are listed, reviewed, and installed with exact version contents", async () => {
  resetTestRoot();
  const keys = generateKeyPairSync("ed25519");
  const manifest = {
    schema_version: 1, id: "catalog-fixture", name: "Catalog Fixture", version: "1.0.0",
    description: "Read a fixture.", category: "test", risk_level: "T0",
    activation_policy: "explicit_only", enabled_by_default: true,
  };
  const files = [
    { path: "SKILL.md", content: "# Catalog Fixture\nUse the local test fixture." },
    { path: "my-mate.skill.json", content: JSON.stringify(manifest) },
  ];
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) hash.update(file.path).update("\0").update(file.content).update("\0");
  const digest = hash.digest("hex");
  const signed = { path: "my-mate.signature.json", content: JSON.stringify({ digest, signature: sign(null, Buffer.from(digest), keys.privateKey).toString("base64") }) };
  const entry = { id: manifest.id, version: manifest.version, name: manifest.name, url: "./bundle.json", digest };
  let packageFiles = [...files, signed];
  const remoteRequest: typeof safeWebRequest = async ({ url, same_origin_redirects }) => {
    assert.equal(same_origin_redirects, true);
    const body = String(url).endsWith("/catalog.json")
      ? { schema_version: 1, packages: [entry] }
      : { schema_version: 1, files: packageFiles.map(file => ({ path: file.path, content_base64: Buffer.from(file.content).toString("base64") })) };
    return { url: String(url), status: 200, headers: {}, body: Buffer.from(JSON.stringify(body)) };
  };
  const app = express().use(express.json()).use((req, _res, next) =>
    runWithSystemWorkspaceContext(req.header("x-fixture-workspace") || "default", next));
  registerSkillHostRoutes(app, { remoteRequest });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}/api/skill-host`;
  try {
    const configuration = { source_id: "fixture", name: "Fixtures", kind: "http", location: "https://example.test/catalog.json", public_key: keys.publicKey.export({ type: "spki", format: "pem" }) };
    assert.equal((await postJson(`${base}/sources`, { ...configuration, public_key: "" })).status, 400);
    const unshareable = keys.privateKey.export({ type: "pkcs8", format: "pem" });
    assert.equal((await postJson(`${base}/sources`, { ...configuration, public_key: unshareable })).status, 400);
    const source = await postJson(`${base}/sources`, configuration);
    assert.equal(source.status, 201, JSON.stringify(source.body));
    const other = { "x-fixture-workspace": "other" };
    assert.deepEqual((await getJson(`${base}/sources`, other)).body.items, []);
    assert.equal((await getJson(`${base}/sources/${encodeURIComponent(source.body.source_id)}/packages`, other)).status, 404);
    const list = await getJson(`${base}/sources/${encodeURIComponent(source.body.source_id)}/packages`);
    assert.deepEqual(list.body.items, [{ id: manifest.id, version: manifest.version, name: manifest.name, digest }]);
    const input = { source_id: source.body.source_id, source_path: `${manifest.id}@${manifest.version}` };
    const scan = await postJson(`${base}/marketplace/scan`, input);
    assert.equal(scan.body.installable, true, JSON.stringify(scan.body));
    assert.equal(scan.body.signature, "verified");
    assert.equal((await postJson(`${base}/marketplace/install`, input)).status, 409);
    packageFiles = [...files, { path: "extra.txt", content: "tampered" }, signed];
    assert.equal((await postJson(`${base}/marketplace/install`, { ...input, expected_package_digest: digest })).status, 422);
    packageFiles = [...files, { path: "../bad", content: "rejected" }, signed];
    assert.equal((await postJson(`${base}/marketplace/scan`, input)).status, 400);
    packageFiles = [...files, signed];
    const result = await postJson(`${base}/marketplace/install`, { ...input, expected_package_digest: digest, approve_permission_delta: true, approve_permission_scopes: true });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.item.skill_id, manifest.id);
    assert.equal(result.body.item.source, "marketplace");
    entry.url = "https://different.example/bundle.json";
    assert.equal((await getJson(`${base}/sources/${encodeURIComponent(source.body.source_id)}/packages`)).status, 400);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
