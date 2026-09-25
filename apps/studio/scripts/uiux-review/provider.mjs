// Deterministic OpenAI-compatible provider with realistic content for the UI/UX
// review. Scenarios are keyed on phrases in the latest user message / node objective.
import { randomUUID } from "node:crypto";
import http from "node:http";

const port = Number(process.env.REVIEW_PROVIDER_PORT || 4741);
const model = "review-model-1";
const log = (...args) => process.stdout.write(`${new Date().toISOString()} ${args.join(" ")}\n`);

const text = (value) => typeof value === "string" ? value
  : Array.isArray(value) ? value.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("\n") : "";
const messages = (request) => (Array.isArray(request.messages) ? request.messages : []).filter((m) => m && typeof m === "object");
const latestUser = (request) => text([...messages(request)].reverse().find((m) => m.role === "user")?.content);
const toolNames = (request) => (Array.isArray(request.tools) ? request.tools : []).map((t) => t?.function?.name || t?.name || "").filter(Boolean);
const hasToolResult = (request, id) => messages(request).some((m) => m.role === "tool" && m.tool_call_id === id);

const PLAN = {
  title: "三家 AI 办公助手定价对比与定价建议",
  objective: "调研 Notion AI、飞书智能伙伴、钉钉 AI 助理的定价与打包方式，整理成对比表，并给出 Runwise 的定价建议。",
  idempotency_key: "pricing-compare-v1",
  initial_state: {},
  nodes: [
    { node_id: "research_notion_feishu", name: "调研 Notion AI 与飞书", kind: "agent_task",
      objective: "【调研A】整理 Notion AI 与飞书智能伙伴的定价档位、计费单位和附加限制。", agent_id: "researcher", role: "worker",
      depends_on: [], allowed_tools: [], autonomy_mode: "autopilot", max_tool_rounds: 2, max_runtime_seconds: 300, reviewer_node_id: "review", evidence_mode: "simulated" },
    { node_id: "research_dingtalk", name: "调研钉钉 AI 助理", kind: "agent_task",
      objective: "【调研B】整理钉钉 AI 助理的定价档位、计费单位和附加限制。", agent_id: "researcher", role: "worker",
      depends_on: [], allowed_tools: [], autonomy_mode: "autopilot", max_tool_rounds: 2, max_runtime_seconds: 300, reviewer_node_id: "review", evidence_mode: "simulated" },
    { node_id: "compare_and_recommend", name: "对比表与定价建议", kind: "agent_task",
      objective: "【汇总】把两份调研合成一张对比表，并给出 Runwise 的三档定价建议与理由。", agent_id: "writer", role: "worker",
      depends_on: ["research_notion_feishu", "research_dingtalk"], allowed_tools: [], autonomy_mode: "autopilot", max_tool_rounds: 2, max_runtime_seconds: 300, reviewer_node_id: "review", evidence_mode: "simulated" },
    { node_id: "review", name: "审核结论", kind: "reviewer",
      objective: "【审核】检查对比表是否覆盖三家、假设是否标注、建议是否有依据。", agent_id: "reviewer", role: "reviewer",
      depends_on: ["compare_and_recommend"], allowed_tools: [], autonomy_mode: "autopilot", max_tool_rounds: 2, max_runtime_seconds: 300, evidence_mode: "simulated" },
    { node_id: "end", name: "完成", kind: "end", objective: "交付对比表与建议。", depends_on: ["review"] },
  ],
  edges: [
    { edge_id: "e1", from_node_id: "research_notion_feishu", from_port: "success", to_node_id: "compare_and_recommend", to_port: "input" },
    { edge_id: "e2", from_node_id: "research_dingtalk", from_port: "success", to_node_id: "compare_and_recommend", to_port: "input" },
    { edge_id: "e3", from_node_id: "compare_and_recommend", from_port: "success", to_node_id: "review", to_port: "input" },
    { edge_id: "e4", from_node_id: "review", from_port: "success", to_node_id: "end", to_port: "input" },
  ],
  policy: { max_parallel_nodes: 2, max_total_agent_runs: 10, require_reviewer: true },
};

const FAIL_PLAN = {
  ...PLAN,
  title: "从离线数据源拉取上季度销售数据并出报表",
  objective: "从 CRM 导出上季度销售数据，生成按区域的报表。",
  idempotency_key: "sales-report-v1",
  nodes: [
    { node_id: "pull_crm", name: "拉取 CRM 数据", kind: "agent_task", objective: "【拉取CRM】从 CRM 导出上季度销售明细。", agent_id: "researcher", role: "worker",
      depends_on: [], allowed_tools: [], autonomy_mode: "autopilot", max_tool_rounds: 2, max_runtime_seconds: 300, evidence_mode: "simulated" },
    { node_id: "build_report", name: "生成区域报表", kind: "agent_task", objective: "【区域报表】按区域汇总销售额与环比。", agent_id: "writer", role: "worker",
      depends_on: ["pull_crm"], allowed_tools: [], autonomy_mode: "autopilot", max_tool_rounds: 2, max_runtime_seconds: 300, evidence_mode: "simulated" },
    { node_id: "end", name: "完成", kind: "end", objective: "交付报表。", depends_on: ["build_report"] },
  ],
  edges: [
    { edge_id: "f1", from_node_id: "pull_crm", from_port: "success", to_node_id: "build_report", to_port: "input" },
    { edge_id: "f2", from_node_id: "build_report", from_port: "success", to_node_id: "end", to_port: "input" },
  ],
  policy: { max_parallel_nodes: 1, max_total_agent_runs: 8, require_reviewer: false },
};

// How many times the CRM step answers 503 before it works. Unset means it never
// works (the lasting-outage scenario); UIUX_CRM_FAILURES=1 is a one-off blip.
const crmFailureBudget = process.env.UIUX_CRM_FAILURES === undefined ? Infinity : Number(process.env.UIUX_CRM_FAILURES);
let crmFailures = 0;

const NODE_RESULTS = {
  "【调研A】": "## Notion AI 与飞书智能伙伴（模拟调研）\n\n> 以下为情景分析，价格需上线前核实。\n\n| 产品 | 档位 | 计费单位 | 备注 |\n|---|---|---|---|\n| Notion AI | Plus 附加包 | 每成员每月 | 需先购买 Notion 付费席位 |\n| 飞书智能伙伴 | 企业版内含 | 按租户 | 高级模型调用有月度额度 |\n\n**待核实：** 两家 2026 年是否调整了海外与国内的价差。",
  "【调研B】": "## 钉钉 AI 助理（模拟调研）\n\n> 情景分析，未经实时核实。\n\n- 基础能力随专业版提供，按组织计费；\n- 高级智能体按调用次数加购；\n- 教育与政务有单独折扣。\n\n**待核实：** 调用次数的计量口径。",
  "【汇总】": "## 对比结论\n\n| 维度 | Notion AI | 飞书 | 钉钉 |\n|---|---|---|---|\n| 计费 | 每席位 | 按租户 | 按组织 + 调用 |\n| 门槛 | 需付费席位 | 企业版 | 专业版 |\n\n## Runwise 定价建议\n\n1. **Starter**：每席位每月 ¥39，含基础助手；\n2. **Team**：每席位每月 ¥89，含工作流与审批；\n3. **Enterprise**：按年签约，调用量阶梯计价。\n\n理由：对齐飞书的租户门槛，同时保留 Notion 式的按席位弹性。",
  "【拉取CRM】": null, // provider error until crmFailureBudget is spent
  "【区域报表】": "## 上季度区域销售（模拟数据）\n\n| 区域 | 销售额 | 环比 |\n|---|---|---|\n| 华东 | ¥4.2M | +8% |\n| 华南 | ¥3.1M | +3% |\n| 华北 | ¥2.6M | -2% |\n\n**说明：** 数据为演示用模拟值。",
};

const reviewAttempts = new Map();

// A direct task the Main Agent breaks into a checklist and works through step
// by step. UIUX_STEP_DELAY_MS pauses between steps so screenshots can catch
// the progress float mid-way.
const CHECKLIST_STEPS = ["梳理 3.2 版的全部改动", "按用户价值分组", "写成一页中文发布说明"];
const stepDelayMs = Number(process.env.UIUX_STEP_DELAY_MS || 0);
function checklistReply(request) {
  const round = [1, 2, 3, 4].find((index) => !hasToolResult(request, `checklist_${index}`));
  if (!round) {
    return { kind: "text", content: "## Runwise 3.2 发布说明\n\n**更好协作**\n\n- 任务页的进度改为悬浮显示，会话区更宽；\n- 主 Agent 会把任务拆成清单并逐项勾选。\n\n**更少打断**\n\n- 服务短暂中断时自动重试，恢复后可一键重试该步骤。\n\n**更清楚的状态**\n\n- 所有页面使用同一套任务状态说法。" };
  }
  const items = CHECKLIST_STEPS.map((title, index) => ({
    title,
    status: index < round - 1 ? "completed" : index === round - 1 ? "in_progress" : "pending",
  }));
  return { kind: "tool_call", name: "task_checklist_update", id: `checklist_${round}`, args: { items }, delayMs: round > 1 ? stepDelayMs : 0 };
}

function reply(request) {
  const tools = toolNames(request);
  const user = latestUser(request);
  const all = JSON.stringify(request);
  if (tools.includes("my_mate_connection_probe")) {
    return hasToolResult(request, "probe_1") ? { kind: "text", content: "Connection verified." }
      : { kind: "tool_call", name: "my_mate_connection_probe", id: "probe_1", args: {} };
  }
  if (all.includes("memory_extraction_v1:")) {
    return { kind: "text", content: JSON.stringify({ memories: [
      { operation: "create", scope_kind: "user", content: "用户偏好用表格对比方案，并给出明确建议。", kind: "preference", confidence: 0.92 },
      { operation: "create", scope_kind: "workspace", content: "Runwise 计划在第四季度发布团队版定价。", kind: "fact", confidence: 0.88 },
    ] }) };
  }
  if (user.toLowerCase().includes("return exactly one raw json object with: verdict")) {
    const key = user.includes("【审核】") ? "pricing" : "other";
    const attempt = (reviewAttempts.get(key) || 0) + 1;
    reviewAttempts.set(key, attempt);
    if (attempt === 1) {
      return { kind: "text", content: JSON.stringify({ verdict: "rejected",
        criteria: [{ name: "覆盖三家", passed: true, detail: "三家均已覆盖" }, { name: "假设标注", passed: false, detail: "对比表未标注哪些价格是假设" }],
        issues: ["对比表里的价格没有标注为模拟数据"], required_revisions: ["在对比表中注明哪些数值需要上线前核实"] }) };
    }
    return { kind: "text", content: JSON.stringify({ verdict: "accepted", summary: "对比表完整，假设已标注，建议有依据。",
      criteria: [{ name: "覆盖三家", passed: true, detail: "完整" }, { name: "假设标注", passed: true, detail: "已标注" }], issues: [], required_revisions: [] }) };
  }
  const markersPresent = Object.keys(NODE_RESULTS).filter((marker) => user.includes(marker));
  if (markersPresent.length >= 2) {
    return { kind: "text", content: markersPresent.includes("【汇总】")
      ? "工作流已完成，审核通过。结论如下：\n\n| 维度 | Notion AI | 飞书 | 钉钉 |\n|---|---|---|---|\n| 计费 | 每席位 | 按租户 | 按组织 + 调用 |\n| 门槛 | 需付费席位 | 企业版 | 专业版 |\n\n**建议 Runwise 团队版：每席位每月 ¥89**，含工作流与审批；Starter ¥39 起，Enterprise 按年签约。\n\n> 价格为模拟调研结果，上线前需要核实。审核第一轮指出对比表未标注假设，已修订。"
      : crmFailures > crmFailureBudget ? "区域销售报表已生成：华东增长最快（+8%），华北环比下降 2%，建议下季度优先排查华北渠道。" : "报表未能生成：CRM 数据源离线。" };
  }
  for (const [marker, result] of Object.entries(NODE_RESULTS)) {
    if (!user.includes(marker)) continue;
    if (marker === "【拉取CRM】") {
      crmFailures += 1;
      return crmFailures <= crmFailureBudget
        ? { kind: "error" }
        : { kind: "text", content: "## 上季度销售明细（模拟）\n\n已导出 1,284 条订单记录，覆盖华东、华南、华北三个区域。" };
    }
    return result === null ? { kind: "error" } : { kind: "text", content: result, delayMs: stepDelayMs };
  }
  if (/发布说明/u.test(user) && tools.includes("task_checklist_update")) return checklistReply(request);
  if (tools.includes("dag_propose")) {
    const plan = /竞品|定价/u.test(user) ? PLAN : /销售数据|CRM/u.test(user) ? FAIL_PLAN : null;
    if (plan) {
      const id = `call_${plan.idempotency_key.replace(/\W/gu, "_")}`;
      if (!hasToolResult(request, id)) return { kind: "tool_call", name: "dag_propose", id, args: plan };
      return { kind: "text", content: plan === PLAN
        ? "我把这件事拆成了 5 步：两路并行调研、汇总成对比表并给出建议、再由审核把关。确认计划后就开始执行。"
        : "计划已生成：先从 CRM 拉数据，再生成区域报表。确认后开始执行。" };
    }
  }
  if (/周报|邮件/u.test(user)) {
    return { kind: "text", content: "好的，这是给客户的本周进展邮件草稿：\n\n**主题：** Runwise 项目周报（第 38 周）\n\n您好，\n\n本周进展如下：\n\n1. **定价方案**：完成三家竞品的初步对比，下周二前给出建议稿；\n2. **试点门店**：两家门店已完成数据接入，第三家预计周五完成；\n3. **风险**：CRM 导出接口仍不稳定，已与对方技术确认修复时间。\n\n下周计划：确认定价建议、完成第三家门店接入。\n\n如有问题随时联系我。\n\n---\n需要我改成更正式的语气，或者加上数据图表吗？" };
  }
  if (/你好|hello|hi\b/iu.test(user)) return { kind: "text", content: "你好！我可以帮你做调研、写文档、整理数据，或者把一件复杂的事拆成几步并行完成。今天想先做什么？" };
  return { kind: "text", content: `收到。我先确认一下范围：\n\n- 你希望输出是**一页结论**还是**完整报告**？\n- 截止时间是什么时候？\n\n如果不确定，我会先按一页结论来做，再根据你的反馈展开。` };
}

function sse(response, chunks) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  let i = 0;
  const emit = () => {
    if (i < chunks.length) { response.write(`data: ${JSON.stringify(chunks[i++])}\n\n`); setTimeout(emit, 40); return; }
    response.end("data: [DONE]\n\n");
  };
  emit();
}
const chunk = (delta, finish = null) => ({ id: `rv_${randomUUID()}`, object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish }] });

http.createServer(async (request, response) => {
  const url = new URL(request.url || "/", `http://127.0.0.1:${port}`);
  if (request.method === "GET" && url.pathname === "/v1/models") {
    response.writeHead(200, { "content-type": "application/json" });
    return response.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
  }
  let raw = "";
  for await (const part of request) raw += part;
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch {}
  const r = reply(body);
  if (r.delayMs) await new Promise((resolve) => setTimeout(resolve, r.delayMs));
  log(url.pathname, body.stream ? "stream" : "json", r.kind, (r.name || r.content || "").toString().slice(0, 60).replace(/\n/gu, " "), "| user:", latestUser(body).slice(0, 50).replace(/\n/gu, " "), "| tools:", toolNames(body).join(","), "| lastTool:", text([...messages(body)].reverse().find((m) => m.role === "tool")?.content).slice(0, 600).replace(/\n/gu, " "));
  if (r.kind === "error") {
    response.writeHead(503, { "content-type": "application/json" });
    return response.end(JSON.stringify({ error: { message: "CRM data source is offline (upstream 503).", type: "server_error" } }));
  }
  if (body.stream === true) {
    if (r.kind === "tool_call") {
      return sse(response, [chunk({ tool_calls: [{ index: 0, id: r.id, type: "function", function: { name: r.name, arguments: JSON.stringify(r.args) } }] }, "tool_calls")]);
    }
    const pieces = r.content.match(/[\s\S]{1,24}/gu) || [""];
    return sse(response, [...pieces.map((p) => chunk({ content: p })), chunk({}, "stop")]);
  }
  response.writeHead(200, { "content-type": "application/json" });
  if (r.kind === "tool_call") {
    return response.end(JSON.stringify({ id: `rv_${randomUUID()}`, object: "chat.completion", model,
      choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [{ id: r.id, type: "function", function: { name: r.name, arguments: JSON.stringify(r.args) } }] }, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 900, completion_tokens: 120 } }));
  }
  return response.end(JSON.stringify({ id: `rv_${randomUUID()}`, object: "chat.completion", model,
    choices: [{ index: 0, message: { role: "assistant", content: r.content }, finish_reason: "stop" }], usage: { prompt_tokens: 900, completion_tokens: 240 } }));
}).listen(port, "127.0.0.1", () => log("review provider ready on", port));
