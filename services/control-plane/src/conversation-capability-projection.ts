import { MEMORY_CONVERSATION_TOOL_NAMES } from "./memory-tool-names.js";
import { isConversationWebCapabilityQuestion, prefersOfflineWebEvidence } from "./agent-task-web-contract.js";

export type ConversationCapabilityProfile =
  | "clock_lookup"
  | "web_lookup"
  | "memory_operation"
  | "workspace_read"
  | "workspace_change"
  | "artifact_generation"
  | "schedule_operation"
  | "synthesis"
  | "general_direct"
  | "orchestration";

export interface ConversationCapabilityProjection {
  profile: ConversationCapabilityProfile;
  confidence: "high" | "medium" | "low";
  allowed_tool_names: string[] | null;
  max_tool_rounds?: number;
  max_tool_calls?: number;
  finalization_mode: "deterministic" | "lightweight" | "agent_loop";
  reason: string;
}

/**
 * The small, durable subset of routing facts that completion needs.  Keep it
 * independent of a Provider or execution boundary so Direct and Worker turns
 * can consume the same projection.
 */
export interface ConversationCompletionContext {
  schema_version: 1;
  source_user_request: string;
  requires_web_evidence?: boolean;
  capability_projection: ConversationCapabilityProjection;
}

export const STABLE_DIRECT_TOOL_NAMES = [
  "request_human_input",
  "tool_search",
  "skill_search",
  "skill_load",
  "skill_resource_read",
  "system_clock_read",
  "system_host_info",
  "system_hardware_info",
  "system_storage_info",
  "web_search",
  "web_fetch",
  "workspace_list",
  "workspace_read_text",
  "workspace_search",
  "workspace_glob",
  "workspace_status",
  "workspace_diff",
  "workspace_git",
  "workspace_repo_map",
  "workspace_code_intel",
  "workspace_apply_operations",
  "workspace_apply_patch",
  "workspace_git_commit",
  "workspace_git_branch",
  "workspace_git_stash",
  "workspace_git_worktree",
  "workspace_run_command",
  "workspace_shell_exec",
  "workspace_shell_close",
  "workspace_start_service",
  "workspace_service_status",
  "workspace_stop_service",
  ...MEMORY_CONVERSATION_TOOL_NAMES,
  "task_checklist_update",
] as const;

export const DISCOVERY_DIRECT_TOOL_NAMES = [
  "request_human_input",
  "tool_search",
  "skill_search",
  "skill_load",
  "skill_resource_read",
  "task_checklist_update",
] as const;

export const ORCHESTRATION_CORE_TOOL_NAMES = [
  ...DISCOVERY_DIRECT_TOOL_NAMES,
  "workflow_recommend",
  "dag_propose",
  "agent_list",
  "agent_team_list",
  "agent_capabilities",
  "provider_model_search",
  "agent_provision",
  "dag_status",
  "dag_run",
  "dag_cancel",
  "delegate_task",
  "delegate_batch",
  "subagent_list",
  "subagent_followup",
  "subagent_interrupt",
  "agent_dependency_result_read",
  "agent_task_context_read",
  "text_file_create",
] as const;

export const ORCHESTRATION_READ_TOOL_NAMES = [
  "dag_status",
  "subagent_list",
  "agent_dependency_result_read",
  "agent_task_context_read",
] as const;

export interface ConversationCapabilityProjectionInput {
  message: string;
  mode: "direct" | "delegated" | "orchestration" | string;
  requiresDag: boolean;
  hasAttachments?: boolean;
  hasConfirmedDag?: boolean;
  isCheckpointResume?: boolean;
  hasUnfinishedToolChain?: boolean;
  /**
   * The Control Plane recognised a request to do the work later ("in 5 minutes,
   * create an Excel …"). The Turn creates the schedule now; the artifact is made
   * by the scheduled Task, so schedule tools — not artifact tools — are needed.
   */
  deferredSchedule?: boolean;
  callerAllowedToolNames?: Iterable<string>;
}

const CLOCK_TOOLS = ["system_clock_read"];
const WEB_TOOLS = ["web_search", "web_fetch"];
const WORKSPACE_READ_TOOLS = [
  "workspace_list",
  "workspace_read_text",
  "workspace_search",
  "workspace_glob",
  "workspace_status",
  "workspace_diff",
  "workspace_git",
  "workspace_repo_map",
  "workspace_code_intel",
];
// The Main Agent's own step list; multi-step work keeps the user's view of progress current.
const CHECKLIST_TOOLS = ["task_checklist_update"];
const WORKSPACE_CHANGE_TOOLS = [
  ...WORKSPACE_READ_TOOLS,
  ...CHECKLIST_TOOLS,
  "text_file_create",
  "workspace_apply_operations",
  "workspace_apply_patch",
  "workspace_git_commit",
  "workspace_git_branch",
  "workspace_git_stash",
  "workspace_git_worktree",
  "workspace_run_command",
  "workspace_shell_exec",
  "workspace_shell_close",
  "workspace_start_service",
  "workspace_service_status",
  "workspace_stop_service",
];
const ARTIFACT_TOOLS = [
  "text_file_create",
  "presentation_create",
  "document_create",
  "spreadsheet_create",
  "pdf_create",
];
const SCHEDULE_TOOLS = [
  "system_clock_read",
  "schedule_create",
  "schedule_list",
  "schedule_update",
  "schedule_delete",
];
const MEMORY_TOOLS = [...MEMORY_CONVERSATION_TOOL_NAMES];

const CLOCK_PATTERN = /(?:\b(?:what(?:'s|\s+is)?\s+the\s+)?(?:current\s+)?(?:local\s+)?(?:time|date|day|timezone)(?:\s+is\s+it)?\b|\btime\s+now\b|(?:现在|当前|当地|本地)?(?:是)?(?:几|什么)点(?:钟)?|(?:现在|当前)时间|几点了|(?:今天|今日|现在|当前|此刻)(?:是)?(?:几号|星期几|周几|礼拜几)|(?:当前|本地|当地)?(?:日期|时区))/iu;
const CLOCK_FALSE_POSITIVE_PATTERN = /(?:time\s+(?:limit|budget|complexity)|时间(?:限制|预算|复杂度))/iu;
const CURRENT_FACT_PATTERN = /(?:\b(?:current|currently|latest|today(?:'s)?|tonight|now|live|real[-\s]?time|up[-\s]?to[-\s]?date|look\s+up|search\s+(?:the\s+)?web|find\s+online)\b|(?:今天|今日|当前|现在|最新|实时|查一下|查询一下|搜索一下|网上查|联网查))/iu;
const WEB_FACT_DOMAIN_PATTERN = /(?:\b(?:weather|forecast|temperature|exchange\s+rate|currency|price|stock|market|news|score|schedule|flight|traffic|availability|release|version|rate|ranking)\b|天气|预报|气温|汇率|币价|价格|股价|行情|新闻|比分|赛程|航班|路况|库存|可用性|发布|版本|利率|排名)/iu;
const EXPLICIT_WEB_PATTERN = /(?:\b(?:web|online|internet|website|source\s+(?:url|link)|online\s+source)\b|网页|网站|联网|互联网|来源链接|网上(?:找|查|搜))/iu;
const WRITE_OR_COMMAND_PATTERN = /(?:\b(?:create|generate|write|edit|modify|update|delete|move|rename|refactor|implement|fix|build|install|run|test|format|lint|compile|save|export)\b|创建|生成|新建|写入|写到|保存到|修改|编辑|更新|删除|移动|重命名|重构|实现|修复|开发|构建|安装|运行|执行|测试|格式化|编译|导出)/iu;
// A file extension starts with a letter: "glm-5.2" or "v1.4" is a version, not a file.
const WORKSPACE_TARGET_PATTERN = /(?:\b(?:file|folder|directory|repo|repository|workspace|code|source|project|page|component|test|build|command)\b|\.[A-Za-z]\w{0,11}\b|文件|目录|仓库|工作区|代码|源码|项目|页面|组件|测试|构建|命令|登录页)/iu;
const NEGATED_FILE_OPERATION_PATTERN = /(?:不要|别|无需|不需要|不得|禁止|勿|不)\s*(?:创建|生成|写入|保存|导出|修改|编辑|运行|执行)?\s*(?:任何|一个|一份|新的?)?\s*(?:文件|文档|file|document|artifact)|(?:do\s+not|don't|never|without|avoid|no\s+need\s+to)\s+(?:create|generate|write|save|export|edit|run|execute)?\s*(?:a|any|new)?\s*(?:file|document|artifact)/iu;
const WORKSPACE_READ_PATTERN = /(?:\b(?:read|inspect|search|find|list|review|explain|summari[sz]e|analy[sz]e)\b|读取|查看|检查|搜索|查找|列出|评审|解释|总结|分析)/iu;
const CODE_REVIEW_PATTERN = /^(?:please\s+|can you\s+)?(?:code review|review (?:the )?(?:changes|patch|diff)|look over (?:this|the) patch)\b|^(?:(?:请(?:帮我)?|帮我|麻烦你)\s*)?(?:代码审查|审查代码|(?:审一下|过一遍|看一遍)[^。！？\n]{0,20}(?:提交|改动|补丁))/iu;
const PRINTABLE_ARTIFACT_PATTERN = /^(?:(?:请(?:帮我)?|帮我|麻烦你)\s*)?(?:整理|做成|排成)[^。！？\n]{0,36}(?:可打印|打印版)|^(?:please\s+|can you\s+)?(?:prepare|turn it into|make)\b[^.!?\n]{0,36}\b(?:print-ready|printable)\b/iu;
const ARTIFACT_PATTERN = /(?:\b(?:pptx?|presentation|slides?|docx?|document|xlsx?|spreadsheet|pdf)\b|演示文稿|幻灯片|文档|表格|电子表格)/iu;
const SCHEDULE_PATTERN = /(?:\b(?:reminders?|remind\s+me|recurring\s+tasks?|cron(?:\s+jobs?)?|scheduled\s+tasks?|my\s+schedules?)\b|定时任务|计划任务|日程提醒|提醒我|创建日程|查看日程|修改日程|删除日程|每隔.+(?:提醒|执行)|每天.+(?:提醒|执行)|每周.+(?:提醒|执行)|每月.+(?:提醒|执行))/iu;
const MEMORY_PATTERN = /(?:\b(?:memory|recall|remember\s+(?:that|this|my|for\s+future)|forget\s+(?:the\s+)?(?:saved\s+)?memory)\b|记住|记忆|忘记(?:这条|这个)?记忆|回忆|想起)/iu;

export function hasAffirmativeConversationWriteRequest(message: string): boolean {
  return [...message.matchAll(new RegExp(WRITE_OR_COMMAND_PATTERN.source, "giu"))].some((match) =>
    // web_fetch's format option selects a representation; it is not a file edit.
    !(match[0].toLowerCase() === "format" && /\bweb_fetch\b/iu.test(message) &&
      /^\s*["']?\s*[:=]\s*["']?(?:text|html)\b/iu.test(message.slice(match.index + match[0].length))) &&
    // Reporting an installation command is a read request. An actual execute,
    // edit or later install verb still independently grants its normal scope.
    !(/^(?:install|run|test|安装|运行|测试)$/iu.test(match[0]) &&
      /^\s*(?:commands?\b|instructions?\b|steps?\b|命令|步骤|方式|方法|说明|指南)/iu.test(message.slice(match.index + match[0].length)) &&
      /(?:列出|说明|介绍|解释|查看|读取|给出|\b(?:list|describe|explain|read|show)\b)/iu.test(message.slice(0, match.index))) &&
    !/(?:不要|无需|不需要|不得|禁止|别|勿|不|\bdo\s+not|\bdon't|\bnever|\bwithout|\bavoid|\bno\s+need\s+to)\s*$/iu
      .test(message.slice(Math.max(0, match.index - 32), match.index)),
  );
}

function intersectWithCallerCeiling(
  toolNames: string[],
  ceiling: Iterable<string> | undefined,
): string[] {
  if (!ceiling) return [...toolNames];
  const allowed = new Set(ceiling);
  return toolNames.filter((toolName) => allowed.has(toolName));
}

function narrowedProjection(
  input: ConversationCapabilityProjectionInput,
  projection: Omit<ConversationCapabilityProjection, "allowed_tool_names"> & { tool_names: string[] },
): ConversationCapabilityProjection {
  const { tool_names, ...rest } = projection;
  return {
    ...rest,
    allowed_tool_names: intersectWithCallerCeiling(tool_names, input.callerAllowedToolNames),
  };
}

function generalProjection(
  profile: "general_direct" | "orchestration",
  reason: string,
  input?: ConversationCapabilityProjectionInput,
): ConversationCapabilityProjection {
  return {
    profile,
    confidence: profile === "orchestration" ? "high" : "low",
    allowed_tool_names: profile === "general_direct" && input
      ? intersectWithCallerCeiling(
          input.isCheckpointResume || input.hasUnfinishedToolChain ? [...STABLE_DIRECT_TOOL_NAMES] : [...DISCOVERY_DIRECT_TOOL_NAMES],
          input.callerAllowedToolNames,
        )
      : null,
    finalization_mode: "agent_loop",
    reason,
  };
}

function webProjection(input: ConversationCapabilityProjectionInput): ConversationCapabilityProjection {
  return narrowedProjection(input, {
    profile: "web_lookup", confidence: "high", tool_names: WEB_TOOLS,
    finalization_mode: "agent_loop",
    reason: "Web lookup narrows initial capabilities; the model retains the normal Agent loop and explicit execution budget.",
  });
}

export function projectConversationCapabilities(
  input: ConversationCapabilityProjectionInput,
): ConversationCapabilityProjection {
  const message = input.message.replace(/\s+/gu, " ").trim();
  // Long pasted source material can contain incidental words such as
  // "document", "export", or "convert". Route capability projection from
  // the request lead so body text cannot unlock artifact or workspace tools.
  const intentMessage = message.length > 2_000 ? message.slice(0, 320) : message;
  const orchestration = input.requiresDag || input.mode !== "direct";
  if (orchestration) {
    if (input.mode !== "delegated" && !input.isCheckpointResume && !input.hasUnfinishedToolChain) {
      return narrowedProjection(input, {
        profile: "orchestration",
        confidence: "high",
        tool_names: [...ORCHESTRATION_CORE_TOOL_NAMES],
        finalization_mode: "agent_loop",
        reason: "The Main Agent retains orchestration tools and discovers other authorized capabilities on demand.",
      });
    }
    return generalProjection("orchestration", "The request or resolved route requires orchestration capabilities.", input);
  }
  const orchestrationInspection = new RegExp(`\\b(?:${ORCHESTRATION_READ_TOOL_NAMES.join("|")})\\b`, "iu").test(intentMessage) ||
    /(?:\b(?:read|inspect|list|check|show|review)\b|读取|查看|检查|列出|展示)[\s\S]{0,80}(?:\b(?:dag|sub[ -]?agents?)\b|子\s*Agent|子代理|子任务)|(?:\b(?:dag|sub[ -]?agents?)\b|子\s*Agent|子代理|子任务)[\s\S]{0,80}(?:\b(?:status|results?|output|context|routes?)\b|状态|结果|输出|上下文|路由)/iu.test(intentMessage);
  if (orchestrationInspection) {
    return narrowedProjection(input, {
      profile: "general_direct",
      confidence: "high",
      tool_names: [...DISCOVERY_DIRECT_TOOL_NAMES, ...ORCHESTRATION_READ_TOOL_NAMES],
      finalization_mode: "agent_loop",
      reason: "Inspecting existing Agent work retains scoped read tools without granting dispatch or mutation capabilities.",
    });
  }
  if (
    input.hasAttachments ||
    input.hasConfirmedDag
  ) {
    const projection = generalProjection(
      "general_direct",
      "Persisted attachments or confirmed DAG state requires the general path.",
    );
    return { ...projection, allowed_tool_names: input.callerAllowedToolNames ? [...input.callerAllowedToolNames] : null };
  }
  if (input.isCheckpointResume || input.hasUnfinishedToolChain) {
    return generalProjection(
      "general_direct",
      "Recovery keeps the stable direct core and restores authorized discoveries from persisted tool evidence.",
      input,
    );
  }

  if (input.deferredSchedule) {
    return narrowedProjection(input, {
      profile: "schedule_operation",
      confidence: "high",
      tool_names: SCHEDULE_TOOLS,
      finalization_mode: "agent_loop",
      reason: "The request defers its work to a later time, so this Turn creates the schedule.",
    });
  }

  if (/(?:\bdesktop_cleanup_(?:scan|execute)\b|\bcleanup_[a-f0-9-]{36}\b|\b[A-Za-z]:[\\/]|(?:本机|电脑|系统盘|[A-Za-z]盘).{0,48}(?:存储|磁盘|空间|垃圾|临时|清理|删除)|\b(?:host|windows|local)\s+(?:disk|storage|cleanup|temporary)\b)/iu.test(intentMessage)) {
    return generalProjection("general_direct", "Host filesystem requests require discovery of scoped Desktop capabilities, not an assumed conversation Workspace binding.", input);
  }

  if (isConversationWebCapabilityQuestion(intentMessage)) {
    return generalProjection("general_direct", "The user asks about this conversation's Web capabilities; answer from trusted runtime configuration without requiring fresh Web evidence.", input);
  }

  const explicitWebIntent = intentMessage.split(/[，,。!?！？;；]|\b(?:but|however)\b|但是|但|不过|然而/iu)
    .some((clause) => !prefersOfflineWebEvidence(clause) &&
      (EXPLICIT_WEB_PATTERN.test(clause) || /\bweb_(?:fetch|search)\b|https?:\/\//iu.test(clause)));
  const webIntent = explicitWebIntent || (
    !prefersOfflineWebEvidence(intentMessage) &&
    CURRENT_FACT_PATTERN.test(intentMessage) && WEB_FACT_DOMAIN_PATTERN.test(intentMessage)
  );
  const routingMessage = NEGATED_FILE_OPERATION_PATTERN.test(intentMessage)
    ? intentMessage.replace(NEGATED_FILE_OPERATION_PATTERN, " ")
    : intentMessage;
  const workspaceTarget = WORKSPACE_TARGET_PATTERN.test(routingMessage.replace(/https?:\/\/[^\s，,。!?！？;；]+/giu, ""));
  const writeRequested = hasAffirmativeConversationWriteRequest(intentMessage);
  const workspaceChange = writeRequested && workspaceTarget;

  if (!webIntent && !writeRequested && PRINTABLE_ARTIFACT_PATTERN.test(routingMessage)) {
    return narrowedProjection(input, {
      profile: "artifact_generation", confidence: "high",
      tool_names: ["workspace_list", "workspace_read_text", "pdf_create"],
      finalization_mode: "agent_loop", reason: "The request asks for a printable deliverable.",
    });
  }

  if (workspaceChange) {
    return narrowedProjection(input, {
      profile: "workspace_change",
      confidence: "high",
      tool_names: webIntent ? [...WORKSPACE_CHANGE_TOOLS, ...WEB_TOOLS] : WORKSPACE_CHANGE_TOOLS,
      finalization_mode: "agent_loop",
      reason: webIntent
        ? "The request combines current external evidence with a workspace mutation or command."
        : "The request explicitly asks to modify workspace content or run a command.",
    });
  }

  if (ARTIFACT_PATTERN.test(routingMessage) && writeRequested) {
    return narrowedProjection(input, {
      profile: "artifact_generation",
      confidence: "high",
      tool_names: webIntent
        ? [...WORKSPACE_READ_TOOLS, ...ARTIFACT_TOOLS, ...WEB_TOOLS, ...CHECKLIST_TOOLS]
        : [...WORKSPACE_READ_TOOLS, ...ARTIFACT_TOOLS, ...CHECKLIST_TOOLS],
      finalization_mode: "agent_loop",
      reason: "The request explicitly asks for a supported generated artifact.",
    });
  }

  if (SCHEDULE_PATTERN.test(intentMessage)) {
    return narrowedProjection(input, {
      profile: "schedule_operation",
      confidence: "high",
      tool_names: SCHEDULE_TOOLS,
      finalization_mode: "agent_loop",
      reason: "The request explicitly asks to inspect or change a schedule or reminder.",
    });
  }

  // Opting out of capture is a constraint on another task, not a request to manage saved Memory.
  const memoryIntent = intentMessage
    .replace(/(?:不要|不需要|无需|禁止|别|不)\s*(?:(?:写入|存入|保存到?|记录到?|从|根据|依据|基于|依赖|凭|使用|引用|调用|参考)\s*)?(?:已有|已保存的?|长期)?\s*记忆/giu, " ")
    .replace(/\b(?:do not|don't|never|without)\s+(?:save|store|record|write|use|rely|answer|fill|infer|recall)\b[^.!?;,\n]{0,50}\bmemory\b/giu, " ");
  if (MEMORY_PATTERN.test(memoryIntent)) {
    return narrowedProjection(input, {
      profile: "memory_operation",
      confidence: "high",
      tool_names: MEMORY_TOOLS,
      finalization_mode: "agent_loop",
      reason: "The request explicitly asks for durable memory or historical recall.",
    });
  }

  if (explicitWebIntent && webIntent) {
    return webProjection(input);
  }

  if (!writeRequested && CODE_REVIEW_PATTERN.test(routingMessage)) {
    return narrowedProjection(input, {
      profile: "workspace_read", confidence: "high",
      tool_names: ["workspace_list", "workspace_read_text"],
      finalization_mode: "agent_loop", reason: "The request asks for a read-only review of code changes.",
    });
  }

  if (workspaceTarget && WORKSPACE_READ_PATTERN.test(routingMessage)) {
    return narrowedProjection(input, {
      profile: "workspace_read",
      confidence: "high",
      tool_names: WORKSPACE_READ_TOOLS,
      finalization_mode: "agent_loop",
      reason: "The request is a high-confidence read-only workspace task.",
    });
  }

  if (CLOCK_PATTERN.test(intentMessage) && !CLOCK_FALSE_POSITIVE_PATTERN.test(intentMessage)) {
    if (/\b(?:explain|summari[sz]e|compare|project|analysis|report|review|calculate)\b|解释|总结|汇总|比较|项目|分析|报告|限制|代号/iu.test(intentMessage)) {
      return narrowedProjection(input, { profile: "general_direct", confidence: "high",
        tool_names: [...new Set([...DISCOVERY_DIRECT_TOOL_NAMES, ...CLOCK_TOOLS])], finalization_mode: "agent_loop",
        reason: "The request combines clock evidence with another answer; keep the Agent loop and the authorized clock tool." });
    }
    return narrowedProjection(input, {
      profile: "clock_lookup",
      confidence: "high",
      tool_names: CLOCK_TOOLS,
      max_tool_rounds: 1,
      max_tool_calls: 1,
      finalization_mode: "deterministic",
      reason: "The request can be answered from the trusted host clock.",
    });
  }

  if (webIntent) {
    return webProjection(input);
  }

  return generalProjection("general_direct", "The request starts with capability discovery; authorized tool schemas load on demand without changing the execution contract.", input);
}

export function projectConversationCompletionContext(
  input: ConversationCapabilityProjectionInput,
): ConversationCompletionContext {
  const sourceUserRequest = input.message.trim();
  return {
    schema_version: 1,
    source_user_request: sourceUserRequest,
    capability_projection: projectConversationCapabilities({ ...input, message: sourceUserRequest }),
  };
}
