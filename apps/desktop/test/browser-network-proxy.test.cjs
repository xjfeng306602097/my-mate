const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const { once } = require("node:events");
const test = require("node:test");
const { createPinnedBrowserProxy, isPrivateAddress, resolvePublicBrowserUrl } = require("../src/browser-network-proxy.cjs");

function proxyAuthorization(proxy) {
  return `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}`;
}

async function readUntil(socket, expected) {
  let output = "";
  while (!output.includes(expected)) {
    const [chunk] = await once(socket, "data");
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
