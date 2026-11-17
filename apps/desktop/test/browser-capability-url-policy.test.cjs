const assert = require("node:assert/strict");
const test = require("node:test");
const { assertPublicBrowserUrl, assertUserBrowserUrl } = require("../src/browser-capability.cjs");

const fakeIpLookup = async () => [{ address: "198.18.0.44", family: 4 }];
const privateLookup = async () => [{ address: "192.168.1.5", family: 4 }];
const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

test("user-visible browsers tolerate Fake-IP and unresolved hosts from the local network", async () => {
  const fakeIp = await assertUserBrowserUrl("https://public.example.org/", { lookup: fakeIpLookup });
  assert.equal(fakeIp.hostname, "public.example.org");
  const unresolved = await assertUserBrowserUrl("https://vpn-only.example/", {
    lookup: async () => { throw new Error("ENOTFOUND"); },
  });
  assert.equal(unresolved.hostname, "vpn-only.example");
  const publicHost = await assertUserBrowserUrl("https://example.com/path", { lookup: publicLookup });
  assert.equal(publicHost.origin, "https://example.com");
});

test("user-visible browsers still block literal private, local, and fake-IP destinations", async () => {
  for (const url of [
    "http://localhost/admin",
    "http://studio.localhost/",
    "http://printer.local/",
    "http://192.168.1.5/",
    "http://10.0.0.1/",
    "http://[::1]/",
    "https://198.18.0.44/",
    "file:///C:/Windows/System32/drivers/etc/hosts",
    "https://user:pass@example.com/",
    "not a url",
  ]) {
    await assert.rejects(
      () => assertUserBrowserUrl(url, { lookup: publicLookup }),
      (error) => ["browser_url_private", "browser_url_blocked", "browser_url_invalid"].includes(error?.code),
      `${url} must stay blocked`,
    );
  }
  await assert.rejects(
    () => assertUserBrowserUrl("https://office.example/", { lookup: privateLookup }),
    (error) => error?.code === "browser_url_private",
  );
});

const dohFetch = (address) => async () => ({
  ok: true,
  json: async () => ({ Status: 0, Answer: [{ type: 1, data: address }] }),
});

test("isolated browsing keeps the stricter public-only policy", async () => {
  await assert.rejects(
    () => assertPublicBrowserUrl("https://public.example.org/", {
      lookup: fakeIpLookup,
      dohFetchImpl: dohFetch("93.184.216.34"),
    }),
    (error) => error?.code === "browser_fake_ip_requires_safe_transport",
  );
  await assert.rejects(
    () => assertPublicBrowserUrl("https://public.example.org/", {
      lookup: fakeIpLookup,
      dohFetchImpl: dohFetch("192.168.1.5"),
    }),
    (error) => error?.code === "browser_url_private",
  );
  await assert.rejects(
    () => assertPublicBrowserUrl("https://office.example/", { lookup: privateLookup }),
    (error) => error?.code === "browser_url_private",
  );
});
