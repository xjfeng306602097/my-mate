import { getProviderConnection, hasVerifiedProviderModel, providerConnectionStatus, providerModelConfigurationRevision, providerModelVerification } from "./provider-connection-store.js";
import { createAgentBindingSnapshot, normalizeAgentBindingSnapshot, resolveSessionAgentBinding } from "./agent-runtime-store.js";
import type { AgentBindingSnapshot, AgentRunKind, AgentRunRecord, ProviderConnectionRecord, SessionRecord } from "./types.js";
import { createAgentRun } from "./agent-runtime-store.js";

export interface AgentRuntimeContext {
  binding: AgentBindingSnapshot;
  connection: ProviderConnectionRecord;
  model: string;
}

/** Single construction point for all execution subjects. Transport records are resolved here, not treated as Agents. */
export class AgentFactory {
  bindSession(session: SessionRecord): AgentRuntimeContext {
    return this.fromBinding(resolveSessionAgentBinding(session));
  }

  bind(input: Parameters<typeof createAgentBindingSnapshot>[0]): AgentRuntimeContext {
    return this.fromBinding(createAgentBindingSnapshot(input));
  }

  fromBinding(binding: AgentBindingSnapshot): AgentRuntimeContext {
    const normalized = normalizeAgentBindingSnapshot(binding);
    if (binding.snapshot_digest !== normalized.snapshot_digest) {
      throw Object.assign(new Error("The Agent binding snapshot failed its integrity check."), { code: "agent_binding_integrity" });
    }
    const connection = getProviderConnection(normalized.provider_connection_id);
    if (!connection || connection.status !== "active" || !hasVerifiedProviderModel(connection)) {
      throw Object.assign(new Error("The Agent Provider Connection is unavailable or unverified."), { code: "agent_provider_unavailable" });
    }
    if (!providerConnectionStatus(connection).credential_configured) {
      throw Object.assign(new Error(`Provider Connection ${connection.connection_id} has no configured credential.`), { code: "agent_provider_credential_missing" });
    }
    if (!connection.models.includes(normalized.model)) {
      throw Object.assign(new Error(`Pinned Agent model ${normalized.model} is no longer available.`), { code: "agent_binding_drift" });
    }
    if (providerModelVerification(connection, normalized.model)?.status !== "verified") {
      throw Object.assign(new Error(`Pinned Agent model ${normalized.model} is no longer verified.`), { code: "agent_model_unverified" });
    }
    const route = normalized.resolved_route;
    if (route && (
      route.provider_connection_id !== normalized.provider_connection_id ||
      route.model !== normalized.model ||
      route.model_deployment_id !== normalized.model_deployment_id ||
      route.connection_revision !== normalized.connection_revision ||
      providerModelConfigurationRevision(connection, normalized.model) !== route.connection_revision
    )) {
      throw Object.assign(new Error("The Agent binding route changed after it was frozen."), { code: "agent_binding_drift" });
    }
    return { binding: normalized, connection, model: normalized.model };
  }

  startRun(context: AgentRuntimeContext, input: { workspaceId: string; kind: AgentRunKind; sessionId?: string | null; scheduleId?: string | null; scheduleRunId?: string | null; parentAgentRunId?: string | null }): AgentRunRecord {
    return createAgentRun({ workspaceId: input.workspaceId, kind: input.kind, bindingSnapshot: context.binding, sessionId: input.sessionId, scheduleId: input.scheduleId, scheduleRunId: input.scheduleRunId, parentAgentRunId: input.parentAgentRunId });
  }
}

let singleton: AgentFactory | null = null;
export function getAgentFactory(): AgentFactory {
  singleton ||= new AgentFactory();
  return singleton;
}
