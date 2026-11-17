export type ThirdPartyExecution = "process" | "inprocess";

export class PluginInProcessRefused extends Error {
  constructor() {
    super("MY_MATE_PLUGIN_INPROCESS=1 is refused when NODE_ENV=production; third-party plugins run out-of-process only.");
  }
}

/**
 * Third-party plugins always run out-of-process. The only escape hatch is the dev flag
 * MY_MATE_PLUGIN_INPROCESS=1, honored solely when NODE_ENV is not "production"; use is logged.
 * In production the flag is refused (throws) rather than silently ignored.
 */
export function resolveThirdPartyExecution(
  env: NodeJS.ProcessEnv = process.env,
  log: (message: string) => void = (m) => console.warn(m),
): ThirdPartyExecution {
  if (env.MY_MATE_PLUGIN_INPROCESS?.trim() !== "1") return "process";
  if (env.NODE_ENV === "production") throw new PluginInProcessRefused();
  log("[plugin-host] DEV ONLY: MY_MATE_PLUGIN_INPROCESS=1, loading third-party plugin in-process without isolation");
  return "inprocess";
}
