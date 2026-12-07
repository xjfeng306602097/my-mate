import path from "node:path";
import { expectedContractArtifacts } from "./dag-state-contract.js";
import { normalizeWorkspacePathScope, workspacePathAllowed } from "./workspace-scope-policy.js";
import type { AgentBindingSnapshot, AgentTaskRecord } from "./types.js";
import { detectConversationFileDeliverableIntent, explicitlyForbidsFileCreation, mentionsConversationArtifactFormat } from "./conversation-file-deliverable-intent.js";
import { optionalWorkspaceInputPaths } from "./workspace-path-guard.js";
import { dependencySelections } from "./agent-dependency-contract.js";

const TECHNOLOGY_NAMES = new Set(["chart.js", "d3.js", "express.js", "next.js", "node.js", "nuxt.js", "react.js", "three.js", "vue.js"]);
export const WORKSPACE_FILE_DESTINATION = /(?:\b(?:workspace|disk|filesystem)\b|工作区|工作目录|磁盘|落盘)/iu;

export function hasWorkspaceFileDestination(value: string): boolean {
  const destinations = value.replace(/不(?:访问|读取|使用)(?:本地)?(?:工作区|工作目录|磁盘)/gu, " ");
  return destinations.split(/[。！？;；\n]|\.(?=\s|$)/u).some((clause) => WORKSPACE_FILE_DESTINATION.test(clause) &&
    !/\bno\s+(?:(?:local|physical)\s+)?(?:workspace|disk|filesystem)\s+(?:writes?|access)\b/iu.test(clause) &&
    !/(?:\b(?:do\s+not|don['’]t|never|without)\b|不要|无需|禁止|不得|不必|不需要|不(?:读写|写(?:入|到|成)?|保存|落盘|创建|生成|导出))/iu.test(clause));
}

export interface AgentToolCeiling {
  tools: Iterable<string>;
  strict?: boolean;
}

export const TASK_SCOPED_READERS = new Set(["agent_dependency_result_read", "agent_task_context_read", "tool_result_read"]);

export function delegationToolAuthority(binding: Pick<AgentBindingSnapshot, "tool_policy" | "capability_policy">): Set<string> {
  const explicitDelegation = binding.capability_policy?.delegation_tools !== undefined;
  if (!explicitDelegation && binding.tool_policy.allowed_tools.length === 0) return new Set();
  const tools = binding.capability_policy?.delegation_tools ?? binding.tool_policy.allowed_tools;
  const denied = new Set(binding.tool_policy.denied_tools);
  return new Set([...tools, ...TASK_SCOPED_READERS].filter((tool) => !denied.has(tool)));
}

export function effectiveToolIntersection(input: {
  requestedTools: Iterable<string>;
  bindingAllowedTools: Iterable<string>;
  deniedTools?: Iterable<string>;
  parentCeilings?: AgentToolCeiling[];
  availableToolNames?: Iterable<string>;
  bindingEmptyIsUnrestricted?: boolean;
}): string[] {
  const bindingTools = [...new Set(input.bindingAllowedTools)];
  const deniedTools = new Set(input.deniedTools || []);
  const availableTools = input.availableToolNames ? new Set(input.availableToolNames) : null;
  const parentCeilings = (input.parentCeilings || []).map((ceiling) => ({ tools: new Set(ceiling.tools), strict: ceiling.strict }));
  return [...new Set(input.requestedTools)].filter((tool) => {
    if (deniedTools.has(tool) || (availableTools && !availableTools.has(tool))) return false;
    if (!bindingTools.includes(tool) && !(input.bindingEmptyIsUnrestricted === true && bindingTools.length === 0)) return false;
    return parentCeilings.every((ceiling) => {
      return (!ceiling.strict && ceiling.tools.size === 0) || ceiling.tools.has(tool);
    });
  });
}

export function effectiveAgentTaskTools(input: {
  binding: Pick<AgentBindingSnapshot, "tool_policy" | "capability_policy" | "capability_selection">;
  orchestratorBinding?: AgentBindingSnapshot;
  parentTasks?: AgentTaskRecord[];
  allowedTools?: string[];
  availableToolNames?: Iterable<string>;
  /**
   * Validation-time only: when the node requests no tools and the Agent is
   * unrestricted (empty allowlist), inherit every available tool, still bounded
   * by denied tools and parent ceilings. Execution keeps the empty marker.
   */
  inheritUnrestrictedDefaults?: boolean;
}): string[] {
  const unrestricted = !input.binding.capability_selection && input.binding.tool_policy.allowed_tools.length === 0
    && input.binding.capability_policy?.delegation_tools === undefined;
  const inheritedDefaults = input.inheritUnrestrictedDefaults === true && input.allowedTools === undefined
    && unrestricted && input.availableToolNames ? [...input.availableToolNames] : null;
  const parents = [
    ...(input.orchestratorBinding ? [{ binding: input.orchestratorBinding, tools: [...delegationToolAuthority(input.orchestratorBinding)], orchestrator: true }] : []),
    ...(input.parentTasks || []).map((task) => ({ binding: task.binding_snapshot, tools: task.permission_ceiling.allowed_tools })),
  ];
  return effectiveToolIntersection({
    requestedTools: inheritedDefaults ?? input.allowedTools ?? input.binding.tool_policy.allowed_tools,
    bindingAllowedTools: !input.binding.capability_selection && input.binding.tool_policy.allowed_tools.length === 0
      ? [] : [...input.binding.tool_policy.allowed_tools, ...TASK_SCOPED_READERS],
    bindingEmptyIsUnrestricted: !input.binding.capability_selection && input.binding.capability_policy?.delegation_tools === undefined,
    deniedTools: [...input.binding.tool_policy.denied_tools, ...parents.flatMap((parent) => parent.binding.tool_policy.denied_tools)],
    parentCeilings: parents.map((parent) => {
      const tools = "orchestrator" in parent ? parent.tools : parent.binding.capability_policy?.delegation_tools ?? parent.tools;
      const strict = parent.binding.capability_policy?.delegation_tools !== undefined || parent.binding.capability_selection !== undefined;
      return { tools: tools.length || strict ? [...tools, ...TASK_SCOPED_READERS] : [], strict };
    }),
    availableToolNames: input.availableToolNames,
  });
}

export function explicitDagArtifactPaths(value: string): string[] {
  const localText = value.replace(/https?:\/\/[^\s<>`"'，。；！？）)\]]+/giu, " ")
    .replace(/\b(?:pdf|docx?|pptx?|xlsx?)_create\s*(?:生成|创建|导出|输出)\s*/giu, " ")
    .replace(/\bexpected[_ ]artifacts\s*(?:(?:must|必须)\s*)?(?:含|包含|include|contain|[:=])\s*/giu, " ");
  const matches = [...localText.matchAll(/(?:^|[\s`"'（(【\[、，；])([\p{L}\p{N}_.:\\/-]+\.(?:md|html?|css|jsx?|tsx?|json|ya?ml|pdf|pptx?|docx?|xlsx?|csv|png|jpe?g|svg|txt))(?![\p{L}\p{N}_-])/giu)];
  return [...new Set(matches.flatMap((match) => {
    const matchedArtifact = String(match[1] || "");
    if (/^[`"']/u.test(match[0])) return [matchedArtifact];
    const artifact = matchedArtifact.replace(/^(?:(?:请|必须|务必|需要|并|同时|最终|真实|实际|成功|生成|创建|导出|保存|交付|提供|唯一|一份|一个|一页|可下载|的)+)(?=[a-z0-9_.-]+[/.])/iu, "")
      .replace(/^.*?(?:摘要到|记录到|写入|写到|并写|保存到)(?=[a-z0-9_.-]+[\\/])/iu, "");
    return artifact.replace(/(\.(?:md|html?|css|jsx?|tsx?|json|ya?ml|pdf|pptx?|docx?|xlsx?|csv|png|jpe?g|svg|txt))(?:以及|和|及|与|、)(?=[\p{L}\p{N}_.:\\/-]+\.(?:md|html?|css|jsx?|tsx?|json|ya?ml|pdf|pptx?|docx?|xlsx?|csv|png|jpe?g|svg|txt))/giu, "$1 ").split(" ");
  }).map((artifact) => artifact.replaceAll("\\", "/").replace(/^\.\//u, "").trim())
    .filter((artifact) => artifact && !TECHNOLOGY_NAMES.has(artifact.toLowerCase())))];
}

export function explicitContractArtifactFiles(output: Record<string, unknown>): string[] {
  return expectedContractArtifacts(output).filter((value) => /[/\\]/u.test(value) || Boolean(path.extname(value.trim())));
}

export function explicitRequiredWorkspaceInputs(userText: string): string[] {
  const workspaceRequested = /\bworkspace\b|workspace_read_text|工作区/iu.test(userText);
  return optionalWorkspaceInputPaths(userText.split(/[，,。！；;\n]/u).flatMap((clause) => {
    if (/(?:可选|选填|optional)/iu.test(clause)) return [];
    const marker = /(?:必需|必要|必读|必填)\s*(?:的\s*)?(?:输入|文件)|(?:必须|务必)\s*(?:先|实际|完整)?\s*(?:读取|打开)|\b(?:required|mandatory)\s+(?:workspace\s+)?(?:input|file)s?\b|\b(?:must|required to)\s+(?:actually\s+)?read\b/iu.exec(clause);
    if (!marker) return [];
    return explicitDagArtifactPaths(clause.slice(marker.index + marker[0].length)).filter(file =>
      (workspaceRequested || file.includes("/")) && !/\.(?:pdf|docx?|pptx?|xlsx?|png|jpe?g)$/iu.test(file));
  }));
}

export function missingRequiredWorkspaceInputs(required: unknown, actions: Array<Pick<import("./types.js").ConversationActionRecord, "tool_name" | "status" | "result" | "arguments">>): string[] {
  const paths = optionalWorkspaceInputPaths(required);
  if (!paths.length) return [];
  const read = new Set(actions.flatMap(action => action.tool_name === "workspace_read_text" && action.status === "succeeded" && action.result?.ok === true
    ? optionalWorkspaceInputPaths([action.arguments.path]) : []));
  return paths.filter(file => !read.has(file));
}

/** Infer only explicit file mutations in instructions, never quoted examples. */
export function inferExplicitWorkspaceFileDeliverables(values: string[], includeDownloads = false): string[] {
  const result: string[] = [];
  for (const value of values) {
    const text = value.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/gu, "")
      .replace(/<(?<tag>my-mate-untrusted-source|untrusted_text)>[\s\S]*?<\/\k<tag>>/giu, "");
    for (const clause of text.split(/[。！？;；\n]|\.(?=\s|$)/u)) {
      if (/^\s*>/u.test(clause) || /(?:\b(?:example|sample|quoted|do\s+not|don['’]t|never|without)\b|示例|举例|引用|不要|无需|禁止|不得|不必|不需要|不(?:读写|写(?:入|到|成)?|保存|落盘|创建|生成|导出))/iu.test(clause)) continue;
      const action = /(?:\b(?:write|save|create|generate|export|persist|deliver)\b|写入|写到|写成|写(?=[a-z0-9_.-]+[\\/])|保存|落盘|创建|生成|导出|交付|记录(?=[^。！？;；\n]{0,160}(?:到|至)[a-z0-9_.-]+[\\/]))/iu.exec(clause);
      if (!action || /(?:^\s*(?:please\s+)?(?:verify|validate|check|review)\b|检查|验证|审阅)/iu.test(clause.slice(0, action.index))) continue;
      const outputs = clause.slice(action.index + action[0].length).split(/\b(?:from|using|based\s+on|about|(?:summary|review|analysis|overview|description)\s+of)\b|依据|基于|根据/iu)[0]!;
      const explicitWorkspace = WORKSPACE_FILE_DESTINATION.test(clause);
      const prefix = clause.slice(0, action.index);
      const destination = explicitWorkspace && !/\b(?:read|from|using)\b|读取|依据|基于|根据/iu.test(prefix) ? prefix : "";
      const normalizedOutputs = `${destination} ${outputs}`.replaceAll("\\", "/");
      result.push(...explicitDagArtifactPaths(normalizedOutputs).filter((file) => {
        const suffix = normalizedOutputs.slice(normalizedOutputs.indexOf(file) + file.length);
        if (/^[\s`"'”’）)\]]*的\s*(?:摘要|总结|概述|评审|审阅|分析|说明)/u.test(suffix)) return false;
        return includeDownloads || explicitWorkspace || !/\.(?:pdf|pptx?|docx?|xlsx?|png|jpe?g|svg)$/iu.test(file);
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

export function requiredTextDownloadExtension(output: Record<string, unknown>, instructions: string[]): string | null {
  if (output.delivery_mode === "conversation") return null;
  const declared = output.required_download_extension;
  if (typeof declared === "string" && ["md", "markdown", "txt"].includes(declared)) return declared;
  if (!instructions.some(hasWorkspaceFileDestination)
    && instructions.some((instruction) => /\btext_file_create\b/u.test(instruction))) {
    const files = [...expectedContractArtifacts(output), ...instructions.flatMap(explicitDagArtifactPaths)];
    const extension = files.map((file) => path.extname(file).slice(1).toLowerCase())
      .find((value) => ["md", "markdown", "txt"].includes(value));
    if (extension) return extension;
  }
  const declaredFiles = expectedContractArtifacts(output);
  const binaryOnly = declaredFiles.some(file => /\.(?:pdf|pptx?|docx?|xlsx?)$/iu.test(file))
    && !declaredFiles.some(file => /\.(?:md|markdown|txt)$/iu.test(file));
  for (const instruction of instructions) {
    for (const originalClause of instruction.split(/[。！？;；\n]/u)) {
      // Quoted content and table cells such as “文件 | 可下载” are data.
      // Keep explicit filenames and creation directives authoritative.
      const content = !explicitDagArtifactPaths(originalClause).length
        && !/(?:\b(?:create|generate|export|save|write|deliver|attach|provide)\b|生成|创建|导出|保存|写入|写成|交付|提供)/iu.test(originalClause)
        ? originalClause.replace(/「[^」]*」|“[^”]*”|‘[^’]*’|`[^`]*`|"[^"]*"|'[^']*'/gu, " ")
          .replace(/([|/])\s*(?:可下载|downloadable)\s*(?=[|/）)]|$)/giu, "$1")
        : originalClause;
      // Source-code exports and warnings against fabricated links are not
      // requests for a separately downloadable document.
      const clause = content
        .replace(/导出\s*(?:(?:可测试的|命名的|默认的)\s*)?(?:createServer\b|函数|模块|接口|方法|类|API\b)/giu, " ")
        .replace(/\bexport\s+(?:(?:default|async)\s+)?(?:function|class|const|let|var)\b/giu, " ")
        .replace(/(?:不是|并非)\s*(?:文件)?下载(?:请求|任务)?/gu, " ")
        .replace(/(?:不(?:得|要|必)?|禁止|无需)\s*(?:虚构|伪造|创建|生成|提供|要求)\s*(?:任何)?\s*(?:可)?下载(?:的)?(?:链接|附件|文件|文档)/gu, " ");
      if (!/(?:\b(?:download(?:able)?|export)\b|下载|导出)/iu.test(clause)
        || /(?:\b(?:do\s+not|don't|without|never)\b|不要|无需|不需要)/iu.test(clause)
        || /(?:不含|不包含|未包含)[^。！？;；\n]{0,80}下载链接/u.test(clause)
        || explicitlyForbidsFileCreation(clause)) continue;
      const exportObject = clause.match(/(?:\bexport\b|导出)([^。！？;；\n,，]*)/iu)?.[1] || "";
      if (!/(?:\bdownload(?:able)?\b|下载)/iu.test(clause)
        && !/(?:\b(?:markdown|text|md|txt|file|document|report)\b|文本|文件|文档|报告|\.(?:md|txt)(?=\b|$))/iu.test(exportObject)) continue;
      const intent = detectConversationFileDeliverableIntent(clause);
      if (binaryOnly && !mentionsConversationArtifactFormat(clause)) continue;
      if (intent?.outputFormat === "text" && ["md", "markdown", "txt"].includes(intent.requestedExtension || "")) return intent.requestedExtension;
    }
  }
  return null;
}

export function prepareAgentTaskFileContract(input: {
  name: string; objective: string; binding: AgentBindingSnapshot; orchestratorBinding: AgentBindingSnapshot;
  parentTasks?: AgentTaskRecord[]; allowedTools?: string[]; expectedOutput?: Record<string, unknown>;
  acceptanceCriteria?: string[]; verificationSteps?: string[]; availableToolNames?: Iterable<string>;
}) {
  const parent = input.parentTasks?.at(-1);
  const effectiveTools = effectiveAgentTaskTools({ ...input, inheritUnrestrictedDefaults: true });
  // executionTools keeps the empty "unrestricted" marker for persisted ceilings.
  const executionTools = effectiveAgentTaskTools({ ...input, availableToolNames: undefined });
  // Inherited defaults answer "can this node read the Web / export a PDF"; they must
  // never grant Workspace write. Write authority still requires explicitly requested tools.
  const requestsWrite = executionTools.some((tool) => tool === "workspace_apply_operations" || tool === "workspace_run_command");
  const workspaceWrite = requestsWrite && input.binding.workspace_policy.write
    && (parent?.permission_ceiling.workspace_write ?? input.orchestratorBinding.workspace_policy.write);
  const bindingScope = normalizeWorkspacePathScope(input.binding.workspace_policy, { read: input.binding.workspace_policy.read, write: requestsWrite && input.binding.workspace_policy.write });
  // Binding capability policy is an Agent default, not a user deliverable.
  // Only explicit task criteria may add file requirements.
  const instructions = [
    input.name,
    input.objective,
    ...(input.acceptanceCriteria || []),
    ...(input.verificationSteps || []),
  ];
  const downloadExtension = requiredTextDownloadExtension(input.expectedOutput || {}, instructions);
  const exportTools: Record<string, string> = { pdf: "pdf_create", docx: "document_create", xlsx: "spreadsheet_create", pptx: "presentation_create" };
  const inferredFiles = input.expectedOutput?.delivery_mode === "conversation" ? [] : inferExplicitWorkspaceFileDeliverables(instructions);
  const binaryDownloads = (input.expectedOutput?.delivery_mode === "conversation" ? [] : inferExplicitWorkspaceFileDeliverables(instructions, true))
    .filter(file => exportTools[path.extname(file).slice(1).toLowerCase()]);
  const unsupportedExports = binaryDownloads.filter(file => !effectiveTools.includes(exportTools[path.extname(file).slice(1).toLowerCase()]!));
  if (unsupportedExports.length && !workspaceWrite) {
    throw new AgentTaskFileCapabilityError(input.name, unsupportedExports,
      [`the requested artifact generator or an authorized Workspace writer is required before execution; add ${[...new Set(unsupportedExports.map((file) => exportTools[path.extname(file).slice(1).toLowerCase()]))].map((tool) => `"${tool}"`).join(", ")} to this node's \`tools\` if the Agent and parents allow it`]);
  }
  const requiredSources = dependencySelections(input.expectedOutput?.required_source_inclusions);
  if (requiredSources.length && (!effectiveTools.includes("agent_dependency_result_read") || !effectiveTools.includes("text_file_create"))) {
    throw new AgentTaskFileCapabilityError(input.name, ["full-source text deliverable"], ["agent_dependency_result_read and text_file_create are required for full-source verification"]);
  }
  const files = inferredFiles
    .filter((file) => !downloadExtension || file.includes("/") || instructions.some(hasWorkspaceFileDestination));
  if (downloadExtension && !effectiveTools.includes("text_file_create")) {
    throw new AgentTaskFileCapabilityError(input.name, [`downloadable .${downloadExtension} file`], ["text_file_create is required within the Agent and parent tool permissions"]);
  }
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
  const expectedOutput: Record<string, unknown> = { ...(input.expectedOutput || {}), ...(downloadExtension ? { required_download_extension: downloadExtension } : {}),
    ...(files.length ? { expected_artifacts: [...new Set([...expectedContractArtifacts(input.expectedOutput), ...files])] } : {}) };
  return { effectiveTools, executionTools, workspaceWrite, bindingScope, expectedOutput };
}

const ARTIFACT_WORKER_TOOL_EXTENSIONS: Record<string, string> = {
  pdf_create: ".pdf",
  document_create: ".docx",
  spreadsheet_create: ".xlsx",
  presentation_create: ".pptx",
};

/**
 * When a DAG task contract declares a single unambiguous deliverable filename
 * matching an artifact tool's format (e.g. `四城人口结构对比调研报告.pdf`),
 * align a cosmetic model prefix/alias (e.g. `中国四城人口结构对比调研报告.pdf`)
 * to the exact contract basename before rendering so the produced artifact does
 * not fail completion checks after spending Docker + model effort.
 */
export function alignArtifactOutputNameToTaskContract(input: {
  toolName: string;
  requestedOutputName: string;
  task: Pick<AgentTaskRecord, "title" | "objective" | "acceptance_criteria" | "verification_steps" | "expected_output"> | null | undefined;
  existingArtifactNames?: Iterable<string>;
}): { outputName: string; alignedFrom: string | null } {
  const requested = input.requestedOutputName.trim();
  const extension = ARTIFACT_WORKER_TOOL_EXTENSIONS[input.toolName];
  if (!extension || !input.task) return { outputName: requested, alignedFrom: null };
  const expectedOutput = input.task.expected_output || {};
  if (expectedOutput.delivery_mode === "conversation") return { outputName: requested, alignedFrom: null };
  const instructions = [
    input.task.title,
    input.task.objective,
    ...(input.task.acceptance_criteria || []),
    ...(input.task.verification_steps || []),
  ];
  const rawExpected = [
    ...expectedContractArtifacts(expectedOutput),
    ...inferExplicitWorkspaceFileDeliverables(instructions, true),
  ];
  const candidates = [...new Set(
    rawExpected
      .map((entry) => path.basename(entry.trim().replaceAll("\\", "/")))
      .filter((leaf) => leaf.toLowerCase().endsWith(extension)),
  )];
  if (candidates.length !== 1) return { outputName: requested, alignedFrom: null };
  const target = candidates[0]!;
  const requestedLeaf = path.basename(requested.replaceAll("\\", "/"));
  if (requestedLeaf.toLowerCase() === target.toLowerCase()) {
    return { outputName: target, alignedFrom: null };
  }
  const existing = new Set(
    Array.from(input.existingArtifactNames || [], (name) => path.basename(name.trim().replaceAll("\\", "/")).toLowerCase()),
  );
  if (existing.has(target.toLowerCase())) {
    return { outputName: requested, alignedFrom: null };
  }
  return { outputName: target, alignedFrom: requestedLeaf || requested };
}
