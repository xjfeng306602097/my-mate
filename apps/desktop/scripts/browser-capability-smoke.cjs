const { app, BrowserWindow, dialog, session } = require("electron");
const dns = require("node:dns");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { BrowserCapabilityHost } = require("../src/browser-capability.cjs");
const { createPinnedBrowserProxy } = require("../src/browser-network-proxy.cjs");

const profilePath = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-browser-smoke-"));
const target = new URL(process.env.MY_MATE_BROWSER_SMOKE_URL || "https://example.com/");
const fakeIpMode = process.env.MY_MATE_BROWSER_SMOKE_FAKE_IP === "1";
const pinnedAddress = process.env.MY_MATE_BROWSER_SMOKE_PINNED_IP || "93.184.216.34";
const expectedText = process.env.MY_MATE_BROWSER_SMOKE_EXPECTED_TEXT || "Example Domain";
const outputRoot = path.resolve(process.env.MY_MATE_BROWSER_SMOKE_OUTPUT || "output/browser-capability-smoke");
const resultLogPath = path.join(outputRoot, `${Date.now()}-${process.pid}.json`);
app.setPath("userData", profilePath);

function cleanupProfile() {
  const tempRoot = path.resolve(os.tmpdir());
  const relative = path.relative(tempRoot, profilePath);
  if (relative.startsWith("..") || path.isAbsolute(relative) || !path.basename(profilePath).startsWith("my-mate-browser-smoke-")) return;
  try { fs.rmSync(profilePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
}

function report(result, output = process.stdout) {
  fs.mkdirSync(outputRoot, { recursive: true });
  fs.writeFileSync(resultLogPath, `${JSON.stringify(result)}\n`);
  output.write(`${JSON.stringify({ ...result, log_path: resultLogPath })}\n`);
}

function smokeProxy() {
  return createPinnedBrowserProxy({
    lookup: async (hostname, options) => hostname === target.hostname
      ? [{ address: "198.18.0.44", family: 4 }]
      : await dns.promises.lookup(hostname, options),
    dohFetchImpl: async () => ({
      ok: true,
      json: async () => ({ Status: 0, Answer: [{ type: 1, data: pinnedAddress }] }),
    }),
  });
}

app.whenReady().then(async () => {
  let host;
  let result;
  let exitCode = 0;
  try {
    host = new BrowserCapabilityHost({
      app,
      BrowserWindow,
      dialog,
      session,
      ...(fakeIpMode ? { createPinnedBrowserProxy: smokeProxy } : {}),
    });
    const opened = await host.execute({
      sessionId: "browser-smoke",
      capabilityId: "browser_navigate",
      arguments: { url: target.href, mode: "isolated" },
    });
    const snapshot = await host.execute({
      sessionId: "browser-smoke",
      capabilityId: "browser_snapshot",
      arguments: { browser_session_id: opened.browser_session_id, max_chars: 5000 },
    });
    if (!snapshot.text.includes(expectedText)) {
      const error = new Error(`Browser smoke did not render expected text: ${expectedText}`);
      error.code = "browser_smoke_content_mismatch";
      throw error;
    }
    result = {
      ok: true,
      mode: opened.mode,
      url: snapshot.url,
      title: snapshot.title,
      text: snapshot.text,
      interactive_count: snapshot.interactive?.length || 0,
      fake_ip_simulated: fakeIpMode,
      ...(fakeIpMode ? { pinned_address: pinnedAddress } : {}),
    };
  } catch (error) {
    exitCode = 1;
    result = {
      ok: false,
      code: error?.code || "browser_smoke_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await host?.closeAll().catch(() => null);
    cleanupProfile();
  }
  report(result, exitCode ? process.stderr : process.stdout);
  app.exit(exitCode);
}).catch((error) => {
  const result = { ok: false, code: error?.code || "browser_smoke_failed", message: error instanceof Error ? error.message : String(error) };
  cleanupProfile();
  report(result, process.stderr);
  app.exit(1);
});
