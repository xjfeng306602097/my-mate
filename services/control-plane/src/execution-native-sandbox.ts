/** Strict profiles require a kernel-enforced filesystem policy in addition to Docker. */
export function dockerSandboxCommand(command: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const profile = env.MY_MATE_EXECUTION_PROFILE || (env.NODE_ENV === "production" ? "restricted" : "trusted-local");
  const required = env.NODE_ENV === "production" || profile !== "trusted-local";
  return required
    ? { entrypoint: "/usr/local/bin/my-mate-sandbox", args: ["--workspace", "/workspace", "--", command, ...args], policy: "landlock" as const }
    : { entrypoint: command, args, policy: "docker" as const };
}
