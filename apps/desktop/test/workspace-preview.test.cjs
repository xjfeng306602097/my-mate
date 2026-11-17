const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { WorkspacePreviewHost, validatePreviewEntryRelativePath } = require("../src/workspace-preview.cjs");

function fixture() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-preview-"));
  const workspace = path.join(parent, "workspace");
  const site = path.join(workspace, "dist");
  const outside = path.join(parent, "outside");
  fs.mkdirSync(path.join(site, "assets"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(site, "index.html"), '<!doctype html><script type="module" src="./assets/app.js"></script><canvas></canvas>', "utf8");
  fs.writeFileSync(path.join(site, "landing.html"), "<!doctype html><title>Landing</title><main>landing page</main>", "utf8");
  fs.writeFileSync(path.join(site, "legacy.htm"), "<!doctype html><title>Legacy</title><main>legacy page</main>", "utf8");
  fs.writeFileSync(path.join(site, "assets", "app.js"), "document.body.dataset.ready = 'true';\n", "utf8");
  fs.writeFileSync(path.join(site, "assets", "style.css"), "canvas { width: 100px; }\n", "utf8");
  fs.writeFileSync(path.join(outside, "secret.js"), "globalThis.secret = true;\n", "utf8");
  return { parent, workspace, site, outside };
}

test("localhost Workspace preview serves a nonce-scoped site and blocks escapes", async () => {
  const { parent, workspace, site, outside } = fixture();
  const host = new WorkspacePreviewHost({ idleTimeoutMs: 30_000 });
  try {
    const preview = await host.start({ workspaceRoot: workspace, relativePath: "dist/index.html" });
    assert.match(preview.url, /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]+\/index\.html$/u);
    assert.equal(preview.entryRelativePath, "dist/index.html");
    assert.equal(preview.rootRelativePath, "dist");

    const page = await fetch(preview.url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") || "", /^text\/html/u);
    assert.match(page.headers.get("content-security-policy") || "", /connect-src 'none'/u);
    assert.match(await page.text(), /<canvas>/u);

    const script = await fetch(new URL("assets/app.js", preview.url));
    assert.equal(script.status, 200);
    assert.match(script.headers.get("content-type") || "", /^text\/javascript/u);

    const missing = await fetch(new URL("missing/", preview.url));
    assert.equal(missing.status, 404, "Directory listing must never be exposed.");
    const traversal = await fetch(`${preview.url}..%2F..%2Foutside%2Fsecret.js`);
    assert.equal(traversal.status, 404);
    const invalidNonceUrl = new URL(preview.url);
    invalidNonceUrl.pathname = invalidNonceUrl.pathname.replace(/^\/[^/]+\//u, "/wrong/");
    const invalidNonce = await fetch(invalidNonceUrl);
    assert.equal(invalidNonce.status, 404);

    try {
      fs.symlinkSync(outside, path.join(site, "escape"), "junction");
      const symlinkEscape = await fetch(new URL("escape/secret.js", preview.url));
      assert.equal(symlinkEscape.status, 404);
    } catch (error) {
      if (!error || !["EPERM", "EACCES"].includes(error.code)) throw error;
    }

    const reused = await host.start({ workspaceRoot: workspace, relativePath: "dist/index.html" });
    assert.equal(reused.url, preview.url);
    assert.equal(reused.reused, true);
    assert.equal(await host.release(reused.leaseKey), true);
    assert.equal((await fetch(preview.url)).status, 200);
    assert.equal(await host.release(preview.leaseKey), true);
    await assert.rejects(() => fetch(preview.url));
  } finally {
    await host.closeAll();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("Workspace preview accepts each HTML entry inside the authorized root without reusing a different page", async () => {
  const { parent, workspace, site, outside } = fixture();
  const host = new WorkspacePreviewHost();
  try {
    const landing = await host.start({ workspaceRoot: workspace, relativePath: "dist/landing.html" });
    const legacy = await host.start({ workspaceRoot: workspace, relativePath: "dist/legacy.htm" });
    assert.match(landing.url, /\/landing\.html$/u);
    assert.match(legacy.url, /\/legacy\.htm$/u);
    assert.notEqual(landing.url, legacy.url);
    assert.equal(landing.reused, false);
    assert.equal(legacy.reused, false);
    assert.match((await fetch(landing.url)).headers.get("content-type") || "", /^text\/html/u);
    assert.match(await (await fetch(landing.url)).text(), /landing page/u);
    assert.match(await (await fetch(legacy.url)).text(), /legacy page/u);
    await host.release(landing.leaseKey);
    await host.release(legacy.leaseKey);
    await assert.rejects(
      () => host.start({ workspaceRoot: workspace, relativePath: path.join("..", path.basename(outside), "secret.js") }),
      (error) => error?.code === "invalid-preview-entry",
    );
  } finally {
    await host.closeAll();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("Workspace preview rejects encoded, ADS, UNC, absolute, and hidden entry paths before resolution", async () => {
  const { parent, workspace } = fixture();
  const host = new WorkspacePreviewHost();
  const invalidEntries = [
    "dist%2findex.html",
    "dist%5cindex.html",
    "dist/index.html:alternate",
    "dist/.hidden/index.html",
    "dist//index.html",
    "../dist/index.html",
    "C:/temp/index.html",
    "\\\\server\\share\\index.html",
    `dist/${String.fromCharCode(0)}index.html`,
  ];
  try {
    for (const entry of invalidEntries) {
      assert.throws(() => validatePreviewEntryRelativePath(entry), (error) => error?.code === "invalid-preview-entry", entry);
      await assert.rejects(() => host.start({ workspaceRoot: workspace, relativePath: entry }), (error) => error?.code === "invalid-preview-entry", entry);
    }
  } finally {
    await host.closeAll();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
