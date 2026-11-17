import type { RuntimeWorkerJob } from "../types.js";

type Connection = NonNullable<RuntimeWorkerJob["harness"]["provider_connection"]>;

/** Keep endpoint credentials in the environment, never in argv or model prompts. */
export function codexProviderConfigArgs(connection: Connection | null | undefined, env: NodeJS.ProcessEnv): string[] {
  if (!connection || connection.protocol === "codex-appserver") return [];
  if (connection.protocol !== "openai-responses") throw Object.assign(new Error("Codex custom providers require an explicit openai-responses connection; no account fallback was attempted."), { code: "codex_provider_protocol_unsupported" });
  const url = new URL(connection.base_url || "");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw Object.assign(new Error("Codex Provider base URL must be HTTP(S) without embedded credentials, query or fragment."), { code: "codex_provider_endpoint_invalid" });
  }
  if (!/^[A-Z_][A-Z0-9_]{0,63}$/u.test(connection.credential_env) || !env[connection.credential_env]?.trim()) {
    throw Object.assign(new Error("The configured Codex Provider credential environment variable is unavailable."), { code: "provider_credential_missing" });
  }
  const base = url.toString().replace(/\/+$/u, "");
  // My Mate connections use an API origin/prefix; app-server appends only
  // /responses, whereas the Direct dispatcher appends /v1/responses.
  const apiBase = base.endsWith("/v1") ? base : `${base}/v1`;
  const settings: Record<string, string | boolean> = {
    model_provider: "my_mate_connection",
    "model_providers.my_mate_connection.name": "My Mate configured Provider",
    "model_providers.my_mate_connection.base_url": apiBase,
    "model_providers.my_mate_connection.env_key": connection.credential_env,
    "model_providers.my_mate_connection.wire_api": "responses",
    "model_providers.my_mate_connection.requires_openai_auth": false,
  };
  return Object.entries(settings).flatMap(([key, value]) => ["--config", `${key}=${JSON.stringify(value)}`]);
}
