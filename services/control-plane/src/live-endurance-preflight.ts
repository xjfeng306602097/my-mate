export type LiveEndurancePreflightCheckName =
  | "docker_daemon"
  | "runtime_worker_image"
  | "provider_connection"
  | "requested_model_declaration"
  | "requested_model_health";

export interface LiveEndurancePreflightCheck {
  name: LiveEndurancePreflightCheckName;
  status: "passed" | "failed" | "skipped";
  detail: string;
}

export interface LiveEndurancePreflightInput {
  synthetic: boolean;
  dockerDaemon: { available: boolean; detail: string };
  runtimeWorkerImage: { available: boolean; image: string; detail: string };
  connection: {
    exists: boolean;
    active: boolean;
    verificationStatus: string | null;
    verificationModel: string | null;
  };
  requestedModel: string | null;
  declaredModels: readonly string[];
  modelSelectionError: string | null;
}

export function evaluateLiveEndurancePreflight(input: LiveEndurancePreflightInput): {
  status: "passed" | "failed" | "skipped";
  provider_request_allowed: boolean;
  checks: LiveEndurancePreflightCheck[];
} {
  if (input.synthetic) {
    return {
      status: "skipped",
      provider_request_allowed: true,
      checks: [
        { name: "docker_daemon", status: "skipped", detail: "Synthetic endurance does not contact an external Provider." },
        { name: "runtime_worker_image", status: "skipped", detail: "Synthetic endurance does not require the Runtime Worker image." },
        { name: "provider_connection", status: "skipped", detail: "Synthetic endurance uses its deterministic fixture." },
        { name: "requested_model_declaration", status: "skipped", detail: "Synthetic endurance uses its deterministic fixture model." },
        { name: "requested_model_health", status: "skipped", detail: "Synthetic endurance does not claim live model health." },
      ],
    };
  }

  const checks: LiveEndurancePreflightCheck[] = [
    {
      name: "docker_daemon",
      status: input.dockerDaemon.available ? "passed" : "failed",
      detail: input.dockerDaemon.detail,
    },
    {
      name: "runtime_worker_image",
      status: input.runtimeWorkerImage.available ? "passed" : "failed",
      detail: input.runtimeWorkerImage.detail || `Runtime Worker image ${input.runtimeWorkerImage.image} is unavailable.`,
    },
    {
      name: "provider_connection",
      status: input.connection.exists && input.connection.active && input.connection.verificationStatus === "verified" ? "passed" : "failed",
      detail: !input.connection.exists
        ? "Selected Provider Connection does not exist."
        : !input.connection.active
          ? "Selected Provider Connection is not active."
          : input.connection.verificationStatus !== "verified"
            ? `Selected Provider Connection is not verified (status: ${input.connection.verificationStatus || "missing"}).`
            : "Provider Connection is active and verified.",
    },
    {
      name: "requested_model_declaration",
      status: input.requestedModel && !input.modelSelectionError && input.declaredModels.includes(input.requestedModel) ? "passed" : "failed",
      detail: input.requestedModel && !input.modelSelectionError && input.declaredModels.includes(input.requestedModel)
        ? `Requested model ${input.requestedModel} is declared by the Provider Connection.`
        : input.modelSelectionError || (!input.requestedModel
          ? "No requested Provider model was resolved."
          : `Requested model ${input.requestedModel} is not declared by the Provider Connection.`),
    },
    {
      name: "requested_model_health",
      status: input.requestedModel && input.connection.verificationStatus === "verified" && input.connection.verificationModel === input.requestedModel ? "passed" : "failed",
      detail: input.requestedModel && input.connection.verificationStatus === "verified" && input.connection.verificationModel === input.requestedModel
        ? `Requested model ${input.requestedModel} has a matching verified health record.`
        : `Requested model ${input.requestedModel || "<unresolved>"} lacks a matching verified health record (recorded: ${input.connection.verificationModel || "none"}).`,
    },
  ];
  return {
    status: checks.every((check) => check.status === "passed") ? "passed" : "failed",
    provider_request_allowed: checks.every((check) => check.status === "passed"),
    checks,
  };
}
