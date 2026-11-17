/**
 * Provider facts shared by the control plane and Runtime Worker.
 *
 * A connection remains the source of truth for user-selected endpoints and
 * models. These descriptors contain only provider-family defaults and the
 * environment names needed to hand an already-authorized connection to a
 * harness. Keeping this data here prevents the two execution stacks from
 * silently disagreeing about the same provider.
 */
export const PROVIDER_RUNTIMES = ["codex", "claude-sdk", "glm", "kimi"] as const;
export type ProviderRuntime = (typeof PROVIDER_RUNTIMES)[number];

export type ProviderProtocol = "codex-appserver" | "anthropic-messages" | "openai-compatible" | "openai-responses";
export type OpenAiToolSchemaDialect = "standard" | "moonshot";
export type ProviderHarnessConfiguration = "none" | "base_url" | "command";

export interface ProviderDescriptor {
  runtime: ProviderRuntime;
  credential_envs: readonly string[];
  credential_reference_env: string | null;
  default_protocol: ProviderProtocol;
  default_base_url: string | null;
  default_model: string | null;
  base_url_env: string | null;
  model_env: string | null;
  harness_command_env: string | null;
  harness_configuration: ProviderHarnessConfiguration;
  requires_base_url: boolean;
  openai_tool_schema_dialect: OpenAiToolSchemaDialect;
  stream_usage: boolean;
  max_output_tokens: number | null;
}

export const PROVIDER_DESCRIPTORS: Readonly<Record<ProviderRuntime, ProviderDescriptor>> = {
  codex: {
    runtime: "codex",
    credential_envs: ["OPENAI_API_KEY", "CODEX_API_KEY"],
    credential_reference_env: "MY_MATE_CODEX_CREDENTIAL_REF",
    default_protocol: "codex-appserver",
    default_base_url: "https://api.openai.com",
    default_model: null,
    base_url_env: "OPENAI_BASE_URL",
    model_env: "MY_MATE_CODEX_MODEL",
    harness_command_env: "MY_MATE_CODEX_COMMAND",
    harness_configuration: "none",
    requires_base_url: false,
    openai_tool_schema_dialect: "standard",
    stream_usage: true,
    max_output_tokens: null,
  },
  "claude-sdk": {
    runtime: "claude-sdk",
    credential_envs: ["ANTHROPIC_API_KEY"],
    credential_reference_env: "MY_MATE_CLAUDE_CREDENTIAL_REF",
    default_protocol: "anthropic-messages",
    default_base_url: "https://api.anthropic.com",
    default_model: "claude-haiku-4-5",
    base_url_env: "ANTHROPIC_BASE_URL",
    model_env: "MY_MATE_CLAUDE_MODEL",
    harness_command_env: "MY_MATE_CLAUDE_SDK_COMMAND",
    harness_configuration: "none",
    requires_base_url: false,
    openai_tool_schema_dialect: "standard",
    stream_usage: true,
    max_output_tokens: null,
  },
  glm: {
    runtime: "glm",
    credential_envs: ["GLM_API_KEY", "ZAI_API_KEY", "ZHIPU_API_KEY"],
    credential_reference_env: null,
    default_protocol: "anthropic-messages",
    default_base_url: null,
    default_model: "glm-5.2",
    base_url_env: "MY_MATE_GLM_ANTHROPIC_BASE_URL",
    model_env: "MY_MATE_GLM_MODEL",
    harness_command_env: "MY_MATE_GLM_COMMAND",
    harness_configuration: "base_url",
    requires_base_url: true,
    openai_tool_schema_dialect: "standard",
    stream_usage: true,
    max_output_tokens: null,
  },
  kimi: {
    runtime: "kimi",
    credential_envs: ["KIMI_API_KEY", "MOONSHOT_API_KEY"],
    credential_reference_env: "MY_MATE_KIMI_CREDENTIAL_REF",
    default_protocol: "openai-compatible",
    default_base_url: "https://api.moonshot.cn",
    default_model: null,
    base_url_env: "KIMI_BASE_URL",
    model_env: "MY_MATE_KIMI_MODEL",
    harness_command_env: "MY_MATE_KIMI_COMMAND",
    harness_configuration: "command",
    requires_base_url: false,
    openai_tool_schema_dialect: "moonshot",
    stream_usage: false,
    max_output_tokens: 8_192,
  },
};

export function getProviderDescriptor(runtime: string | null | undefined): ProviderDescriptor | null {
  return runtime && Object.hasOwn(PROVIDER_DESCRIPTORS, runtime)
    ? PROVIDER_DESCRIPTORS[runtime as ProviderRuntime]
    : null;
}

export function providerCredentialEnvNames(runtime: string | null | undefined): readonly string[] {
  return getProviderDescriptor(runtime)?.credential_envs || [];
}
