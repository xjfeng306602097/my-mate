import type { RelationalCutoverRuntimeCapabilities } from "./relational-cutover.js";
import { isConversationRelationalPrimaryAdapterActive } from "./relational/conversation/primary-store.js";
import { isArtifactGovernanceRelationalPrimaryAdapterActive } from "./relational/artifact-governance/primary-store.js";
import { isMemoryRelationalPrimaryAdapterActive } from "./relational/memory/primary-store.js";
import { isRegistryRelationalPrimaryAdapterActive } from "./relational/registry/primary-store.js";
import { isWorkflowRuntimeRelationalPrimaryAdapterActive } from "./relational/workflow/primary-store.js";

/**
 * The CLI and service bootstrap share one capability registry.  A schema-only
 * cutover is never enough: every entry must expose both a production reader
 * and writer and prove its adapter is installed in this process.
 */
export function getDefaultRelationalRuntimeCapabilities(): RelationalCutoverRuntimeCapabilities {
  return {
    conversation: { reader: true, writer: true, evidence: "conversation primary stores", isActive: ({ database }) => isConversationRelationalPrimaryAdapterActive({ database }) },
    "workflow-runtime": { reader: true, writer: true, evidence: "workflow/runtime primary stores", isActive: ({ database }) => isWorkflowRuntimeRelationalPrimaryAdapterActive({ database }) },
    registry: { reader: true, writer: true, evidence: "registry/provider/skill primary stores", isActive: ({ database }) => isRegistryRelationalPrimaryAdapterActive({ database }) },
    memory: { reader: true, writer: true, evidence: "memory primary stores", isActive: ({ database }) => isMemoryRelationalPrimaryAdapterActive({ database }) },
    "artifact-governance": { reader: true, writer: true, evidence: "artifact/governance primary stores", isActive: ({ database }) => isArtifactGovernanceRelationalPrimaryAdapterActive({ database }) },
  };
}
