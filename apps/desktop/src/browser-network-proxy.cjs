const dns = require("node:dns");
const http = require("node:http");
const net = require("node:net");
const { randomBytes, timingSafeEqual } = require("node:crypto");

const TRUSTED_DOH_URLS = [
  "https://dns.google/resolve",
  "https://cloudflare-dns.com/dns-query",
];
const MAX_PROXY_SOCKETS = 64;
const MAX_PENDING_RESOLUTIONS = 16;
const RESOLUTION_TIMEOUT_MS = 10_000;

function networkError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isPrivateIpv4(address) {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b, c] = parts;
  return a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224;
}

function isPrivateAddress(address) {
  const normalized = String(address || "").trim().toLowerCase().split("%")[0];
  if (net.isIP(normalized) === 4) return isPrivateIpv4(normalized);
  if (net.isIP(normalized) !== 6) return true;
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("::ffff:")) return true;
  const words = normalized.split("::");
  if (words.length > 2) return true;
  const left = words[0] ? words[0].split(":") : [];
  const right = words.length === 2 && words[1] ? words[1].split(":") : [];
  if (left.length + right.length > 8 || [...left, ...right].some((word) => !/^[0-9a-f]{1,4}$/u.test(word))) return true;
  const expanded = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right].map((word) => Number.parseInt(word, 16));
  if (expanded.length !== 8 || expanded.some((word) => !Number.isInteger(word))) return true;
  const [first, second] = expanded;
  if (first < 0x2000 || first > 0x3fff) return true;
  return (first === 0x2001 && (second === 0 || second === 0xdb8)) || first === 0x2002;
}

function isFakeIpAddress(address, family) {
  if (family !== 4 || net.isIP(address) !== 4) return false;
  const [first, second] = address.split(".").map(Number);
  return first === 198 && (second === 18 || second === 19);
}

/**
 * DoH endpoints are operator-configurable, but only over HTTPS without
 * embedded credentials: a plaintext resolver would let the network rewrite
 * the answer that the pinned proxy is supposed to trust.
 */
function normalizeDohUrls(value) {
  const list = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [];
  const urls = [];
  for (const raw of list) {
    try {
      const parsed = new URL(String(raw || "").trim());
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) continue;
      urls.push(parsed.href);
    } catch {}
  }
  return urls.length ? urls : TRUSTED_DOH_URLS;
}

function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason || new Error("Request aborted."));
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason || new Error("Request aborted."));
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise).then(
      (value) => { signal.removeEventListener("abort", abort); resolve(value); },
      (error) => { signal.removeEventListener("abort", abort); reject(error); },
    );
  });
}

async function trustedPublicDnsLookup(hostname, fetchImpl, signal, dohUrls = TRUSTED_DOH_URLS) {
  const resolveType = async (baseUrl, type) => {
    const url = new URL(baseUrl);
    url.searchParams.set("name", hostname);
    url.searchParams.set("type", type);
    const response = await fetchImpl(url, {
      headers: { accept: "application/dns-json" },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(RESOLUTION_TIMEOUT_MS)]) : AbortSignal.timeout(RESOLUTION_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Trusted DNS resolver returned HTTP ${response.status}.`);
    const body = await response.json();
    if (body?.Status !== 0) throw new Error(`Trusted DNS resolver returned status ${String(body?.Status)}.`);
    return (body.Answer || []).flatMap((answer) => {
      if (typeof answer?.data !== "string") return [];
      const family = net.isIP(answer.data);
      return (answer.type === 1 && family === 4) || (answer.type === 28 && family === 6)
        ? [{ address: answer.data, family }]
        : [];
    });
  };
  const attempts = dohUrls.map(async (baseUrl) => {
    const settled = await Promise.allSettled([resolveType(baseUrl, "A"), resolveType(baseUrl, "AAAA")]);
    const addresses = settled.flatMap((result) => result.status === "fulfilled" ? result.value : []);
    if (addresses.length) return addresses;
    const failure = settled.find((result) => result.status === "rejected");
    throw failure?.reason || new Error("Trusted DNS resolver returned no addresses.");
  });
  const addresses = await Promise.any(attempts);
  return [...new Map(addresses.map((item) => [`${item.family}:${item.address}`, item])).values()];
}

async function resolvePublicBrowserUrl(value, options = {}) {
  let url;
  try {
    url = new URL(String(value || "").trim());
  } catch {
    throw networkError("browser_url_invalid", "Browser URL must be an absolute HTTP or HTTPS URL.");
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw networkError("browser_url_blocked", "Only credential-free public HTTP and HTTPS URLs are allowed.");
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    throw networkError("browser_url_private", "Local and private browser destinations are blocked.");
  }
  const literalFamily = net.isIP(hostname);
  let addresses = literalFamily
    ? [{ address: hostname, family: literalFamily }]
    : await abortable((options.lookup || dns.promises.lookup)(hostname, { all: true, verbatim: true }), options.signal).catch(() => {
      throw networkError("browser_dns_failed", "Browser destination could not be resolved safely.");
    });
  if (!addresses.length) throw networkError("browser_url_private", "Local, private, reserved, and non-routable browser destinations are blocked.");
  const usesFakeIp = !literalFamily && addresses.every((entry) => isFakeIpAddress(entry.address, entry.family));
  if (usesFakeIp) {
    const dohUrls = normalizeDohUrls(options.dohUrls || process.env.MY_MATE_BROWSER_DOH_URLS);
    addresses = await trustedPublicDnsLookup(hostname, options.dohFetchImpl || fetch, options.signal, dohUrls).catch(() => {
      throw networkError("browser_fake_ip_resolution_failed", "The proxy Fake-IP could not be verified through trusted public DNS.");
    });
  }
  if (!addresses.length || addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw networkError("browser_url_private", "Local, private, reserved, and non-routable browser destinations are blocked.");
  }
  return { url, addresses, usesFakeIp };
}

function proxyAuthorization(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

function sameSecret(actual, expected) {
  const received = Buffer.from(String(actual || ""));
  const required = Buffer.from(expected);
  return received.length === required.length && timingSafeEqual(received, required);
}

function removeHopByHopHeaders(headers) {
  const output = { ...headers };
  for (const name of ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]) delete output[name];
  return output;
}

function challenge(response) {
  response.writeHead(407, { "proxy-authenticate": 'Basic realm="my-mate-isolated"', connection: "close" });
  response.end();
}

function proxyFailure(socket, message) {
  socket.write(`HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
  socket.destroy();
}

/**
 * Connect to the first reachable pinned address. Dual-stack destinations often
 * publish an unreachable AAAA next to a working A record; failing on the first
 * address would make otherwise public sites appear broken.
 */
async function connectAny(addresses, port, options = {}) {
  let lastError = null;
  for (const entry of (addresses || []).slice(0, 4)) {
    if (options.isClosed?.()) throw networkError("browser_proxy_closed", "Pinned proxy is closed.");
    const socket = net.connect({ host: entry.address, family: entry.family, port });
    const failure = await new Promise((resolve) => {
      const timer = setTimeout(
        () => {
          socket.destroy();
          resolve(networkError("browser_proxy_timeout", "Pinned proxy connection timed out."));
        },
        options.timeoutMs || 10_000,
      );
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve(null);
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        resolve(error || networkError("browser_proxy_connect_failed", "Pinned proxy connection failed."));
      });
    });
    if (!failure) {
      const tracked = options.trackSocket ? options.trackSocket(socket) : socket;
      if (tracked?.destroyed) throw networkError("browser_proxy_busy", "Pinned proxy is unavailable.");
      return tracked;
    }
    lastError = failure;
    socket.destroy();
  }
  throw lastError || networkError("browser_proxy_connect_failed", "Pinned proxy could not connect to the destination.");
}

function parseUpgradeTarget(value, headers) {
  const raw = String(value || "");
  const url = /^[a-z][a-z0-9+.-]*:\/\//iu.test(raw)
    ? new URL(raw)
    : new URL(`http://${headers.host || ""}${raw.startsWith("/") ? raw : `/${raw}`}`);
  if (url.protocol === "ws:") url.protocol = "http:";
  else if (url.protocol === "wss:") url.protocol = "https:";
  return url;
}

function writeRawResponse(socket, upstreamResponse, head) {
  const statusLine = `HTTP/1.1 ${upstreamResponse.statusCode} ${upstreamResponse.statusMessage || "OK"}`;
  const headerLines = [];
  for (let index = 0; index < upstreamResponse.rawHeaders.length; index += 2) {
    headerLines.push(`${upstreamResponse.rawHeaders[index]}: ${upstreamResponse.rawHeaders[index + 1]}`);
  }
  socket.write(`${statusLine}\r\n${headerLines.join("\r\n")}\r\n\r\n`);
  if (head?.length) socket.write(head);
}

async function createPinnedBrowserProxy(options = {}) {
  const username = "my-mate";
  const password = randomBytes(32).toString("hex");
  const expectedAuthorization = proxyAuthorization(username, password);
  const resolveUrl = options.resolveUrl || ((value, resolveOptions) => resolvePublicBrowserUrl(value, { ...options, ...resolveOptions }));
  const maxSockets = Math.max(1, Number(options.maxSockets) || MAX_PROXY_SOCKETS);
  const maxPendingResolutions = Math.max(1, Number(options.maxPendingResolutions) || MAX_PENDING_RESOLUTIONS);
  const sockets = new Set();
  const pendingResolutions = new Set();
  const failures = new Map();
  const failureKey = (value) => { try { return new URL(value).origin; } catch { return ''; } };
  const recordFailure = (value, error) => {
    const key = failureKey(value);
    if (!key) return;
    failures.delete(key);
    failures.set(key, {
      code: String(error?.code || '').startsWith('browser_') ? error.code : 'browser_proxy_connect_failed',
      message: String(error?.code || '').startsWith('browser_') ? String(error.message).slice(0, 240) : 'Pinned proxy could not connect to the destination.',
      at: Date.now(),
    });
    if (failures.size > 64) failures.delete(failures.keys().next().value);
  };
  let closed = false;
  const trackSocket = (socket) => {
    if (closed || sockets.size >= maxSockets) {
      socket.destroy();
      return socket;
    }
    sockets.add(socket);
    socket.setTimeout(30_000, () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
    return socket;
  };
  const authorized = (headers) => sameSecret(headers["proxy-authorization"], expectedAuthorization);
  const resolveRequest = async (value) => {
    if (closed || pendingResolutions.size >= maxPendingResolutions) throw networkError("browser_proxy_busy", "Pinned proxy is unavailable.");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(networkError("browser_dns_timeout", "Browser destination resolution timed out.")), RESOLUTION_TIMEOUT_MS);
    pendingResolutions.add(controller);
    try {
      const resolved = await abortable(resolveUrl(value, { signal: controller.signal }), controller.signal);
      if (closed || controller.signal.aborted) throw networkError("browser_proxy_closed", "Pinned proxy is closed.");
      return resolved;
    } catch (error) {
      recordFailure(value, error);
      throw error;
    } finally {
      clearTimeout(timer);
      pendingResolutions.delete(controller);
    }
  };
  const server = http.createServer(async (request, response) => {
    if (!authorized(request.headers)) return challenge(response);
    let resolved;
    try {
      resolved = await resolveRequest(request.url);
      if (resolved.url.protocol !== "http:") throw networkError("browser_url_blocked", "HTTPS requests must use CONNECT.");
    } catch (error) {
      recordFailure(request.url, error);
      if (closed || request.destroyed || response.destroyed) return;
      // A synthetic 502 loads as a successful page in Chromium. Fail the
      // request so loadURL rejects and the host can return the recorded code.
      response.destroy();
      return;
    }
    if (closed || request.destroyed || response.destroyed) return;
    const target = resolved.url;
    const headers = removeHopByHopHeaders(request.headers);
    headers.host = target.host;
    let rawSocket;
    try {
      rawSocket = await connectAny(resolved.addresses, Number(target.port || 80), {
        trackSocket,
        timeoutMs: 10_000,
        isClosed: () => closed,
      });
    } catch (error) {
      recordFailure(target.href, error);
      if (closed || request.destroyed || response.destroyed) return;
      response.destroy();
      return;
    }
    if (closed || request.destroyed || response.destroyed) {
      rawSocket.destroy();
      return;
    }
    const upstream = http.request({
      createConnection: () => rawSocket,
      host: target.hostname,
      port: Number(target.port || 80),
      method: request.method,
      path: `${target.pathname}${target.search}`,
      headers,
      timeout: 20_000,
    }, (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode || 502, removeHopByHopHeaders(upstreamResponse.headers));
      upstreamResponse.pipe(response);
    });
    upstream.on("timeout", () => upstream.destroy(networkError("browser_proxy_timeout", "Pinned proxy request timed out.")));
    response.once("close", () => upstream.destroy());
    request.once("aborted", () => upstream.destroy());
    upstream.on("error", () => {
      if (response.destroyed) return;
      if (!response.headersSent) response.writeHead(502, { connection: "close" });
      response.end();
    });
    request.pipe(upstream);
  });
  server.on("connection", trackSocket);
  server.on("connect", async (request, clientSocket, head) => {
    if (!authorized(request.headers)) {
      clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="my-mate-isolated"\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    let target;
    try {
      target = new URL(`https://${request.url}`);
      if (target.username || target.password || !target.hostname || target.port && !/^\d+$/u.test(target.port)) throw new Error();
    } catch {
      return proxyFailure(clientSocket, "Proxy CONNECT target is invalid.");
    }
    let resolved;
    try {
      resolved = await resolveRequest(target.href);
    } catch (error) {
      if (closed || clientSocket.destroyed) return clientSocket.destroy();
      return proxyFailure(clientSocket, error?.message || "Proxy destination was blocked.");
    }
    if (closed || clientSocket.destroyed) return clientSocket.destroy();
    let upstream;
    try {
      upstream = await connectAny(resolved.addresses, Number(target.port || 443), {
        trackSocket,
        timeoutMs: 10_000,
        isClosed: () => closed,
      });
    } catch (error) {
      recordFailure(target.href, error);
      if (closed || clientSocket.destroyed) return clientSocket.destroy();
      return proxyFailure(clientSocket, error?.message || "Pinned proxy connection failed.");
    }
    if (closed || clientSocket.destroyed) return upstream.destroy();
    clientSocket.setTimeout(0);
    upstream.setTimeout(300_000, () => upstream.destroy(networkError("browser_proxy_timeout", "Pinned proxy tunnel timed out.")));
    const closePair = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };
    clientSocket.once("close", () => upstream.destroy());
    clientSocket.once("error", () => upstream.destroy());
    upstream.once("close", () => clientSocket.destroy());
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head?.length) upstream.write(head);
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
    upstream.once("error", () => {
      if (!clientSocket.destroyed) proxyFailure(clientSocket, "Pinned proxy connection failed.");
      else closePair();
    });
  });
  // ws:// flows through the HTTP proxy as an Upgrade request. wss:// uses
  // CONNECT, so an absolute https:// upgrade target is rejected rather than
  // silently forwarded in plaintext.
  server.on("upgrade", async (request, clientSocket, head) => {
    if (!authorized(request.headers)) {
      clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="my-mate-isolated"\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    let target;
    try {
      target = parseUpgradeTarget(request.url, request.headers);
      if (target.protocol !== "http:" || target.username || target.password || !target.hostname) {
        throw networkError("browser_url_blocked", "Only ws:// upgrades may use the HTTP proxy; use CONNECT for wss://.");
      }
    } catch (error) {
      return proxyFailure(clientSocket, error?.message || "Proxy upgrade target is invalid.");
    }
    let resolved;
    try {
      resolved = await resolveRequest(target.href);
    } catch (error) {
      if (closed || clientSocket.destroyed) return clientSocket.destroy();
      return proxyFailure(clientSocket, error?.message || "Proxy destination was blocked.");
    }
    if (closed || clientSocket.destroyed) return clientSocket.destroy();
    let rawSocket;
    try {
      rawSocket = await connectAny(resolved.addresses, Number(target.port || 80), {
        trackSocket,
        timeoutMs: 10_000,
        isClosed: () => closed,
      });
    } catch (error) {
      recordFailure(target.href, error);
      if (closed || clientSocket.destroyed) return clientSocket.destroy();
      return proxyFailure(clientSocket, error?.message || "Pinned proxy connection failed.");
    }
    if (closed || clientSocket.destroyed) {
      rawSocket.destroy();
      return;
    }
    clientSocket.setTimeout(0);
    rawSocket.setTimeout(300_000, () => rawSocket.destroy(networkError("browser_proxy_timeout", "Pinned proxy tunnel timed out.")));
    const headers = { ...request.headers };
    for (const name of ["proxy-authorization", "proxy-authenticate", "proxy-connection"]) delete headers[name];
    headers.host = target.host;
    const upstreamRequest = http.request({
      createConnection: () => rawSocket,
      host: target.hostname,
      port: Number(target.port || 80),
      method: request.method || "GET",
      path: `${target.pathname}${target.search}`,
      headers,
      setHost: false,
    });
    upstreamRequest.on("upgrade", (upstreamResponse, upstreamSocket, upstreamHead) => {
      if (closed || clientSocket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      clientSocket.setTimeout(0);
      upstreamSocket.setTimeout(300_000, () => upstreamSocket.destroy(networkError("browser_proxy_timeout", "Pinned proxy WebSocket timed out.")));
      writeRawResponse(clientSocket, upstreamResponse, upstreamHead);
      if (head?.length) upstreamSocket.write(head);
      upstreamSocket.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstreamSocket.destroy());
      upstreamSocket.on("close", () => clientSocket.destroy());
      clientSocket.on("close", () => upstreamSocket.destroy());
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });
    upstreamRequest.on("response", (upstreamResponse) => {
      // The upstream declined the upgrade; relay the ordinary HTTP response
      // so the page's WebSocket sees the real status instead of a hang.
      if (closed || clientSocket.destroyed) {
        upstreamResponse.destroy();
        return;
      }
      writeRawResponse(clientSocket, upstreamResponse, null);
      upstreamResponse.pipe(clientSocket);
      upstreamResponse.on("end", () => clientSocket.end());
    });
    upstreamRequest.on("error", () => {
      if (!clientSocket.destroyed) proxyFailure(clientSocket, "Pinned proxy upgrade failed.");
    });
    upstreamRequest.end();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string" || !address.port) {
    await new Promise((resolve) => server.close(resolve));
    throw networkError("browser_proxy_unavailable", "Pinned browser proxy could not bind to loopback.");
  }
  return {
    host: "127.0.0.1",
    port: address.port,
    username,
    password,
    clearFailureForUrl(value) { failures.delete(failureKey(value)); },
    failureForUrl(value) {
      const failure = failures.get(failureKey(value));
      return failure && Date.now() - failure.at < 30_000 ? { code: failure.code, message: failure.message } : null;
    },
    async close() {
      if (closed) return;
      closed = true;
      failures.clear();
      for (const controller of pendingResolutions) controller.abort(networkError("browser_proxy_closed", "Pinned proxy is closed."));
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

module.exports = {
  createPinnedBrowserProxy,
  isFakeIpAddress,
  isPrivateAddress,
  normalizeDohUrls,
  resolvePublicBrowserUrl,
};
