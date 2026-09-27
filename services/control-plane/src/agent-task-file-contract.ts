import { expectedContractArtifacts } from "./dag-state-contract.js";
import { normalizeWorkspacePathScope, workspacePathAllowed } from "./workspace-scope-policy.js";
import type { AgentBindingSnapshot, AgentTaskRecord } from "./types.js";

const TECHNOLOGY_NAMES = new Set(["chart.js", "d3.js", "express.js", "next.js", "node.js", "nuxt.js", "react.js", "three.js", "vue.js"]);
export const WORKSPACE_FILE_DESTINATION = /(?:\b(?:workspace|disk|filesystem)\b|工作区|工作目录|磁盘|落盘)/iu;

export function explicitDagArtifactPaths(value: string): string[] {
  const matches = [...value.matchAll(/(?:^|[\s`"'（(【\[])([\p{L}\p{N}_.:\\/-]+\.(?:md|html?|css|jsx?|tsx?|json|ya?ml|pdf|pptx?|docx?|xlsx?|csv|png|jpe?g|svg|txt))(?![\p{L}\p{N}_-])/giu)];
  return [...new Set(matches.map((match) => String(match[1] || "").replaceAll("\\", "/").replace(/^\.\//u, "").trim())
    .filter((artifact) => artifact && !TECHNOLOGY_NAMES.has(artifact.toLowerCase())))];
}

/** Infer only explicit file mutations in instructions, never quoted examples. */
export function inferExplicitWorkspaceFileDeliverables(values: string[]): string[] {
  const result: string[] = [];
  for (const value of values) {
    const text = value.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/gu, "")
      .replace(/<(?<tag>my-mate-untrusted-source|untrusted_text)>[\s\S]*?<\/\k<tag>>/giu, "");
    for (const clause of text.split(/[。！？;；\n]|\.(?=\s|$)/u)) {
      if (/^\s*>/u.test(clause) || /(?:\b(?:example|sample|quoted|do\s+not|don['’]t|never|without)\b|示例|举例|引用|不要|无需|禁止|不得|不必|不需要|不(?:写入|保存|落盘|创建|生成|导出))/iu.test(clause)) continue;
      const action = /(?:\b(?:write|save|create|generate|export|persist)\b|写入|写到|写成|保存|落盘|创建|生成|导出)/iu.exec(clause);
      if (!action || /(?:\b(?:verify|validate|check|review)\b|检查|验证|审阅)/iu.test(clause.slice(0, action.index))) continue;
      const outputs = clause.slice(action.index + action[0].length).split(/\b(?:from|using|based\s+on|about|(?:summary|review|analysis|overview|description)\s+of)\b|依据|基于|根据/iu)[0]!;
      const explicitWorkspace = WORKSPACE_FILE_DESTINATION.test(clause);
      const normalizedOutputs = outputs.replaceAll("\\", "/");
      result.push(...explicitDagArtifactPaths(outputs).filter((file) => {
        const suffix = normalizedOutputs.slice(normalizedOutputs.indexOf(file) + file.length);
        if (/^[\s`"'”’）)\]]*的\s*(?:摘要|总结|概述|评审|审阅|分析|说明)/u.test(suffix)) return false;
        return explicitWorkspace || !/\.(?:pdf|pptx?|docx?|xlsx?|png|jpe?g|svg)$/iu.test(file);
      }));
    }
  }
  return [...new Set(result)];
}

export class AgentTaskFileCapabilityError extends Error {
  readonly code = "agent_capability_gap";
  readonly details: Record<string, unknown>;
  constructor(taskName: string, files: string[], gaps: string[]) {
    super(`Delegated task ${taskName} cannot write required files (${files.join(", ")}): ${gaps.join("; ")}. Choose an authorized writer Agent, or request research text only and delegate file creation separately.`);
    this.details = { recoverable: true, required_artifacts: files, missing_capabilities: gaps,
      recovery: ["choose_an_authorized_writer", "return_text_and_delegate_file_creation_separately"] };
  }
}

export function prepareAgentTaskFileContract(input: {
  name: string; objective: string; binding: AgentBindingSnapshot; orchestratorBinding: AgentBindingSnapshot;
  parentTasks?: AgentTaskRecord[]; allowedTools?: string[]; expectedOutput?: Record<string, unknown>;
  acceptanceCriteria?: string[]; verificationSteps?: string[];
}) {
  const parent = input.parentTasks?.at(-1);
  const bindingTools = input.binding.tool_policy.allowed_tools;
  const parentBindings = [input.orchestratorBinding, ...(input.parentTasks || []).map((task) => task.binding_snapshot)];
  const parentToolCeilings = parentBindings.map((binding, index) => {
    const delegated = binding.capability_policy?.delegation_tools;
    const tools = delegated ?? (index === 0 ? binding.tool_policy.allowed_tools : input.parentTasks![index - 1]!.permission_ceiling.allowed_tools);
    // Old snapshots used an empty list as unrestricted. An explicit delegation
    // ceiling (including []) always has literal, fail-closed semantics.
    return { tools, strict: delegated !== undefined || binding.capability_selection !== undefined };
  });
  const deniedTools = new Set([...input.binding.tool_policy.denied_tools, ...input.orchestratorBinding.tool_policy.denied_tools,
    ...(input.parentTasks || []).flatMap((task) => task.binding_snapshot.tool_policy.denied_tools)]);
  const allowed = input.allowedTools === undefined ? bindingTools : [...new Set(input.allowedTools)];
  const effectiveTools = allowed.filter((tool) => !deniedTools.has(tool)
    && ((!input.binding.capability_selection && !bindingTools.length) || bindingTools.includes(tool))
    && parentToolCeilings.every(({ tools, strict }) => (!strict && !tools.length) || tools.includes(tool)));
  const requestsWrite = effectiveTools.some((tool) => tool === "workspace_apply_operations" || tool === "workspace_run_command");
  const workspaceWrite = requestsWrite && input.binding.workspace_policy.write
    && (parent?.permission_ceiling.workspace_write ?? input.orchestratorBinding.workspace_policy.write);
  const bindingScope = normalizeWorkspacePathScope(input.binding.workspace_policy, { read: input.binding.workspace_policy.read, write: requestsWrite && input.binding.workspace_policy.write });
  // Binding capability policy is an Agent default, not a user deliverable.
  // Only explicit task criteria may add file requirements.
  const files = inferExplicitWorkspaceFileDeliverables([
    input.name,
    input.objective,
    ...(input.acceptanceCriteria || []),
    ...(input.verificationSteps || []),
  ]);
  if (files.length) {
    const scopes = [normalizeWorkspacePathScope(input.orchestratorBinding.workspace_policy, input.orchestratorBinding.workspace_policy),
      ...(input.parentTasks || []).map((task) => normalizeWorkspacePathScope(task.permission_ceiling, { read: task.permission_ceiling.workspace_read, write: task.permission_ceiling.workspace_write })), bindingScope];
    const gaps = [];
    if (!requestsWrite) gaps.push("workspace_apply_operations or workspace_run_command is required");
    if (!workspaceWrite) gaps.push("Agent or parent workspace_write permission is disabled");
    for (const file of files) {
      try { if (!workspacePathAllowed(file, "write", scopes)) gaps.push(`write scope excludes ${file}`); }
      catch { gaps.push(`invalid workspace-relative output path: ${file}`); }
    }
    if (gaps.length) throw new AgentTaskFileCapabilityError(input.name, files, gaps);
  }
  const expectedOutput = files.length ? { ...(input.expectedOutput || {}), expected_artifacts: [...new Set([...expectedContractArtifacts(input.expectedOutput), ...files])] } : input.expectedOutput || {};
  return { effectiveTools, workspaceWrite, bindingScope, expectedOutput };
}
