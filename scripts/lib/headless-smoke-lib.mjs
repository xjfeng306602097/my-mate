import { spawnSync } from "node:child_process";

/** Extract the JSON summary object printed by `my-mate exec --output json` (tolerates leading noise). */
export function parseExecJson(stdout) {
  const text = String(stdout || "");
  const start = text.indexOf("{");
  if (start < 0) throw new Error("No JSON object in CLI output");
  return JSON.parse(text.slice(start, text.lastIndexOf("}") + 1));
}

/** Returns the secret values (>= 6 chars) that occur in any of the given texts. */
export function findSecretLeaks(texts, secrets) {
  const hay = texts.map(String).join("\n");
  return secrets.filter((s) => s && s.length >= 6 && hay.includes(s));
}

/** Tool-role messages of an OpenAI chat request body, content parsed as JSON when possible. */
export function toolResultsFromBody(body) {
  return (body?.messages || []).filter((m) => m.role === "tool").map((m) => {
    const raw = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    try { return { name: m.name, tool_call_id: m.tool_call_id, raw, value: JSON.parse(raw) }; } catch { return { name: m.name, tool_call_id: m.tool_call_id, raw, value: null }; }
  });
}

/** All message text of a request body flattened (system + user + tool). */
export function flattenMessages(body) {
  return (body?.messages || []).map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
}

/** Kill a child process and its descendants (taskkill /T on Windows, process group elsewhere). */
export function killTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else { try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } }
  } catch { /* already gone */ }
}

export function peakRssMb() {
  return Math.round(process.resourceUsage().maxRSS / 1024);
}
