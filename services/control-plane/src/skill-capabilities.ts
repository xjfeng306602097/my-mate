import { CapabilityToolError } from "./capability-registry.js";
import { hasCapabilityGrant } from "./capability-grant-store.js";
import type { CapabilityPluginModule } from "./plugin-host.js";
import { getSkillHost } from "./skill-host.js";
import type { SessionRecord } from "./types.js";

interface SessionAgentSkillPolicy {
  denied_skills: Set<string>;
  locked_skills: Set<string>;
  dynamic_activation: boolean;
}

// Read-only extraction of the bound Agent's skill_policy from the session's
// binding snapshot. Sessions without a snapshot (e.g. direct tool tests) are
// unrestricted; resolveSessionAgentBinding is intentionally not used here to
// avoid creating snapshot records as a side effect of a tool call.
function sessionAgentSkillPolicy(session: SessionRecord): SessionAgentSkillPolicy | null {
  const snapshot = session.metadata?.agent_binding_snapshot;
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  const record = snapshot as Record<string, unknown>;
  if (record.schema_version !== 2) return null;
  const policy = record.skill_policy;
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return null;
  const raw = policy as Record<string, unknown>;
  const denied = Array.isArray(raw.denied_skills)
    ? raw.denied_skills.filter((item): item is string => typeof item === "string" && !!item.trim()).map((item) => item.trim())
    : [];
  const locked = Array.isArray(raw.locked_skills)
    ? raw.locked_skills.flatMap((item) => {
        if (typeof item === "string" && item.trim()) return [item.trim()];
        if (item && typeof item === "object" && !Array.isArray(item) && typeof (item as Record<string, unknown>).skill_id === "string") {
          return [String((item as Record<string, unknown>).skill_id).trim()];
        }
        return [];
      })
    : [];
  return {
    denied_skills: new Set(denied),
    locked_skills: new Set(locked),
    dynamic_activation: raw.dynamic_activation !== false,
  };
}

function assertSkillAllowedByAgentPolicy(session: SessionRecord, skillId: string): void {
  const policy = sessionAgentSkillPolicy(session);
  if (!policy) return;
  if (policy.denied_skills.has(skillId)) {
    throw new CapabilityToolError("skill_denied_by_agent_policy", `Skill ${skillId} is denied by the bound Agent's skill_policy.`);
  }
  if (!policy.dynamic_activation && !policy.locked_skills.has(skillId)) {
    throw new CapabilityToolError("skill_activation_disabled_by_agent_policy", `Skill ${skillId} is not a locked Skill and the bound Agent disables dynamic Skill activation.`);
  }
}

function assertSkillScopesGranted(session: SessionRecord, skillId: string): void {
  const workspaceId = session.workspace_id || "default";
  const item = getSkillHost().getPackage(workspaceId, skillId);
  if (!item || item.status.source === "bundled") return;
  if (!hasCapabilityGrant({ workspace_id: workspaceId, subject_kind: "skill", subject_id: skillId, version: item.status.version, digest: item.packageDigest }, item.status.permission_scopes)) {
    throw new CapabilityToolError("capability_permission_denied", `Skill ${skillId} requires an active reviewed permission grant.`);
  }
}

function fail(error: unknown): never {
  if (error instanceof CapabilityToolError) throw error;
  const message = error instanceof Error ? error.message : "Skill Host operation failed.";
  const errorCode = error && typeof error === "object" ? (error as { code?: unknown }).code : null;
  const code = typeof errorCode === "string" && /^SKILL_[A-Z0-9_]+$/u.test(errorCode)
    ? errorCode.toLowerCase()
    : /^SKILL_[A-Z0-9_]+$/u.test(message) ? message.toLowerCase() : "skill_host_failed";
  throw new CapabilityToolError(code, message);
}

export const skillsCorePlugin: CapabilityPluginModule = {
  register(context) {
    context.registerTool("skill_search", ({ session, arguments: args }) => {
      try {
        const workspaceId = session.workspace_id || "default";
        const policy = sessionAgentSkillPolicy(session);
        const items = getSkillHost().search(workspaceId, String(args.query || ""), Number(args.limit || 5))
          .filter((item) => !policy || (!policy.denied_skills.has(item.skill_id) && (policy.dynamic_activation || policy.locked_skills.has(item.skill_id))));
        return {
          ok: true,
          count: items.length,
          skills: items.map((item) => ({
            skill_id: item.skill_id,
            name: item.name,
            version: item.version,
            description: item.description,
            category: item.category,
            risk_level: item.risk_level,
            allowed_tools: item.allowed_tools,
            required_capabilities: item.required_capabilities,
          })),
          next: items.length ? "Call skill_load with one skill_id before following its workflow." : "Continue without a Skill.",
        };
      } catch (error) {
        return fail(error);
      }
    });
    context.registerTool("skill_load", ({ session, arguments: args, action_id: actionId }) => {
      assertSkillAllowedByAgentPolicy(session, String(args.skill_id || ""));
      assertSkillScopesGranted(session, String(args.skill_id || ""));
      try {
        const loaded = getSkillHost().load({
          workspaceId: session.workspace_id || "default",
          session,
          skillId: String(args.skill_id || ""),
          actionId,
        });
        return {
          ok: true,
          activated: true,
          invocation_id: loaded.invocation.invocation_id,
          skill_id: loaded.status.skill_id,
          version: loaded.status.version,
          instructions_digest: loaded.status.instructions_digest,
          instructions: loaded.instructions,
          allowed_tools: loaded.status.allowed_tools,
          resources: loaded.status.resources,
          input_schema: loaded.status.input_schema,
          output_contract: loaded.status.output_contract,
          execution_boundary: "Skill package code is not executed. Use only the declared tools; their normal risk and approval policies still apply.",
        };
      } catch (error) {
        return fail(error);
      }
    });
    context.registerTool("skill_resource_read", ({ session, arguments: args }) => {
      assertSkillAllowedByAgentPolicy(session, String(args.skill_id || ""));
      assertSkillScopesGranted(session, String(args.skill_id || ""));
      try {
        const resource = getSkillHost().readResource(
          session.workspace_id || "default",
          String(args.skill_id || ""),
          String(args.resource || ""),
          session.session_id,
        );
        return { ok: true, skill_id: args.skill_id, resource: args.resource, ...resource };
      } catch (error) {
        return fail(error);
      }
    });
  },
};
