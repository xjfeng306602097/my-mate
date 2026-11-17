/**
 * Source of the child-side plugin runner, passed to `node -e`. It is embedded as a string so the
 * permission model never needs read access to host files. Protocol: newline-delimited JSON-RPC 2.0.
 */
export const PLUGIN_RUNNER_SOURCE = String.raw`
"use strict";
const readline = require("node:readline");
const path = require("node:path");
const MAX = Number(process.env.MY_MATE_PLUGIN_MAX_MESSAGE_BYTES) || 1048576;
const handlers = new Map();
const out = (m) => { const s = JSON.stringify(m); if (Buffer.byteLength(s) <= MAX) process.stdout.write(s + "\n"); else if (m.id !== undefined && !m.method) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32001, message: "response exceeds message size limit" } }) + "\n"); };
const ok = (id, result) => out({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => out({ jsonrpc: "2.0", id, error: { code, message: String(message) } });
let granted = new Set();
let hostSeq = 0;
const hostPending = new Map();
const callHost = (method, params) => new Promise((resolve, reject) => {
  const id = "h" + (++hostSeq);
  hostPending.set(id, { resolve, reject });
  out({ jsonrpc: "2.0", id, method: "host." + method, params });
});
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg && msg.id !== undefined && !msg.method) {
    const p = hostPending.get(msg.id); if (!p) return; hostPending.delete(msg.id);
    return msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
  }
  const { id, method, params } = msg || {};
  try {
    if (method === "initialize") {
      granted = new Set(params.granted_capabilities || []);
      const entry = path.resolve(params.plugin_dir, params.entrypoint);
      const mod = require(entry);
      if (!mod || typeof mod.register !== "function") throw new Error("plugin must export register(context)");
      const registered = [];
      const context = Object.freeze({
        registerTool: (cid, handler) => { if (!granted.has(cid)) throw new Error("capability not granted: " + cid); handlers.set(cid, handler); registered.push(cid); },
        registerCapability: (cid) => { if (!granted.has(cid)) throw new Error("capability not granted: " + cid); registered.push(cid); },
        host: Object.freeze({ log: (message) => callHost("log", { message: String(message) }) }),
      });
      await mod.register(context);
      return ok(id, { registered });
    }
    if (method === "invoke") {
      const h = handlers.get(params.capability_id);
      if (!h) return fail(id, -32601, "unknown capability " + params.capability_id);
      const result = await h({ arguments: params.input || {}, capability_id: params.capability_id });
      return ok(id, result === undefined ? {} : result);
    }
    if (method === "shutdown") { ok(id, {}); setImmediate(() => process.exit(0)); return; }
    fail(id, -32601, "unknown method " + method);
  } catch (error) { fail(id, -32000, error && error.message || error); }
});
rl.on("close", () => process.exit(0));
`;
