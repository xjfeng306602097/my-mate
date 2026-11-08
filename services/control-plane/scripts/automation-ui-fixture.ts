import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { resetTestRoot, startTestServer } from "../test/helpers.js";

resetTestRoot();
const server = await startTestServer();
const child = spawn(process.execPath, ["server.mjs"], { cwd: path.resolve("../../apps/studio"), env: { ...process.env, PORT: "16374", MY_MATE_API_GATEWAY_BASE_URL: server.baseUrl }, stdio: "inherit", windowsHide: true });
const output = path.resolve("../../output/automation-foundation-20261020");
fs.mkdirSync(output, { recursive: true });
fs.writeFileSync(path.join(output, "ui-fixture.json"), JSON.stringify({ control_plane: server.baseUrl, studio: "http://127.0.0.1:16374", pid: process.pid, child_pid: child.pid }));
const stop = async () => {
  child.kill();
  await server.close();
  process.exit(0);
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
