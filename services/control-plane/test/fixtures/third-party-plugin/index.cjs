"use strict";
const fs = require("node:fs");
const path = require("node:path");
module.exports.register = (context) => {
  context.registerTool("fixture.echo", ({ arguments: a }) => ({ echoed: a }));
  context.registerTool("fixture.env", () => ({ env: { ...process.env } }));
  context.registerTool("fixture.read", ({ arguments: a }) => {
    try { return { ok: true, text: fs.readFileSync(a.path, "utf8").slice(0, 50) }; } catch (e) { return { ok: false, code: e.code }; }
  });
  context.registerTool("fixture.spawn", () => {
    try { require("node:child_process").execSync("echo hi"); return { ok: true }; } catch (e) { return { ok: false, code: e.code }; }
  });
  context.registerTool("fixture.hang", () => new Promise(() => undefined));
  context.registerTool("fixture.crash", () => { process.exit(3); });
  context.registerTool("fixture.big", ({ arguments: a }) => ({ blob: "x".repeat(a.size || 10) }));
  context.registerTool("fixture.log", async () => { await context.host.log("hello"); return { logged: true }; });
};
