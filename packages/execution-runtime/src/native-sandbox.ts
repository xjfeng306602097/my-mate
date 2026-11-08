import fs from "node:fs";

/** An OS policy is selected by the operator, never by model command arguments. */
export function nativeSandboxInvocation(executable: string, args: string[], input: { cwd: string; env: NodeJS.ProcessEnv }) {
  const mode = input.env.MY_MATE_NATIVE_SANDBOX || "none";
  if (process.env.MY_MATE_NATIVE_SANDBOX === "landlock" && mode !== "landlock") throw Object.assign(new Error("A job cannot disable its Worker's native sandbox."), { code: "native_sandbox_policy_required" });
  if (mode === "none") return { executable, args };
  if (mode !== "landlock") throw Object.assign(new Error("Unknown native sandbox policy."), { code: "native_sandbox_policy_invalid" });
  if (process.platform !== "linux") throw Object.assign(new Error("Landlock execution requires Linux. Use the Docker Worker on this platform."), { code: "native_sandbox_unavailable" });
  const helper = "/usr/local/bin/my-mate-sandbox";
  if (!fs.existsSync(helper)) throw Object.assign(new Error("The required native sandbox helper is not installed; execution was not started."), { code: "native_sandbox_unavailable" });
  return { executable: helper, args: ["--workspace", input.cwd, "--", executable, ...args] };
}
