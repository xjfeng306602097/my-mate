export type ConversationCapabilityProfile =
  | "clock_lookup"
  | "web_lookup"
  | "memory_operation"
  | "workspace_read"
  | "workspace_change"
  | "artifact_generation"
  | "schedule_operation"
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
  "workspace_status",
  "workspace_apply_operations",
  "workspace_run_command",
  "workspace_start_service",
  "workspace_service_status",
  "workspace_stop_service",
  "memory_search",
  "memory_remember",
  "memory_forget",
  "session_recall",
  "task_checklist_update",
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
  "workspace_status",
];
// The Main Agent's own step list; multi-step work keeps the user's view of progress current.
const CHECKLIST_TOOLS = ["task_checklist_update"];
const WORKSPACE_CHANGE_TOOLS = [
  ...WORKSPACE_READ_TOOLS,
  ...CHECKLIST_TOOLS,
  "workspace_apply_operations",
  "workspace_run_command",
  "workspace_start_service",
  "workspace_service_status",
  "workspace_stop_service",
];
const ARTIFACT_TOOLS = [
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
const MEMORY_TOOLS = ["memory_search", "memory_remember", "memory_forget", "session_recall"];

const CLOCK_PATTERN = /(?:\b(?:what(?:'s|\s+is)?\s+the\s+)?(?:current\s+)?(?:local\s+)?(?:time|date|day|timezone)(?:\s+is\s+it)?\b|\btime\s+now\b|(?:现在|当前|当地|本地)?(?:几|什么)点(?:钟)?|(?:现在|当前)时间|几点了|今天(?:几号|星期几|周几)|(?:当前|本地|当地)?(?:日期|时区))/iu;
const CLOCK_FALSE_POSITIVE_PATTERN = /(?:time\s+(?:limit|budget|complexity)|时间(?:限制|预算|复杂度))/iu;
const CURRENT_FACT_PATTERN = /(?:\b(?:current|currently|latest|today(?:'s)?|tonight|now|live|real[-\s]?time|up[-\s]?to[-\s]?date|look\s+up|search\s+(?:the\s+)?web|find\s+online)\b|(?:今天|今日|当前|现在|最新|实时|查一下|查询一下|搜索一下|网上查|联网查))/iu;
const WEB_FACT_DOMAIN_PATTERN = /(?:\b(?:weather|forecast|temperature|exchange\s+rate|currency|price|stock|market|news|score|schedule|flight|traffic|availability|release|version|rate|ranking)\b|天气|预报|气温|汇率|币价|价格|股价|行情|新闻|比分|赛程|航班|路况|库存|可用性|发布|版本|利率|排名)/iu;
const EXPLICIT_WEB_PATTERN = /(?:\b(?:web|online|internet|website|url|source\s+(?:url|link)|online\s+source)\b|网页|网站|联网|互联网|来源链接)/iu;
const WRITE_OR_COMMAND_PATTERN = /(?:\b(?:create|write|edit|modify|update|delete|move|rename|refactor|implement|fix|build|install|run|test|format|lint|compile|save|export)\b|创建|新建|写入|写到|保存到|修改|编辑|更新|删除|移动|重命名|重构|实现|修复|开发|构建|安装|运行|执行|测试|格式化|编译|导出)/iu;
// A file extension starts with a letter: "glm-5.2" or "v1.4" is a version, not a file.
const WORKSPACE_TARGET_PATTERN = /(?:\b(?:file|folder|directory|repo|repository|workspace|code|source|project|page|component|test|build)\b|\.[A-Za-z]\w{0,11}\b|文件|目录|仓库|工作区|代码|源码|项目|页面|组件|测试|构建|登录页)/iu;
const WORKSPACE_READ_PATTERN = /(?:\b(?:read|inspect|search|find|list|review|explain|summari[sz]e|analy[sz]e)\b|读取|查看|检查|搜索|查找|列出|评审|解释|总结|分析)/iu;
const ARTIFACT_PATTERN = /(?:\b(?:pptx?|presentation|slides?|docx?|document|xlsx?|spreadsheet|pdf)\b|演示文稿|幻灯片|文档|表格|电子表格)/iu;
const SCHEDULE_PATTERN = /(?:\b(?:reminders?|remind\s+me|recurring\s+tasks?|cron(?:\s+jobs?)?|scheduled\s+tasks?|my\s+schedules?)\b|定时任务|计划任务|日程提醒|提醒我|创建日程|查看日程|修改日程|删除日程|每隔.+(?:提醒|执行)|每天.+(?:提醒|执行)|每周.+(?:提醒|执行)|每月.+(?:提醒|执行))/iu;
const MEMORY_PATTERN = /(?:\b(?:memory|recall|remember\s+(?:that|this|my|for\s+future)|forget\s+(?:the\s+)?(?:saved\s+)?memory)\b|记住|记忆|忘记(?:这条|这个)?记忆|回忆|想起)/iu;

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
      ? intersectWithCallerCeiling([...STABLE_DIRECT_TOOL_NAMES], input.callerAllowedToolNames)
      : null,
    finalization_mode: "agent_loop",
    reason,
  };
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
    return generalProjection("orchestration", "The request or resolved route requires orchestration capabilities.", input);
  }
  if (
    input.hasAttachments ||
    input.hasConfirmedDag ||
    input.isCheckpointResume ||
    input.hasUnfinishedToolChain
  ) {
    return generalProjection(
      "general_direct",
      "Persisted attachments, DAG state, checkpoint state, or an unfinished tool chain requires the general path.",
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

  const explicitWebIntent = EXPLICIT_WEB_PATTERN.test(intentMessage);
  const webIntent = explicitWebIntent || (
    CURRENT_FACT_PATTERN.test(intentMessage) && WEB_FACT_DOMAIN_PATTERN.test(intentMessage)
  );
  const workspaceTarget = WORKSPACE_TARGET_PATTERN.test(intentMessage);
  const workspaceChange = WRITE_OR_COMMAND_PATTERN.test(intentMessage) && workspaceTarget;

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

  if (ARTIFACT_PATTERN.test(intentMessage) && WRITE_OR_COMMAND_PATTERN.test(intentMessage)) {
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

  if (MEMORY_PATTERN.test(intentMessage)) {
    return narrowedProjection(input, {
      profile: "memory_operation",
      confidence: "high",
      tool_names: MEMORY_TOOLS,
      finalization_mode: "agent_loop",
      reason: "The request explicitly asks for durable memory or historical recall.",
    });
  }

  if (explicitWebIntent && webIntent) {
    return narrowedProjection(input, {
      profile: "web_lookup",
      confidence: "high",
      tool_names: WEB_TOOLS,
      max_tool_rounds: 2,
      max_tool_calls: 3,
      finalization_mode: "lightweight",
      reason: "The request explicitly asks for bounded public Web evidence.",
    });
  }

  if (workspaceTarget && WORKSPACE_READ_PATTERN.test(intentMessage)) {
    return narrowedProjection(input, {
      profile: "workspace_read",
      confidence: "high",
      tool_names: WORKSPACE_READ_TOOLS,
      finalization_mode: "agent_loop",
      reason: "The request is a high-confidence read-only workspace task.",
    });
  }

  if (CLOCK_PATTERN.test(intentMessage) && !CLOCK_FALSE_POSITIVE_PATTERN.test(intentMessage)) {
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
    return narrowedProjection(input, {
      profile: "web_lookup",
      confidence: "high",
      tool_names: WEB_TOOLS,
      max_tool_rounds: 2,
      max_tool_calls: 3,
      finalization_mode: "lightweight",
      reason: "The request is a high-confidence current-fact lookup requiring bounded Web evidence.",
    });
  }

  return generalProjection("general_direct", "The request uses the stable direct core; long-tail capabilities remain locally discoverable.", input);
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
