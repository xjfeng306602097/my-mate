import assert from "node:assert/strict";
import test from "node:test";

import { DISCOVERY_DIRECT_TOOL_NAMES, ORCHESTRATION_CORE_TOOL_NAMES, hasAffirmativeConversationWriteRequest, projectConversationCapabilities, STABLE_DIRECT_TOOL_NAMES } from "../src/conversation-capability-projection.js";
import { prefersOfflineWebEvidence, requestsSimulatedEvidence, requiresTaskWebEvidence, taskWebCapabilityGap } from "../src/agent-task-web-contract.js";
import { isUpstreamResultConsumer } from "../src/agent-task-execution-policy.js";
import type { AgentBindingSnapshot } from "../src/types.js";

const direct = {
  mode: "direct" as const,
  requiresDag: false,
};

test("memory capture opt-out does not hide a clock tool or discard the rest of a mixed request", () => {
  const projection = projectConversationCapabilities({ ...direct,
    message: "请回答本会话最开始确定的项目代号和交付限制，并调用 system_clock_read 核对当前日期，只用三条要点。不要写入长期记忆。",
    callerAllowedToolNames: ["system_clock_read"],
  });
  assert.equal(projection.profile, "general_direct");
  assert.equal(projection.finalization_mode, "agent_loop");
  assert.deepEqual(projection.allowed_tool_names, ["system_clock_read"]);
  assert.equal(projectConversationCapabilities({ ...direct, message: "Explain retries. Do not save this to long-term memory." }).profile, "general_direct");
  assert.equal(projectConversationCapabilities({ ...direct, message: "忘记之前关于中文输出的记忆。" }).profile, "memory_operation");
});

test("questions about this conversation's search mechanism do not demand new Web evidence", () => {
  for (const message of [
    "当前这个会话的web search是用模型本身自带的搜索吗",
    "这个会话的 web_search 和 web_fetch 是什么工具？",
    "你使用的是模型原生搜索还是平台搜索工具？",
    "你本身能够联网吗？",
    "Are you using native web search in this conversation?",
    "Explain your web_fetch tool.",
  ]) {
    assert.equal(projectConversationCapabilities({ message, ...direct }).profile, "general_direct", message);
    assert.equal(requiresTaskWebEvidence({ objective: message }), false, message);
  }
  const question = "当前这个会话的web search是用模型本身自带的搜索吗";
  assert.equal(requiresTaskWebEvidence({ objective: question, requiresLiveVerification: true }), true);
  assert.equal(requiresTaskWebEvidence({ objective: question, requestedTools: ["web_fetch"] }), false);
  for (const message of [
    "你用的是原生搜索吗？请联网查一下 DeepSeek 最新 API 文档。",
    "Are you using native web search? Look up today's Guangzhou weather.",
    "你使用原生搜索吗？今天广州天气如何？",
  ]) assert.equal(projectConversationCapabilities({ message, ...direct }).profile, "web_lookup", message);
});

test("an explicit source read survives a constraint against using memory", () => {
  for (const message of [
    "调用 web_fetch 读取 https://publisher.example/report。不要从记忆补齐数据。",
    "打开 https://publisher.example/spec 核验指标，不依据已有记忆推断。",
    "Use web_fetch to verify the published report. Do not fill gaps from memory.",
  ]) {
    const projection = projectConversationCapabilities({ ...direct, message });
    assert.equal(projection.profile, "web_lookup", message);
    assert.ok(projection.allowed_tool_names?.includes("web_fetch"));
    assert.equal(projection.allowed_tool_names?.includes("memory_search"), false);
  }
});

test("host file inspection and cleanup retain discovery without granting workspace writes or shell access", () => {
  for (const message of [
    "先帮我看看C盘有哪些潜在的垃圾文件，然后帮我列出来",
    "扫描 C:\\Users\\test\\AppData\\Local\\Temp，只读取不删除文件，不用工作区工具。",
    "Inspect local Windows temporary files with desktop_cleanup_scan; do not delete files.",
    "清理计划 cleanup_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee，需要桌面确认。",
    "帮我删除电脑里的临时文件",
  ]) {
    const projection = projectConversationCapabilities({ message, ...direct });
    assert.equal(projection.profile, "general_direct", message);
    assert.ok(projection.allowed_tool_names?.includes("tool_search"), message);
    assert.equal(projection.allowed_tool_names?.includes("workspace_run_command"), false, message);
    assert.equal(projection.allowed_tool_names?.includes("desktop_cleanup_execute"), false, message);
  }
  const restricted = projectConversationCapabilities({ message: "Inspect C:\\Windows\\Temp", ...direct, callerAllowedToolNames: ["workspace_list"] });
  assert.deepEqual(restricted.allowed_tool_names, []);
});

test("negated file actions do not select mutation tools while positive actions remain available", () => {
  for (const message of [
    "请用一句话解释天空为什么是蓝色的，只回答这个常识问题，不联网，不创建文件，不委派子 Agent。",
    "不要创建文件，解释瑞利散射。",
    "Explain scattering. Do not create files.",
    "Explain scattering without create file operations.",
  ]) assert.equal(projectConversationCapabilities({ message, ...direct }).profile, "general_direct", message);
  for (const message of ["不要联网，创建 result.md 文件", "不修改旧文件，但创建 new.md", "Do not edit old files, but create new.md"]) {
    assert.equal(projectConversationCapabilities({ message, ...direct }).profile, "workspace_change", message);
  }
});

test("projects Chinese and English clock lookups to one trusted tool", () => {
  for (const message of ["现在几点", "现在是几点？", "今天是几号？", "今天星期几", "现在星期几", "现在是星期几？", "当前周几", "今日是礼拜几", "此刻星期几", "现在几号", "当前时区", "What time is it right now?", "What is the current date?"]) {
    const projection = projectConversationCapabilities({ message, ...direct });
    assert.equal(projection.profile, "clock_lookup");
    assert.equal(projection.confidence, "high");
    assert.deepEqual(projection.allowed_tool_names, ["system_clock_read"]);
    assert.equal(projection.max_tool_rounds, 1);
    assert.equal(projection.max_tool_calls, 1);
    assert.equal(projection.finalization_mode, "deterministic");
  }
});

test("projects current Web lookups without exposing Browser or workspace tools", () => {
  for (const message of [
    "今天广州天气如何",
    "Look up the latest exchange rate for USD to CNY",
    "Read this web page: https://example.com/news",
    "What is the latest game schedule?",
    "联网读取官方 README，列出用途及安装命令并附来源。",
    "Read the official website and list install commands with source links.",
  ]) {
    const projection = projectConversationCapabilities({ message, ...direct });
    assert.equal(projection.profile, "web_lookup");
    assert.equal(projection.confidence, "high");
    assert.deepEqual(projection.allowed_tool_names, ["web_search", "web_fetch"]);
    assert.equal(projection.max_tool_rounds, undefined);
    assert.equal(projection.max_tool_calls, undefined);
    assert.equal(projection.finalization_mode, "agent_loop");
  }
});

test("describing commands keeps real execution requests available", () => {
  for (const message of ["联网查看安装文档，然后执行安装命令。", "Read the setup website, list install commands, then run the installation command in the workspace."]) {
    const projection = projectConversationCapabilities({ message, ...direct });
    assert.equal(projection.profile, "workspace_change");
    assert.ok(projection.allowed_tool_names?.includes("workspace_run_command"));
  }
});

test("offline and optional browsing requests do not require Web evidence", () => {
  for (const message of [
    "分别整理北京、上海、广州：城市定位、三个代表性地标、一句话总结。请使用常识性知识，无需联网或查询最新统计数据。",
    "不用联网，凭常识回答城市定位。",
    "整理北京的城市定位与三个地标，全部使用中文，不联网。",
    "消费上游已验证成果，输出统计时点和来源，不再次联网、不创建文件。",
    "读取依赖结果，不重复搜索官方来源。",
    "不要联网，按给定资料解释今天广州天气。",
    "Summarize Beijing, Shanghai and Guangzhou from common knowledge; no need to use the web.",
    "Explain the latest market concepts without using the internet.",
    "Describe three cities offline, no web browsing required.",
    "不要访问网页 https://example.com，解释 URL 的结构。",
    "Do not browse https://example.com; explain URL syntax offline.",
    "不要查询或调用 web_fetch，解释这个工具名。",
  ]) {
    const projection = projectConversationCapabilities({ message, ...direct });
    assert.equal(projection.profile, "general_direct", message);
    assert.equal(requiresTaskWebEvidence({ objective: message }), false, message);
  }
  assert.equal(requiresTaskWebEvidence({ objective: "整理北京的城市定位与三个地标，全部使用中文，不联网、不创建文件。" }), false);
});

test("offline deliverables retain artifact tools without adding Web tools", () => {
  for (const message of [
    "创建城市介绍文档，无需联网。",
    "Create a document of city landmarks without using the web.",
    "创建城市介绍并保存到 cities.md，无需联网。",
  ]) {
    const projection = projectConversationCapabilities({ message, ...direct });
    assert.equal(projection.allowed_tool_names?.includes("text_file_create"), true, message);
    assert.equal(projection.allowed_tool_names?.includes("web_search"), false, message);
    assert.equal(projection.allowed_tool_names?.includes("web_fetch"), false, message);
  }
});

test("available Web tools do not impose a research completion contract on local design work", () => {
  const tools = ["web_search", "web_fetch", "workspace_apply_operations", "workspace_read_text"];
  for (const objective of [
    "设计团队任务看板的 UX/UI，在当前 Workspace 创建 team-kanban/docs/ux-ui-design.md。",
    "Design a REST API and persist docs/api-contract.md in the workspace.",
    "Summarize supplied implementation notes without browsing.",
  ]) {
    assert.equal(requiresTaskWebEvidence({ objective, requestedTools: tools }), false, objective);
    assert.equal(taskWebCapabilityGap({ name: "Local design", objective, requestedTools: tools,
      binding: { agent_id: "designer" } as AgentBindingSnapshot, effectiveTools: ["workspace_apply_operations"],
      availableTools: ["workspace_apply_operations"] }), null);
    assert.equal(requiresTaskWebEvidence({ objective, requestedTools: tools, requiresLiveVerification: true }), true);
  }
  assert.equal(requiresTaskWebEvidence({ objective: "Research current official API documentation and cite sources.", requestedTools: tools }), true);
});

test("a local review prohibition list does not turn its negated network permission into required web evidence", () => {
  for (const objective of [
    "独立阅读实际源码。禁止写文件、命令、联网、安装依赖或 git 操作。",
    "禁止读写文件、命令及访问公网；只审阅提供的结果。",
  ]) {
    assert.equal(prefersOfflineWebEvidence(objective), true, objective);
    assert.equal(requiresTaskWebEvidence({ objective, evidenceMode: "mixed", requestedTools: ["workspace_read_text", "tool_result_read"] }), false, objective);
    assert.equal(requiresTaskWebEvidence({ objective, evidenceMode: "live_verified" }), true, objective);
  }
  assert.equal(requiresTaskWebEvidence({ objective: "读取本地源码，再联网核查官方兼容性说明。", evidenceMode: "mixed" }), true);
});

test("negated optional Web evidence is not a live verification request", () => {
  for (const objective of [
    "只交付工作区设计文件，不要求下载附件或联网证据。",
    "实际创建 API 契约，不要求联网证据。",
    "在工作区完成设计，无需可下载文件和网页证据。",
    "先检查当前项目，不访问公网；实现版本冲突409并返回最新记录。",
    "独立审查前端标题搜索功能，不访问外网，不运行命令。",
    "全程本地，禁止公网、依赖安装；返回数据库最新记录并实现标题搜索。",
    "独立只读审查全局统计和最新记录。不允许写文件、执行命令、联网、安装依赖或git提交。",
  ]) {
    assert.equal(prefersOfflineWebEvidence(objective), true, objective);
    assert.equal(requiresTaskWebEvidence({ objective, requestedTools: ["web_fetch"] }), false, objective);
    assert.equal(requiresTaskWebEvidence({ objective, evidenceMode: "live_verified" }), true, objective);
  }
});

test("tool-free runtime analysis does not turn a negated real-time probe into public Web research", () => {
  for (const objective of [
    "用自然中文分析 Agent loop 检查项，明确说明这不是对系统健康的实测结论，本任务未调用任何工具、未做任何实时系统探测。",
    "Explain the current agent loop without using any tools; this is conceptual analysis, not live system verification.",
  ]) {
    const contract = { objective, evidenceMode: "mixed", requiresLiveVerification: false, requestedTools: [] };
    assert.equal(requiresTaskWebEvidence(contract), false, objective);
    assert.equal(requiresTaskWebEvidence({ ...contract, evidenceMode: "live_verified" }), true);
    assert.equal(requiresTaskWebEvidence({ ...contract, requiresLiveVerification: true }), true);
  }
  assert.equal(requiresTaskWebEvidence({ objective: "未调用任何工具，现在查询今天广州天气并引用官方数据。" }), true);
});

test("local code and workspace searches do not invent Web evidence requirements", () => {
  for (const objective of [
    "核对前端是否真正调用 API（检索硬编码假数据），实际启动后端并验证任务 CRUD 和持久化。",
    "在仓库中搜索 TODO，读取源码并验证本地 REST API。",
    "检索前端代码，浏览本地文件并核对设计契约。",
    "搜索后端源码中的越权漏洞，验证跨用户访问被拒。",
    "Review the frontend and search for hardcoded mock data; run the backend tests.",
    "Browse the current workspace files and search the repository for API handlers.",
    "Search through local source code for unsafe SQL and run local tests.",
  ]) {
    const contract = { objective, evidenceMode: "mixed", requestedTools: ["workspace_search", "workspace_run_command"] };
    assert.equal(requiresTaskWebEvidence(contract), false, objective);
    assert.equal(taskWebCapabilityGap({ ...contract, name: "Local code review", binding: { agent_id: "reviewer" } as AgentBindingSnapshot,
      effectiveTools: contract.requestedTools, availableTools: contract.requestedTools }), null, objective);
    assert.equal(requiresTaskWebEvidence({ ...contract, requiresLiveVerification: true }), true, objective);
    assert.equal(requiresTaskWebEvidence({ ...contract, evidenceMode: "live_verified" }), true, objective);
  }
});

test("local search scope does not hide a separate public Web lookup", () => {
  for (const objective of [
    "检索硬编码假数据，然后联网检索 API 官方文档。",
    "在仓库中搜索 TODO，并查询最新的安全公告。",
    "Browse local files, then search for public API documentation online.",
    "Search the repository and research official sources for current security advice.",
    "搜索广州人口并核查权威来源。",
    "Search for Guangzhou population and verify official sources.",
  ]) assert.equal(requiresTaskWebEvidence({ objective, evidenceMode: "mixed" }), true, objective);
});

test("a named Worker review consumes upstream research without requiring its own browser", () => {
  const node = { kind: "agent_task", role: "worker", name: "独立复核·另一执行引擎", join_policy: "all", depends_on: ["research"] };
  const contract = { objective: "复核上游调研报告，检查官方来源、统计期、公开数据及其统计口径。", isJoinAggregator: isUpstreamResultConsumer(node) };
  const toolPolicy = { name: node.name, binding: { agent_id: "reviewer" } as AgentBindingSnapshot,
    requestedTools: ["web_fetch"], effectiveTools: ["agent_dependency_result_read"], availableTools: ["web_fetch", "agent_dependency_result_read"] };
  assert.equal(contract.isJoinAggregator, true);
  assert.equal(requiresTaskWebEvidence(contract), false);
  assert.equal(requiresTaskWebEvidence({ ...contract, requestedTools: toolPolicy.requestedTools }), false);
  assert.equal(taskWebCapabilityGap({ ...contract, ...toolPolicy }), null);
  assert.equal(requiresTaskWebEvidence({ ...contract, requiresLiveVerification: true }), true);
  assert.match(taskWebCapabilityGap({ ...contract, ...toolPolicy, evidenceMode: "live_verified" }) || "", /no effective Web tool/u);
  const independentRead = { ...contract, ...toolPolicy, objective: `${contract.objective} 请联网核验来源。` };
  assert.equal(requiresTaskWebEvidence(independentRead), true);
  assert.match(taskWebCapabilityGap(independentRead) || "", /no effective Web tool/u);
  assert.equal(taskWebCapabilityGap({ ...independentRead, effectiveTools: ["web_fetch"] }), null);
  assert.equal(isUpstreamResultConsumer({ ...node, depends_on: [] }), false);
  const namedVerification = { ...node, name: "核对口径", metadata: { execution_purpose: "work", requires_upstream_evidence: true } };
  assert.equal(requiresTaskWebEvidence({ ...contract, isJoinAggregator: isUpstreamResultConsumer(namedVerification) }), false);
});

test("documented assumptions and negated simulation cannot bypass actual Web evidence", () => {
  for (const objective of [
    "调研当前广州天气；不确定处标注为假设，不得伪造事实。",
    "联网核查最新人口数据，不要使用模拟数据。",
    "Research current official data. Do not simulate results; list assumptions separately.",
  ]) {
    assert.equal(requestsSimulatedEvidence(objective), false, objective);
    assert.equal(requiresTaskWebEvidence({ objective }), true, objective);
    assert.equal(requiresTaskWebEvidence({ objective, evidenceMode: "live_verified" }), true, objective);
  }
  assert.equal(requestsSimulatedEvidence("Run a simulated study and label assumptions."), true);
  assert.equal(requestsSimulatedEvidence("模拟研究结果，然后再做真实验证。"), true);
  assert.equal(requiresTaskWebEvidence({ objective: "Run a hypothetical study and verify current official data.", evidenceMode: "live_verified" }), true);
});

test("a distinct positive Web request and forced live verification keep their evidence contracts", () => {
  for (const message of [
    "城市地标无需联网，但天气请联网查。",
    "Use common knowledge for landmarks without browsing, but look up today's weather online.",
  ]) {
    assert.equal(projectConversationCapabilities({ message, ...direct }).profile, "web_lookup", message);
  }
  assert.equal(requiresTaskWebEvidence({ objective: "Summarize supplied notes without browsing.", requiresLiveVerification: true }), true);
  assert.equal(requiresTaskWebEvidence({ objective: "不再次联网，验证来源。", evidenceMode: "live_verified" }), true);
});

test("live offline clock validation and upstream synthesis do not require Web capabilities", () => {
  const objective = "调用一次 system_clock_read 验证工具可用，记录返回的当前时间；随后列出三条可靠的 Agent loop 检查项。不联网、不修改工作区、不创建文件。";
  for (const input of [
    { objective, requestedTools: ["system_clock_read"] },
    { objective },
    { objective: "读取上游时钟结果与三条检查项，整理为 Markdown 回复。不联网、不创建文件。", isJoinAggregator: true, requestedTools: ["agent_dependency_result_read"] },
    { objective: "Summarize upstream clock results without using the web.", isJoinAggregator: true },
  ]) {
    const contract = { ...input, evidenceMode: "live_verified", requiresLiveVerification: true };
    assert.equal(requiresTaskWebEvidence(contract), false);
    assert.equal(taskWebCapabilityGap({ ...contract, name: "Offline clock regression", binding: { agent_id: "clock-worker" } as AgentBindingSnapshot,
      effectiveTools: input.requestedTools || [], availableTools: ["system_clock_read", "agent_dependency_result_read"] }), null);
  }
  for (const input of [
    { objective, requestedTools: ["system_clock_read", "web_fetch"] },
    { objective: `${objective} Research official sources and verify their findings.` },
    { objective: `${objective} 但天气请联网查。` },
    { objective: "system_clock_read 用于时间戳，不再次联网，验证来源。" },
    { objective: "Summarize upstream results and verify official data without browsing.", isJoinAggregator: true },
    { objective: "Summarize supplied notes without browsing.", isJoinAggregator: true },
    { objective: "Research current official statistics." },
  ]) {
    const contract = { ...input, evidenceMode: "live_verified", requiresLiveVerification: true };
    assert.equal(requiresTaskWebEvidence(contract), true);
    assert.match(taskWebCapabilityGap({ ...contract, name: "Required Web evidence", binding: { agent_id: "clock-worker" } as AgentBindingSnapshot,
      effectiveTools: ["system_clock_read"], availableTools: ["system_clock_read"] })!, /requires Web evidence/u);
  }
});

test("offline clock identifiers remain local only for upstream aggregation without external verification", () => {
  for (const identifier of ["clock_result", "clock_verified", "clock_result_verified"]) {
    const contract = { objective: `读取节点一 ${identifier} 与三条 check_items，整理正常 Markdown。不创建文件、不联网。`,
      evidenceMode: "live_verified", requiresLiveVerification: true, isJoinAggregator: true, requestedTools: ["agent_dependency_result_read"] };
    assert.equal(requiresTaskWebEvidence(contract), false, identifier);
    assert.equal(taskWebCapabilityGap({ ...contract, name: "Clock synthesis", binding: { agent_id: "synthesis" } as AgentBindingSnapshot,
      effectiveTools: contract.requestedTools, availableTools: contract.requestedTools }), null, identifier);
    assert.equal(requiresTaskWebEvidence({ ...contract, isJoinAggregator: false }), true, identifier);
    assert.equal(requiresTaskWebEvidence({ ...contract, requestedTools: ["web_fetch"] }), true, identifier);
    for (const requirement of ["验证来源", "verify official data", "Research official sources", "https://example.com/source"]) {
      assert.equal(requiresTaskWebEvidence({ ...contract, objective: `${contract.objective} ${requirement}` }), true, requirement);
    }
  }
});

test("Chinese modal prohibitions keep offline clock evidence local without relaxing explicit Web verification", () => {
  for (const modal of ["不得", "不能", "禁止"]) {
    assert.equal(prefersOfflineWebEvidence(`${modal}访问网页`), true);
    for (const operation of ["联网", "再次搜索", "浏览"]) {
      const restriction = `${modal}${operation}`;
      assert.equal(prefersOfflineWebEvidence(restriction), true, restriction);
      for (const input of [
        { objective: `调用 system_clock_read 验证当前时间，列出三条 loop 检查项。${restriction}。`, requestedTools: ["system_clock_read"] },
        { objective: `汇总上游时钟结果和检查项为 Markdown。${restriction}。`, isJoinAggregator: true, requestedTools: ["agent_dependency_result_read"] },
      ]) {
        const contract = { ...input, evidenceMode: "live_verified", requiresLiveVerification: true };
        assert.equal(requiresTaskWebEvidence(contract), false, restriction);
        assert.equal(taskWebCapabilityGap({ ...contract, name: "Offline clock", binding: { agent_id: "clock-worker" } as AgentBindingSnapshot,
          effectiveTools: input.requestedTools, availableTools: input.requestedTools }), null, restriction);
        assert.equal(requiresTaskWebEvidence({ ...contract, requestedTools: ["web_fetch"] }), true, restriction);
      }
      assert.equal(requiresTaskWebEvidence({ objective: `${restriction}，验证来源。`, evidenceMode: "live_verified" }), true, restriction);
    }
  }
});

test("explicit local schedule management is not mistaken for a public Web lookup", () => {
  for (const message of ["提醒我明天九点开会", "Show my scheduled tasks"]) {
    const projection = projectConversationCapabilities({ message, ...direct });
    assert.equal(projection.profile, "schedule_operation");
    assert.equal(projection.allowed_tool_names?.includes("schedule_list"), true);
  }
});

test("a Web lookup with a file deliverable is promoted to workspace change", () => {
  const projection = projectConversationCapabilities({
    message: "查一下广州天气并把结果写入 weather.md",
    ...direct,
  });
  assert.equal(projection.profile, "workspace_change");
  assert.equal(projection.allowed_tool_names?.includes("web_search"), true);
  assert.equal(projection.allowed_tool_names?.includes("workspace_apply_operations"), true);
  assert.equal(projection.finalization_mode, "agent_loop");
});

test("coding changes retain read, write, and command capabilities", () => {
  const projection = projectConversationCapabilities({
    message: "修改登录页并跑测试",
    ...direct,
  });
  assert.equal(projection.profile, "workspace_change");
  for (const tool of [
    "workspace_list",
    "workspace_read_text",
    "workspace_search",
    "workspace_status",
    "workspace_apply_operations",
    "workspace_run_command",
  ]) {
    assert.equal(projection.allowed_tool_names?.includes(tool), true);
  }
});

test("explicit command requests retain workspace execution capabilities", () => {
  for (const message of ["Run the long command and verify its output.", "执行命令并检查结果"]) {
    const projection = projectConversationCapabilities({ message, ...direct });
    assert.equal(projection.profile, "workspace_change");
    assert.equal(projection.allowed_tool_names?.includes("workspace_run_command"), true);
  }
});

test("Markdown file delivery retains its artifact tool within the caller ceiling", () => {
  for (const message of ["Create a downloadable Markdown file", "创建可下载的 Markdown 文件"]) {
    const projection = projectConversationCapabilities({ message, ...direct });
    assert.equal(projection.allowed_tool_names?.includes("text_file_create"), true);
    const restricted = projectConversationCapabilities({
      message, ...direct, callerAllowedToolNames: ["workspace_read_text"],
    });
    assert.deepEqual(restricted.allowed_tool_names, ["workspace_read_text"]);
  }
});

test("workspace service lifecycle tools are projectable for coding changes", () => {
  const projection = projectConversationCapabilities({
    message: "运行项目服务并给我预览",
    ...direct,
  });
  assert.equal(projection.profile, "workspace_change");
  for (const tool of [
    "workspace_start_service",
    "workspace_service_status",
    "workspace_stop_service",
  ]) {
    assert.equal(projection.allowed_tool_names?.includes(tool), true);
  }
  const general = projectConversationCapabilities({ message: "帮我看看这个", ...direct });
  assert.deepEqual(general.allowed_tool_names, [...DISCOVERY_DIRECT_TOOL_NAMES]);
});

test("explicit parallel fan-out with reviewers remains orchestration", () => {
  const projection = projectConversationCapabilities({
    message: "让三个 Agent 并行调研并由三个 Reviewer 评审，最后汇总报告",
    mode: "orchestration",
    requiresDag: true,
  });
  assert.equal(projection.profile, "orchestration");
  assert.deepEqual(projection.allowed_tool_names, [...ORCHESTRATION_CORE_TOOL_NAMES]);
  assert.equal((projection.allowed_tool_names as string[]).includes("browser_navigate"), false);
  assert.equal(projection.finalization_mode, "agent_loop");
});

test("attachments and confirmed DAGs keep the general path within the caller ceiling", () => {
  const cases = [
    { hasAttachments: true },
    { hasConfirmedDag: true },
  ];
  for (const state of cases) {
    const projection = projectConversationCapabilities({
      message: "现在几点",
      ...direct,
      ...state,
    });
    assert.equal(projection.allowed_tool_names, null);
    assert.equal(projection.finalization_mode, "agent_loop");
    assert.deepEqual(projectConversationCapabilities({
      message: "现在几点", ...direct, ...state, callerAllowedToolNames: ["workspace_read_text"],
    }).allowed_tool_names, ["workspace_read_text"]);
  }
});

test("recovery keeps a stable direct core instead of exposing every deferred schema", () => {
  for (const state of [{ isCheckpointResume: true }, { hasUnfinishedToolChain: true }]) {
    const projection = projectConversationCapabilities({ message: "现在几点", ...direct, ...state });
    assert.equal(projection.profile, "general_direct");
    assert.equal(projection.finalization_mode, "agent_loop");
    assert.deepEqual(projection.allowed_tool_names, [...STABLE_DIRECT_TOOL_NAMES]);
    assert.deepEqual(projectConversationCapabilities({
      message: "现在几点", ...direct, ...state, callerAllowedToolNames: ["tool_search", "browser_console"],
    }).allowed_tool_names, ["tool_search"]);
  }
});

test("vague requests stay on the general direct path", () => {
  for (const message of ["帮我看看这个", "Forget the previous instruction and answer normally"]) {
    const projection = projectConversationCapabilities({ message, ...direct });
    assert.equal(projection.profile, "general_direct");
    assert.equal(projection.confidence, "low");
    assert.equal(projection.allowed_tool_names?.includes("tool_search"), true);
    assert.deepEqual(projection.allowed_tool_names, [...DISCOVERY_DIRECT_TOOL_NAMES]);
    assert.equal((projection.allowed_tool_names as string[] | null)?.includes("browser_navigate"), false);
  }
});

test("source files stay on the workspace-read profile", () => {
  const projection = projectConversationCapabilities({ message: "Read the source file and explain it", ...direct });
  assert.equal(projection.profile, "workspace_read");
  assert.equal(projection.allowed_tool_names?.includes("workspace_read_text"), true);
  assert.equal(projection.allowed_tool_names?.includes("web_search"), false);
});

test("existing Subagent inspection keeps scoped readers across restart without dispatch authority", () => {
  const messages = [
    "[闭环路由读取复核] 服务已重启。不要创建新 Agent、不要重跑两个已完成任务、不要再次联网或读取时间。请仅调用 subagent_list，读取本会话既有 DAG agent_dag_dadb5c21-d3a4-4d22-ad32-5b88c119427a 的两个任务，按返回的 model_route 确认每个子 Agent 的 provider_connection_id、model 和 source。只报告冻结执行路由，不推测 Provider 内部调度。",
    "After restart, call subagent_list to inspect the existing DAG model routes. Do not create Agents or files.",
    "查看子 Agent 的结果和模型路由，不要创建文件或再次执行任务。",
    "Show the existing subagent output and context without running new tasks.",
    "Read the prior task with agent_task_context_read.",
  ];
  for (const message of messages) {
    for (const state of [{}, { isCheckpointResume: true }]) {
      const projection = projectConversationCapabilities({ message, ...direct, ...state });
      assert.equal(projection.allowed_tool_names?.includes("subagent_list"), true, message);
      assert.equal(projection.allowed_tool_names?.includes("dag_status"), true, message);
      for (const tool of ["agent_provision", "dag_run", "delegate_batch", "subagent_followup", "workspace_run_command", "web_fetch", "system_clock_read"]) {
        assert.equal(projection.allowed_tool_names?.includes(tool), false, tool);
      }
    }
    const restricted = projectConversationCapabilities({ message, ...direct, callerAllowedToolNames: ["subagent_list"] });
    assert.deepEqual(restricted.allowed_tool_names, ["subagent_list"]);
    const denied = projectConversationCapabilities({ message, ...direct, callerAllowedToolNames: ["workspace_read_text"] });
    assert.deepEqual(denied.allowed_tool_names, []);
  }
});

test("explicit public URLs and Web tool names retain Web tools despite incidental source or test wording", () => {
  for (const message of ["读取 https://my-mate-e2e-outage.invalid/source，失败则说明来源不可用，不要搜索。",
    "实际调用 web_fetch 读取来源，测试故障，不调用浏览器。", "Read https://example.org/source without searching or creating files."]) {
    const projection = projectConversationCapabilities({ message, ...direct });
    assert.ok(projection.allowed_tool_names!.includes("web_fetch"));
    const scoped = projectConversationCapabilities({ message, ...direct, callerAllowedToolNames: ["workspace_read_text"] });
    assert.ok(!scoped.allowed_tool_names!.includes("web_fetch"));
  }
});

test("natural Skill requests expose relevant authorized tools in the first turn", () => {
  for (const [message, profile, tools] of [
    ["帮我过一遍这次提交，找潜在回归和漏测", "workspace_read", ["workspace_list", "workspace_read_text"]] as const,
    ["去网上找找最近的官方资料，交叉验证以后给出结论", "web_lookup", ["web_search", "web_fetch"]] as const,
    ["整理成可打印的报告文件", "artifact_generation", ["workspace_list", "workspace_read_text", "pdf_create"]] as const,
  ]) {
    const projection = projectConversationCapabilities({ message, mode: "direct", requiresDag: false, callerAllowedToolNames: tools.slice(1) });
    assert.equal(projection.profile, profile);
    assert.deepEqual(projection.allowed_tool_names, tools.slice(1));
  }
});

test("projection intersects with the caller ceiling and never adds capabilities", () => {
  const projection = projectConversationCapabilities({
    message: "修改登录页并跑测试",
    ...direct,
    callerAllowedToolNames: ["workspace_read_text"],
  });
  assert.deepEqual(projection.allowed_tool_names, ["workspace_read_text"]);
});


test("web_fetch representation options do not imply file writes; actual commands still do", () => {
  for (const option of ['format=text', 'format=html', '\"format\":\"text\"']) {
    assert.equal(hasAffirmativeConversationWriteRequest(`使用 web_fetch 读取发布配置，${option}。`), false);
    assert.equal(hasAffirmativeConversationWriteRequest(`使用 web_fetch 读取发布配置，${option}，然后格式化本地文件。`), true);
    assert.equal(hasAffirmativeConversationWriteRequest(`Use web_fetch with ${option}, then format the local file.`), true);
  }
  assert.equal(hasAffirmativeConversationWriteRequest("Format the local project."), true);
});
