export type ExplicitPermissionRestriction = "web_access" | "workspace_write" | "command_tools";

export interface ExplicitPermissionIntent {
  required: boolean;
  restrictions: ExplicitPermissionRestriction[];
  deny_web_access: boolean;
  deny_workspace_write: boolean;
  deny_command_tools: boolean;
}

const WEB_ACCESS_PATTERNS = [
  /\b(?:no|without)\s+(?:public\s+)?(?:web|internet|network)(?:\s+access)?\b/iu,
  /\bdo\s+not\s+(?:access|use|browse|search|fetch\s+from|connect\s+to)\s+(?:the\s+)?(?:web|internet|network)\b/iu,
  /\b(?:offline[- ]only|stay\s+offline)\b/iu,
  /(?:不|不要|禁止|不得|不可)(?:访问|使用|连接)(?:任何)?(?:外网|互联网|公网|网络)/u,
  /(?:无|禁止)(?:任何)?(?:外网|互联网|公网|网络)(?:访问|权限|工具)/u,
  /(?:仅限离线|离线(?:完成|执行|工作))/u,
];

const WORKSPACE_WRITE_PATTERNS = [
  /\b(?:no|without)\s+workspace\s+(?:writes?|write\s+access|modifications?|changes?)\b/iu,
  /\bdo\s+not\s+(?:write\s+to|modify|change)\s+(?:the\s+)?workspace\b/iu,
  /\bworkspace\s+(?:must\s+(?:remain|be)\s+)?read[- ]only\b/iu,
  /(?:不|不要|禁止|不得|不可)(?:向)?\s*(?:Workspace|工作区)\s*(?:写入|修改|变更)/iu,
  /(?:不|不要|禁止|不得|不可)(?:写入|修改|变更)\s*(?:Workspace|工作区)/iu,
  /(?:无|禁止)\s*(?:Workspace|工作区)\s*(?:写入|修改)(?:权限|工具)?/iu,
  /(?:Workspace|工作区)\s*(?:必须)?(?:保持)?只读/iu,
];

const COMMAND_TOOL_PATTERNS = [
  /\b(?:no|without)\s+(?:command|shell|terminal)(?:\s+execution)?\s*(?:tools?|access)?\b/iu,
  /\bdo\s+not\s+(?:use|request|invoke|run)\s+(?:any\s+)?(?:command|shell|terminal)(?:\s+execution)?\s*(?:tools?|commands?)?\b/iu,
  /(?:不|不要|禁止|不得|不可)(?:使用|请求|调用|运行)(?:任何)?(?:命令|Shell|终端)(?:执行)?(?:工具)?/iu,
  /(?:无|禁止)(?:任何)?(?:命令|Shell|终端)(?:执行)?工具/iu,
];

function matchesAny(value: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(value));
}

export function parseExplicitPermissionIntent(value: string): ExplicitPermissionIntent {
  const objective = String(value || "");
  const denyWebAccess = matchesAny(objective, WEB_ACCESS_PATTERNS);
  const denyWorkspaceWrite = matchesAny(objective, WORKSPACE_WRITE_PATTERNS);
  const denyCommandTools = matchesAny(objective, COMMAND_TOOL_PATTERNS);
  const restrictions: ExplicitPermissionRestriction[] = [];
  if (denyWebAccess) restrictions.push("web_access");
  if (denyWorkspaceWrite) restrictions.push("workspace_write");
  if (denyCommandTools) restrictions.push("command_tools");
  return {
    required: restrictions.length > 0,
    restrictions,
    deny_web_access: denyWebAccess,
    deny_workspace_write: denyWorkspaceWrite,
    deny_command_tools: denyCommandTools,
  };
}

function normalizedToolName(value: string): string {
  return value.trim().toLowerCase();
}

export function permissionRestrictionViolations(
  toolName: string,
  intent: ExplicitPermissionIntent,
): ExplicitPermissionRestriction[] {
  const tool = normalizedToolName(toolName);
  const violations: ExplicitPermissionRestriction[] = [];
  if (intent.deny_web_access && (
    tool === "web_search" ||
    tool === "web_fetch" ||
    tool === "web_extract" ||
    tool.startsWith("browser_")
  )) {
    violations.push("web_access");
  }
  if (intent.deny_workspace_write && (
    tool === "write" ||
    tool === "workspace_apply_operations" ||
    tool === "workspace_apply_patch" ||
    tool.startsWith("workspace_git_") ||
    tool === "workspace_run_command"
  )) {
    violations.push("workspace_write");
  }
  if (intent.deny_command_tools && (
    tool === "shell" ||
    tool === "command" ||
    tool === "workspace_run_command" ||
    tool.endsWith("_run_command")
  )) {
    violations.push("command_tools");
  }
  return violations;
}

export function narrowToolsToExplicitPermissionIntent(value: string, tools: string[]): string[] {
  const intent = parseExplicitPermissionIntent(value);
  return [...new Set(tools.filter((tool) => permissionRestrictionViolations(tool, intent).length === 0))];
}
