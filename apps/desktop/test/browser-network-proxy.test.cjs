const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const { once } = require("node:events");
const test = require("node:test");
const { createPinnedBrowserProxy, isPrivateAddress, normalizeDohUrls, resolvePublicBrowserUrl } = require("../src/browser-network-proxy.cjs");

function proxyAuthorization(proxy) {
  return `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}`;
}

test('proxy exposes bounded destination failures without storing request credentials or query', async () => {
  const proxy = await createPinnedBrowserProxy({ resolveUrl: async () => {
    const error = new Error('The proxy Fake-IP could not be verified through trusted public DNS.');
    error.code = 'browser_fake_ip_resolution_failed';
    throw error;
  } });
  try {
    await assert.rejects(new Promise((resolve, reject) => {
      const request = http.get({ host: proxy.host, port: proxy.port, path: 'http://public.example/private?token=secret', headers: { 'Proxy-Authorization': proxyAuthorization(proxy) } }, response => { response.resume(); response.on('end', resolve); });
      request.on('error', reject);
    }), { code: 'ECONNRESET' });
    assert.deepEqual(proxy.failureForUrl('http://public.example/other'), { code: 'browser_fake_ip_resolution_failed', message: 'The proxy Fake-IP could not be verified through trusted public DNS.' });
    assert.equal(proxy.failureForUrl('http://other.example/'), null);
    proxy.clearFailureForUrl('http://public.example/');
    assert.equal(proxy.failureForUrl('http://public.example/'), null);
  } finally { await proxy.close(); }
});

async function readUntil(socket, expected) {
  let output = "";
  while (!output.includes(expected)) {
    // Settle on error/close too: a proxy that rejects the request would
    // otherwise leave the test waiting on a socket that never speaks again.
    const chunk = await new Promise((resolve, reject) => {
      const cleanup = () => {
        socket.off("data", onData);
        socket.off("error", onError);
        socket.off("close", onClose);
      };
      const onData = (value) => { cleanup(); resolve(value); };
      const onError = (error) => { cleanup(); reject(error); };
      const onClose = () => { cleanup(); reject(new Error(`Socket closed before ${JSON.stringify(expected)} arrived.`)); };
      socket.on("data", onData);
      socket.on("error", onError);
      socket.on("close", onClose);
    });
    output += chunk.toString();
  }
  return output;
}

test("pinned browser DNS resolution rejects private answers and verifies Fake-IP through DoH", async () => {
  await assert.rejects(() => resolvePublicBrowserUrl("http://localhost/"), (error) => error?.code === "browser_url_private");
  for (const address of ["::2", "::ffff:8.8.8.8", "64:ff9b::808:808", "2001:0::1", "2002::1"]) assert.equal(isPrivateAddress(address), true);
  assert.equal(isPrivateAddress("2001:4860:4860::8888"), false);
  const lookup = async () => [{ address: "198.18.0.44", family: 4 }];
  const resolved = await resolvePublicBrowserUrl("https://public.example.org/", {
    lookup,
    dohFetchImpl: async () => ({ ok: true, json: async () => ({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }) }),
  });
  assert.equal(resolved.usesFakeIp, true);
  assert.deepEqual(resolved.addresses, [{ address: "93.184.216.34", family: 4 }]);
  await assert.rejects(
    () => resolvePublicBrowserUrl("https://public.example.org/", {
      lookup,
      dohFetchImpl: async () => ({ ok: true, json: async () => ({ Status: 0, Answer: [{ type: 1, data: "127.0.0.1" }] }) }),
    }),
    (error) => error?.code === "browser_url_private",
  );
});

test("closing the proxy aborts pending resolution before it can open an upstream socket", async () => {
  let release;
  let resolutionStarted;
  let upstreamConnections = 0;
  const upstream = net.createServer(() => { upstreamConnections += 1; });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamAddress = upstream.address();
  const proxy = await createPinnedBrowserProxy({
    resolveUrl: async () => {
      resolutionStarted();
      await new Promise((resolve) => { release = resolve; });
      return { url: new URL(`http://public.example:${upstreamAddress.port}/`), addresses: [{ address: "127.0.0.1", family: 4 }] };
    },
  });
  const started = new Promise((resolve) => { resolutionStarted = resolve; });
  const client = net.connect(proxy.port, proxy.host);
  await once(client, "connect");
  client.write(`GET http://public.example:${upstreamAddress.port}/ HTTP/1.1\r\nHost: public.example\r\nProxy-Authorization: ${proxyAuthorization(proxy)}\r\n\r\n`);
  await started;
  await proxy.close();
  release();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(upstreamConnections, 0);
  await new Promise((resolve) => upstream.close(resolve));
});

test("pinned browser proxy requires credentials, tunnels CONNECT, and closes sockets", async () => {
  const upstream = net.createServer((socket) => socket.on("data", (data) => {
    if (data.toString() === "PING") socket.write("PONG");
  }));
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamAddress = upstream.address();
  const proxy = await createPinnedBrowserProxy({
    resolveUrl: async (value) => ({
      url: new URL(value),
      addresses: [{ address: "127.0.0.1", family: 4 }],
      usesFakeIp: false,
    }),
  });
  const unauthorized = net.connect(proxy.port, proxy.host);
  await once(unauthorized, "connect");
  unauthorized.write("CONNECT public.example:443 HTTP/1.1\r\nHost: public.example:443\r\n\r\n");
  assert.match(await readUntil(unauthorized, "\r\n\r\n"), /407 Proxy Authentication Required/u);
  const tunnel = net.connect(proxy.port, proxy.host);
  await once(tunnel, "connect");
  tunnel.write(`CONNECT public.example:${upstreamAddress.port} HTTP/1.1\r\nHost: public.example:${upstreamAddress.port}\r\nProxy-Authorization: ${proxyAuthorization(proxy)}\r\n\r\n`);
  assert.match(await readUntil(tunnel, "\r\n\r\n"), /200 Connection Established/u);
  tunnel.write("PING");
  assert.match(await readUntil(tunnel, "PONG"), /PONG/u);
  const tunnelClosed = once(tunnel, "close");
  await proxy.close();
  await tunnelClosed;
  await new Promise((resolve) => upstream.close(resolve));
});

test("pinned browser proxy forwards HTTP only to the resolved numeric address", async () => {
  const upstream = http.createServer((request, response) => {
    assert.equal(request.url, "/article?view=full");
    assert.equal(request.headers.host, `public.example:${upstreamAddress.port}`);
    response.end("pinned");
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamAddress = upstream.address();
  const proxy = await createPinnedBrowserProxy({
    resolveUrl: async (value) => ({
      url: new URL(value),
      addresses: [{ address: "127.0.0.1", family: 4 }],
      usesFakeIp: false,
    }),
  });
  const client = net.connect(proxy.port, proxy.host);
  await once(client, "connect");
  client.write(`GET http://public.example:${upstreamAddress.port}/article?view=full HTTP/1.1\r\nHost: public.example\r\nProxy-Authorization: ${proxyAuthorization(proxy)}\r\nConnection: close\r\n\r\n`);
  assert.match(await readUntil(client, "pinned"), /200 OK[\s\S]*pinned/u);
  await proxy.close();
  await new Promise((resolve) => upstream.close(resolve));
});

test("pinned browser proxy falls back to the next resolved address", async () => {
  const upstream = http.createServer((_request, response) => response.end("second-address"));
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamAddress = upstream.address();
  const proxy = await createPinnedBrowserProxy({
    resolveUrl: async (value) => ({
      url: new URL(value),
      addresses: [
        // Nothing listens on the IPv6 loopback in this test; the pinned proxy
        // must try the next address rather than surface the site as down.
        { address: "::1", family: 6 },
        { address: "127.0.0.1", family: 4 },
      ],
      usesFakeIp: false,
    }),
  });
  const client = net.connect(proxy.port, proxy.host);
  await once(client, "connect");
  client.write(`GET http://public.example:${upstreamAddress.port}/ HTTP/1.1\r\nHost: public.example\r\nProxy-Authorization: ${proxyAuthorization(proxy)}\r\nConnection: close\r\n\r\n`);
  assert.match(await readUntil(client, "second-address"), /200 OK[\s\S]*second-address/u);
  await proxy.close();
  await new Promise((resolve) => upstream.close(resolve));
});

test("pinned browser proxy tunnels a ws:// upgrade through the HTTP proxy", async () => {
  const upstream = http.createServer();
  upstream.on("upgrade", (request, socket, head) => {
    assert.equal(request.url, "/socket");
    assert.equal(request.headers.upgrade, "websocket");
    socket.on("error", () => undefined);
    // An upgraded socket is owned by this listener now that the HTTP server
    // handed it over, so it has to release the socket when the peer hangs up.
    socket.on("end", () => socket.destroy());
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    if (head?.length) socket.write(`echo:${head.toString()}`);
    socket.on("data", (data) => socket.write(`echo:${data.toString()}`));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamAddress = upstream.address();
  const proxy = await createPinnedBrowserProxy({
    resolveUrl: async (value) => ({
      url: new URL(value),
      addresses: [{ address: "127.0.0.1", family: 4 }],
      usesFakeIp: false,
    }),
  });
  const client = net.connect(proxy.port, proxy.host);
  await once(client, "connect");
  client.write(
    `GET http://public.example:${upstreamAddress.port}/socket HTTP/1.1\r\n` +
    `Host: public.example:${upstreamAddress.port}\r\n` +
    `Proxy-Authorization: ${proxyAuthorization(proxy)}\r\n` +
    "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
  );
  assert.match(await readUntil(client, "\r\n\r\n"), /101 Switching Protocols/u);
  client.write("hello");
  assert.match(await readUntil(client, "echo:hello"), /echo:hello/u);
  const clientClosed = once(client, "close");
  await proxy.close();
  await clientClosed;
  // The proxy hangs up on the pinned socket, not on the test's own listener.
  await new Promise((resolve) => setTimeout(resolve, 20));
  upstream.closeAllConnections?.();
  await new Promise((resolve) => upstream.close(resolve));
});

test("pinned DNS accepts only HTTPS DoH endpoints and honors the configured resolver", async () => {
  assert.deepEqual(normalizeDohUrls(["http://resolver.example/dns-query", "https://resolver.example/dns-query"]), ["https://resolver.example/dns-query"]);
  assert.deepEqual(normalizeDohUrls(["https://user:pass@resolver.example/dns-query", "not a url"]), ["https://dns.google/resolve", "https://cloudflare-dns.com/dns-query"]);
  let requested = "";
  const resolved = await resolvePublicBrowserUrl("https://public.example.org/", {
    lookup: async () => [{ address: "198.18.0.44", family: 4 }],
    dohUrls: ["https://resolver.example/dns-query"],
    dohFetchImpl: async (url) => {
      requested = String(url);
      return { ok: true, json: async () => ({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }) };
    },
  });
  assert.match(requested, /^https:\/\/resolver\.example\/dns-query\?/u);
  assert.deepEqual(resolved.addresses, [{ address: "93.184.216.34", family: 4 }]);
});
