import { createReadStream, existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 5174);
const GATEWAY_BASE_URL = (process.env.MY_MATE_API_GATEWAY_BASE_URL || "http://127.0.0.1:4030").replace(/\/+$/g, "");
const DESKTOP_BRIDGE_TOKEN = String(process.env.MY_MATE_DESKTOP_BRIDGE_TOKEN || "");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function sendJson(res, statusCode, body) {
  res.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function proxyApi(req, res) {
  const disconnect = new AbortController();
  res.once("close", () => disconnect.abort());
  try {
    const target = `${GATEWAY_BASE_URL}${req.url}`;
    const pathname = new URL(req.url || "/", "http://studio.local").pathname;
    const hasBody = !["GET", "HEAD"].includes(req.method || "GET");
    const body = hasBody ? await readRequestBody(req) : undefined;
    const incomingContentType = String(req.headers["content-type"] || "");
    const requestContentType = hasBody && !incomingContentType.toLowerCase().includes("application/json")
      ? "application/json"
      : incomingContentType || "application/json";
    const upstream = await fetch(target, {
      method: req.method,
      headers: {
        "content-type": requestContentType,
        accept: req.headers.accept || "application/json",
        ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
        ...(req.headers["x-my-mate-workspace-id"]
          ? { "x-my-mate-workspace-id": req.headers["x-my-mate-workspace-id"] }
          : {}),
        ...(req.headers["x-request-id"] ? { "x-request-id": req.headers["x-request-id"] } : {}),
        ...(req.headers["last-event-id"] ? { "last-event-id": req.headers["last-event-id"] } : {}),
        ...(req.headers["idempotency-key"] ? { "idempotency-key": req.headers["idempotency-key"] } : {}),
      },
      body,
      signal: disconnect.signal,
    });
    const contentType = upstream.headers.get("content-type") || "application/json; charset=utf-8";
    const isSse = /^\/api\/sessions\/[^/]+\/stream$/u.test(pathname) ||
      /^\/api\/agent-runs\/[^/]+\/events\/stream$/u.test(pathname) ||
      /^\/api\/agent-dags\/[^/]+\/events\/stream$/u.test(pathname);

    const contentDisposition = upstream.headers.get("content-disposition");
    const cacheControl = upstream.headers.get("cache-control");
    res.writeHead(upstream.status, {
      "content-type": contentType,
      ...(contentDisposition ? { "content-disposition": contentDisposition } : {}),
      ...(cacheControl ? { "cache-control": cacheControl } : {}),
      ...(isSse ? { "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" } : {}),
    });

    if (isSse && upstream.body) {
      const upstreamStream = Readable.fromWeb(upstream.body);
      res.once("close", () => upstreamStream.destroy());
      upstreamStream.on("error", () => {
        if (!res.writableEnded) {
          res.end();
        }
      });
      upstreamStream.pipe(res);
      return;
    }

    const responseBody = Buffer.from(await upstream.arrayBuffer());
    res.end(responseBody);
  } catch (error) {
    if (res.headersSent || res.destroyed) {
      res.destroy();
      return;
    }
    sendJson(res, 502, {
      code: "gateway_proxy_failed",
      message: error instanceof Error ? error.message : "Gateway proxy failed.",
    });
  }
}

function writeUpgradeResponse(socket, response) {
  const statusMessage = response.statusMessage || "Switching Protocols";
  socket.write(`HTTP/1.1 ${response.statusCode || 101} ${statusMessage}\r\n`);
  for (const [name, value] of Object.entries(response.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) socket.write(`${name}: ${item}\r\n`);
    } else if (value !== undefined) {
      socket.write(`${name}: ${value}\r\n`);
    }
  }
  socket.write("\r\n");
}

function proxyWebSocket(req, socket, head) {
  const gateway = new URL(GATEWAY_BASE_URL);
  const requestImpl = gateway.protocol === "https:" ? https.request : http.request;
  const upstreamRequest = requestImpl({
    protocol: gateway.protocol,
    hostname: gateway.hostname,
    port: gateway.port || (gateway.protocol === "https:" ? 443 : 80),
    method: "GET",
    path: req.url,
    headers: {
      ...req.headers,
      host: gateway.host,
    },
  });

  // An upstream restart resets already-upgraded sockets. Treat that as a
  // connection-level failure instead of letting an unhandled ECONNRESET stop
  // the entire Studio server.
  socket.on("error", () => upstreamRequest.destroy());

  upstreamRequest.on("upgrade", (response, upstreamSocket, upstreamHead) => {
    socket.on("close", () => {
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    });
    upstreamSocket.on("error", () => {
      if (!socket.destroyed) socket.destroy();
    });
    upstreamSocket.on("close", () => {
      if (!socket.destroyed) socket.destroy();
    });
    writeUpgradeResponse(socket, response);
    if (upstreamHead.length) socket.write(upstreamHead);
    if (head.length) upstreamSocket.write(head);
    socket.pipe(upstreamSocket).pipe(socket);
  });
  upstreamRequest.on("response", (response) => {
    response.on("error", () => {
      if (!socket.destroyed) socket.destroy();
    });
    writeUpgradeResponse(socket, response);
    response.pipe(socket);
  });
  upstreamRequest.on("error", () => {
    if (!socket.destroyed) {
      socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      socket.destroy();
    }
  });
  upstreamRequest.end();
}

function resolveStaticPath(urlPath) {
  const normalized = path.normalize(decodeURIComponent(urlPath.split("?")[0])).replace(/^(\.\.[/\\])+/, "");
  const relativePath = normalized === "/" ? "index.html" : normalized.replace(/^[/\\]/, "");
  const fullPath = path.join(__dirname, relativePath);
  if (!fullPath.startsWith(__dirname)) {
    return null;
  }
  return fullPath;
}

async function serveStatic(req, res) {
  const requested = resolveStaticPath(req.url || "/");
  if (!requested || !existsSync(requested) || !statSync(requested).isFile()) {
    const indexPath = path.join(__dirname, "index.html");
    const body = await readFile(indexPath);
    res.writeHead(200, { "content-type": MIME_TYPES[".html"] });
    res.end(body);
    return;
  }

  const ext = path.extname(requested);
  res.writeHead(200, { "content-type": MIME_TYPES[ext] || "application/octet-stream" });
  createReadStream(requested).pipe(res);
}

const server = http.createServer((req, res) => {
  if ((req.url || "").split("?")[0] === "/internal/desktop/health") {
    if (!DESKTOP_BRIDGE_TOKEN || req.headers.authorization !== `Bearer ${DESKTOP_BRIDGE_TOKEN}`) {
      sendJson(res, 401, { code: "desktop_bridge_unauthorized" });
      return;
    }
    sendJson(res, 200, { status: "ok", service: "studio" });
    return;
  }
  if ((req.url || "").startsWith("/api/")) {
    void proxyApi(req, res);
    return;
  }
  void serveStatic(req, res);
});

server.on("upgrade", (req, socket, head) => {
  const pathname = new URL(req.url || "/", "http://studio.local").pathname;
  if (/^\/api\/sessions\/[^/]+\/conversation$/u.test(pathname)) {
    proxyWebSocket(req, socket, head);
    return;
  }
  socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
  socket.destroy();
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`My Mate Studio listening on http://127.0.0.1:${PORT}`);
  console.log(`Proxying /api to ${GATEWAY_BASE_URL}`);
});
