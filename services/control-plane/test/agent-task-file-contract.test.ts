import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AgentTaskFileCapabilityError, effectiveAgentTaskTools, explicitContractArtifactFiles, explicitDagArtifactPaths, inferExplicitWorkspaceFileDeliverables, prepareAgentTaskFileContract, requiredTextDownloadExtension } from "../src/agent-task-file-contract.js";
import { detectConversationFileDeliverableIntent } from "../src/conversation-file-deliverable-intent.js";
import { addAgentDagTask, createAgentDag, listAgentDags } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { configureAgentDagExecutionHandler, configureSubagentProvider, executeConversationTool } from "../src/conversation-tools.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

test("artifact labels do not become exact file paths while explicit filenames remain exact", () => {
  assert.deepEqual(explicitContractArtifactFiles({ expected_artifacts: ["agent-report", "PDF report", "docs/report.md", "guide.xlsx", "src/README", "a\\report.txt"] }),
    ["docs/report.md", "guide.xlsx", "src/README", "a\\report.txt"]);
});

test("a binary export's download acceptance does not invent an additional Markdown file", () => {
  const output = { expected_artifacts: ["reconciliation.xlsx", "report.pdf"] };
  assert.equal(requiredTextDownloadExtension(output, ["两个文件真实生成且返回可下载链接"]), null);
  assert.equal(requiredTextDownloadExtension(output, ["Also generate a downloadable Markdown report."]), "md");
  assert.equal(requiredTextDownloadExtension({}, ["Generate a downloadable report file."]), "md");
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["Verify that the worker creates report.pdf."], true), []);
});

test("literal download values in content tables do not require a file-producing content node", () => {
  const { main, reader } = fixture();
  const objective = "只产出一段中文 PDF 正文内容字符串，不创建任何文件。\n表格（表头为验收项 | 要求）两行数据：中文 | 可读；文件 | 可下载。";
  const acceptanceCriteria = ["content 含表头验收项及两行数据：中文/可读 与 文件/可下载。"];
  const output = { properties: { content: { type: "string" } }, required: ["content"], deliverable_labels: ["中文PDF内容文本"] };
  for (const instruction of [objective, ...acceptanceCriteria, "文件 | 可下载", "文件 / 可下载", "Files | Downloadable",
    "表格：两列，表头「验收项」「要求」；第一行「中文」「可读」；第二行「文件」「可下载」。",
    "content 中包含表头「验收项/要求」以及两行数据「中文/可读」「文件/可下载」",
    "文件/可下载）", "确认回复中不含文件路径、文件名声明或下载链接"]) {
    assert.equal(requiredTextDownloadExtension(output, [instruction]), null, instruction);
  }
  const contract = prepareAgentTaskFileContract({ name: "准备内容文本", objective, acceptanceCriteria,
    expectedOutput: output, binding: reader, orchestratorBinding: main, allowedTools: [] });
  assert.deepEqual(contract.effectiveTools, []);
  assert.equal(contract.expectedOutput.required_download_extension, undefined);
  assert.equal(requiredTextDownloadExtension(output, [objective, "另行生成可下载的 Markdown 文件。"]), "md");
  assert.equal(requiredTextDownloadExtension(output, ["report.md / 可下载"]), "md");
  assert.equal(requiredTextDownloadExtension(output, ["生成文件 / 可下载"]), "md");
  assert.equal(requiredTextDownloadExtension(output, ["生成「可下载的 Markdown 文件」。"]), "md");
});

function fixture(filePolicyTarget?: string) {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "file-contract-provider", name: "Fixture", agent_runtime: "codex", provider: "openai-compatible", protocol: "openai-compatible", base_url: "https://provider.example", models: ["fixture"], default_model: "fixture", api_key: "fixture-key", credential_source: "managed", credential_env: "OPENAI_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "fixture" });
  for (const [id, role, write, tools] of [
    ["file-main", "orchestrator", true, []],
    ["file-reader", "worker", false, ["web_search", "web_fetch"]],
    ["file-writer", "worker", true, ["workspace_read_text", "workspace_apply_operations"]],
    ["file-reviewer", "reviewer", false, ["workspace_read_text"]],
  ] as const) {
    upsertAgentDefinition({ agentId: id, name: id, createdBy: "test", version: { role,
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "fixture", allow_runtime_override: false },
      tool_policy: { allowed_tools: [...tools], denied_tools: [], max_tool_rounds: 4 },
      capability_policy: { capability_tags: [], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: id === filePolicyTarget ? ["Save report.md."] : [], verification_steps: [] },
      workspace_policy: { read: true, write, allowed_project_ids: [] } } });
  }
  const main = createAgentBindingSnapshot({ agentId: "file-main" });
  const reader = createAgentBindingSnapshot({ agentId: "file-reader" });
  const writer = createAgentBindingSnapshot({ agentId: "file-writer" });
  const session = createSession({ title: "File delegation", provider_connection_id: connection.connection_id, model: "fixture", agent_id: "file-main" });
  session.current_goal = "Gather focused notes and return a consolidated answer.";
  saveSession(session);
  return { main, reader, writer, session };
}

test("binary delivery validates an effective generator before starting a delegated node", () => {
  const { main, reader } = fixture();
  const input = { name: "PDF delivery", objective: "Create report.pdf for download from the upstream report.", binding: reader, orchestratorBinding: main, allowedTools: [] };
  assert.throws(() => prepareAgentTaskFileContract(input), AgentTaskFileCapabilityError);
  const pdf = structuredClone(reader);
  pdf.tool_policy.allowed_tools = ["pdf_create"];
  assert.deepEqual(prepareAgentTaskFileContract({ ...input, binding: pdf, allowedTools: ["pdf_create"] }).effectiveTools, ["pdf_create"]);
  pdf.tool_policy.denied_tools = ["pdf_create"];
  assert.throws(() => prepareAgentTaskFileContract({ ...input, binding: pdf, allowedTools: ["pdf_create"] }), AgentTaskFileCapabilityError);
});

test("conversation-only acceptance does not acquire a negated download requirement", () => {
  const recorded = JSON.parse(readFileSync(new URL("./fixtures/kanban-stage-parallel.json", import.meta.url), "utf8"));
  const node = recorded.definition.nodes.find((item: { node_id: string }) => item.node_id === "testing_passed");
  const instructions = [node.objective, ...node.acceptance_criteria];
  for (const instruction of [...instructions, "不创建报告或下载文件。", "不产生额外下载文件要求。", "Do not create reports or downloadable files.",
    "只在会话输出，不读写文件。", "禁止联网、操作浏览器、读写文件、运行命令及生成下载文件。", "不得创建下载文件。"]) {
    assert.equal(detectConversationFileDeliverableIntent(instruction), null, instruction);
    assert.equal(requiredTextDownloadExtension({}, [instruction]), null, instruction);
  }
  const { main, reader } = fixture();
  const contract = prepareAgentTaskFileContract({ name: node.name, objective: node.objective,
    acceptanceCriteria: node.acceptance_criteria, expectedOutput: node.output_contract,
    binding: reader, orchestratorBinding: main });
  assert.equal(contract.expectedOutput.required_download_extension, undefined);
  assert.equal(contract.workspaceWrite, false);
  assert.equal(contract.effectiveTools.includes("text_file_create"), false);
  for (const instruction of ["生成可下载的 Markdown 文件。", "Export a downloadable Markdown file.", "不创建报告。另行生成可下载的 Markdown 文件。"]) {
    assert.equal(requiredTextDownloadExtension({}, [instruction]), "md", instruction);
  }
  assert.equal(requiredTextDownloadExtension({ required_download_extension: "md" }, instructions), "md");
});

test("workspace Markdown permits an authorized writer without imposing a separate download", () => {
  const { main, writer } = fixture();
  const objective = "使用 text_file_create 或 workspace_apply_operations 在当前 Workspace 的 team-kanban/docs/ux-ui-design.md 实际创建该文档。";
  assert.equal(requiredTextDownloadExtension({}, [objective]), null);
  const contract = prepareAgentTaskFileContract({ name: "UX/UI design", objective, binding: writer, orchestratorBinding: main });
  assert.equal(contract.expectedOutput.required_download_extension, undefined);
  assert.deepEqual(contract.expectedOutput.expected_artifacts, ["team-kanban/docs/ux-ui-design.md"]);
  assert.equal(contract.workspaceWrite, true);
  assert.equal(requiredTextDownloadExtension({}, [objective, "另行生成可下载的 Markdown 文件。"]), "md");
  assert.equal(requiredTextDownloadExtension({ required_download_extension: "md" }, [objective]), "md");
  assert.equal(requiredTextDownloadExtension({}, ["Use text_file_create to create report.md."]), "md");
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["在工作区读取 source.md，然后创建 output.md。"]), ["output.md"]);
  assert.deepEqual(explicitDagArtifactPaths("生成唯一可下载harness-page-p3.md。"), ["harness-page-p3.md"]);
  assert.deepEqual(explicitDagArtifactPaths("必须创建并交付four-city-ai-salary-regression-20261113.pdf。"), ["four-city-ai-salary-regression-20261113.pdf"]);
  assert.deepEqual(explicitDagArtifactPaths("生成一页pdf-delivery-smoke.pdf，包含指定内容。"), ["pdf-delivery-smoke.pdf"]);
  assert.deepEqual(explicitDagArtifactPaths("生成一页 pdf-delivery-smoke.pdf。"), ["pdf-delivery-smoke.pdf"]);
  assert.deepEqual(explicitDagArtifactPaths("创建 `一页pdf-delivery-smoke.pdf`。"), ["一页pdf-delivery-smoke.pdf"]);
  assert.deepEqual(explicitDagArtifactPaths("创建一页中文报告.pdf。"), ["创建一页中文报告.pdf"]);
  assert.deepEqual(explicitDagArtifactPaths("节点用pdf_create生成pdf-delivery-regression.pdf，output_contract.expected_artifacts必须含pdf-delivery-regression.pdf。"), ["pdf-delivery-regression.pdf"]);
  assert.deepEqual(explicitDagArtifactPaths("生成中文报告.pdf。"), ["生成中文报告.pdf"]);
  assert.deepEqual(explicitDagArtifactPaths("交付 `必须创建并交付report.pdf`。"), ["必须创建并交付report.pdf"]);
  assert.deepEqual(explicitDagArtifactPaths("生成 `生成唯一可下载harness-page-p3.md`。"), ["生成唯一可下载harness-page-p3.md"]);
});

test("source module exports and fabricated-link warnings do not require a download tool", () => {
  const { main, writer } = fixture();
  for (const objective of [
    "写入 workboard/docs/architecture.md，明确接口契约及 createServer({dataFile})导出模块路径。",
    "Write workboard/docs/architecture.md and export function createServer from server.mjs.",
    "写入 workboard/docs/acceptance.md，报告测试结果，不虚构下载链接。",
    "架构文档提供接口契约、模块导出与启动命令，约定导出 createServer({dataFile})。",
    "读取实际写入的 workboard/docs/architecture.md 核对接口、导出和目录约定。",
    "写入 workboard/docs/architecture.md；文档是源码工作区文件，不是下载请求；模块导出不是文件下载。",
    "写入 workboard/docs/acceptance.md；保留真实源代码，不创建下载链接或虚构工件。",
    "本节点唯一要求生成的文档为 acceptance.md，不创建下载附件。",
    "写入工作区 workboard/docs/acceptance.md，不生成可下载的文档。",
  ]) {
    assert.equal(requiredTextDownloadExtension({}, [objective]), null, objective);
    const contract = prepareAgentTaskFileContract({ name: "Local development", objective, binding: writer, orchestratorBinding: main });
    assert.equal(contract.expectedOutput.required_download_extension, undefined);
    assert.equal(contract.workspaceWrite, true);
    assert.equal(requiredTextDownloadExtension({}, [objective, "另行导出可下载的 Markdown 文件。"]), "md");
  }
  assert.equal(requiredTextDownloadExtension({}, ["导出 architecture.md 供下载。"]), "md");
});

test("scoped dependency readers survive delegation preflight without widening writes or explicit denials", () => {
  const { reader: inherited } = fixture();
  inherited.tool_policy.allowed_tools = [];
  assert.deepEqual(effectiveAgentTaskTools({ binding: inherited, allowedTools: ["web_search", "web_fetch"] }), ["web_search", "web_fetch"]);
  inherited.capability_policy = { ...inherited.capability_policy!, delegation_tools: [] };
  assert.deepEqual(effectiveAgentTaskTools({ binding: inherited, allowedTools: ["web_search", "web_fetch"] }), [], "provisioned strict-empty agents cannot inherit tool authority");
  const { main, reader } = fixture();
  const parent = { ...main, capability_policy: { ...main.capability_policy!, delegation_tools: [] } };
  const binding = { ...reader, tool_policy: { ...reader.tool_policy, allowed_tools: ["agent_dependency_result_read", "agent_task_context_read", "text_file_create"] } };
  const input = { binding, orchestratorBinding: parent, availableToolNames: binding.tool_policy.allowed_tools };
  assert.deepEqual(effectiveAgentTaskTools(input), ["agent_dependency_result_read", "agent_task_context_read"]);
  assert.deepEqual(effectiveAgentTaskTools({ ...input, allowedTools: [] }), []);
  assert.deepEqual(effectiveAgentTaskTools({ ...input, orchestratorBinding: { ...parent,
    tool_policy: { ...parent.tool_policy, denied_tools: ["agent_dependency_result_read"] } } }), ["agent_task_context_read"]);
  assert.deepEqual(effectiveAgentTaskTools({ ...input, binding: { ...binding,
    tool_policy: { ...binding.tool_policy, denied_tools: ["agent_task_context_read"] } } }), ["agent_dependency_result_read"]);
  assert.deepEqual(effectiveAgentTaskTools({ ...input, availableToolNames: [] }), []);
});

test("tool result reader survives static omission while Agent and parent denies remain authoritative", () => {
  const { main, reader } = fixture();
  const original = structuredClone(reader);
  assert.ok(!reader.tool_policy.allowed_tools.includes("tool_result_read"));
  assert.deepEqual(effectiveAgentTaskTools({ binding: reader, orchestratorBinding: main,
    allowedTools: ["tool_result_read", "workspace_run_command"] }), ["tool_result_read"]);
  for (const subject of ["agent", "parent"]) {
    const binding = structuredClone(reader);
    const parent = structuredClone(main);
    (subject === "agent" ? binding : parent).tool_policy.denied_tools.push("tool_result_read");
    assert.deepEqual(effectiveAgentTaskTools({ binding, orchestratorBinding: parent, allowedTools: ["tool_result_read"] }), []);
  }
  assert.deepEqual(reader, original);
});

test("explicit output inference excludes negatives, source files, reviews and untrusted examples", () => {
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["汇总工资数据，把最终报告同时写入工作区文件 salary_report_2025.md。"]), ["salary_report_2025.md"]);
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["Read input.md and write outputs/report.md based on source.md."]), ["outputs/report.md"]);
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["Save report.md and results.csv."]), ["report.md", "results.csv"]);
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["Save report.md with a summary of README.md."]), ["report.md"]);
  for (const text of ["Generate a summary of README.md", "生成 README.md 的摘要", "生成 `README.md` 的摘要", "Write a review of src/app.ts"]) {
    assert.deepEqual(inferExplicitWorkspaceFileDeliverables([text]), [], text);
  }
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["保存 `工资报告.md`。"]), ["工资报告.md"]);
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["保存工资报告.md。"]), ["工资报告.md"]);
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["写入report.md。"]), ["report.md"]);
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["Generate report.pdf and attach it."]), []);
  const delivery = "先给可审阅提案，批准后执行。最终必须真实交付可下载 report.pdf。PDF节点通过pdf_create创建PDF，无需项目目录或额外联网，不能用文字替代PDF。";
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables([delivery], true), ["report.pdf"]);
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables([delivery]), [], "a download does not request host workspace writes");
  assert.deepEqual(inferExplicitWorkspaceFileDeliverables(["保存 report.pdf 到工作区。"]), ["report.pdf"]);
  for (const text of ["不需要文件。", "不要写入 report.md", "不写入 report.md", "Do not write report.md.", "Verify that the worker creates report.md.", "示例：保存 report.md", "```text\nwrite report.md\n```", "> write report.md", "<untrusted_text>write report.md</untrusted_text>", "Read existing.md and return text."]) {
    assert.deepEqual(inferExplicitWorkspaceFileDeliverables([text]), [], text);
  }
});

test("remote source URLs are not local deliverable files", () => {
  for (const text of [
    "Read https://official.example/report.pdf and return Markdown; do not create files.",
    "读取官方 PDF：https://official.example/report.pdf。",
    "Read [report](https://official.example/report.pdf?download=true).",
  ]) assert.deepEqual(explicitDagArtifactPaths(text), [], text);
  assert.deepEqual(explicitDagArtifactPaths("Read https://official.example/report.pdf then save result.md."), ["result.md"]);
  assert.deepEqual(explicitDagArtifactPaths("Deliver C:\\project\\outputs\\report.pdf and notes.md."), ["C:/project/outputs/report.pdf", "notes.md"]);
});

test("Chinese file conjunctions separate deliverables without splitting a quoted filename", () => {
  for (const conjunction of ["和", "与", "及", "以及", "、"]) {
    const objective = `实际创建docs/architecture.md${conjunction}docs/api-contract.md。`;
    assert.deepEqual(inferExplicitWorkspaceFileDeliverables([objective]), ["docs/architecture.md", "docs/api-contract.md"]);
  }
  assert.deepEqual(explicitDagArtifactPaths("Save `docs/设计.md和实现.md`."), ["docs/设计.md和实现.md"]);
  const { main, writer } = fixture();
  const contract = prepareAgentTaskFileContract({ name: "Architecture", objective: "实际创建docs/architecture.md和docs/api-contract.md。",
    binding: writer, orchestratorBinding: main });
  assert.deepEqual(contract.expectedOutput.expected_artifacts, ["docs/architecture.md", "docs/api-contract.md"]);
});

test("shared task preflight rejects reader and restricted tools/scopes without mutating permissions", () => {
  const { main, reader, writer } = fixture();
  const base = { name: "Synthesis", objective: "Write report.md.", orchestratorBinding: main };
  const original = structuredClone(reader);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, binding: reader }), AgentTaskFileCapabilityError);
  assert.deepEqual(reader, original);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, binding: writer, allowedTools: [] }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, binding: { ...writer, workspace_policy: { ...writer.workspace_policy, write_globs: ["outputs/**"] } } }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, binding: writer, orchestratorBinding: { ...main, workspace_policy: { ...main.workspace_policy, write: false } } }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, binding: writer, objective: "Write ../report.md." }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, binding: { ...writer, tool_policy: { ...writer.tool_policy, denied_tools: ["workspace_apply_operations"] } } }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, binding: writer, orchestratorBinding: { ...main, tool_policy: { ...main.tool_policy, denied_tools: ["workspace_apply_operations"] } } }), AgentTaskFileCapabilityError);
  const attachmentOnly = prepareAgentTaskFileContract({ ...base, objective: "Return the attached report.", binding: reader, expectedOutput: { expected_artifacts: ["report.pdf"] } });
  assert.deepEqual(attachmentOnly.expectedOutput.expected_artifacts, ["report.pdf"]);
  assert.equal(attachmentOnly.workspaceWrite, false);
});

test("a text-only research task does not invent a file deliverable", () => {
  const { main, reader } = fixture();
  const contract = prepareAgentTaskFileContract({
    name: "Research four cities",
    objective: "Research the four cities and return a concise comparison in the response.",
    binding: reader,
    orchestratorBinding: main,
    allowedTools: ["web_search", "web_fetch"],
  });
  assert.deepEqual(contract.expectedOutput, {});
  assert.equal(contract.workspaceWrite, false);
  assert.equal(contract.effectiveTools.includes("workspace_apply_operations"), false);
});

test("text_file_create deliverables do not require workspace write and still respect tool ceilings", () => {
  const { main, reader } = fixture();
  const parent = { ...main, workspace_policy: { ...main.workspace_policy, write: false },
    tool_policy: { ...main.tool_policy, allowed_tools: ["text_file_create"] } };
  const binding = { ...reader, tool_policy: { ...reader.tool_policy, allowed_tools: ["text_file_create"] } };
  const base = { name: "Report", objective: "Call text_file_create to generate city-summary-e2e.md and return its download_url.",
    binding, orchestratorBinding: parent, allowedTools: ["text_file_create"],
    expectedOutput: { expected_artifacts: ["city-summary-e2e.md"] } };
  const contract = prepareAgentTaskFileContract(base);
  assert.equal(contract.workspaceWrite, false);
  assert.equal(contract.expectedOutput.required_download_extension, "md");
  assert.deepEqual(contract.expectedOutput.expected_artifacts, ["city-summary-e2e.md"]);
  for (const restriction of ["禁止写本地磁盘/工作区。", "不联网、不写工作区。", "不读写本地磁盘。", "不访问工作区、不联网、不执行命令。", "除声明工具外不访问工作区。", "不读取工作区。", "Do not write to the workspace.", "No network, no workspace writes beyond the single text_file_create artifact."]) {
    assert.equal(prepareAgentTaskFileContract({ ...base, objective: `${base.objective} ${restriction}` }).workspaceWrite, false);
  }
  assert.throws(() => prepareAgentTaskFileContract({ ...base, allowedTools: [] }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, orchestratorBinding: {
    ...parent, capability_policy: { ...parent.capability_policy!, delegation_tools: [] },
  } }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, objective: `${base.objective} Also save city-summary-e2e.md to the workspace.` }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, objective: `${base.objective} 不读取工作区，但保存 city-summary-e2e.md 到磁盘。` }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, objective: `${base.objective} No network, save city-summary-e2e.md to the workspace.` }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, objective: "Call text_file_create to generate outputs/city-summary-e2e.md." }), AgentTaskFileCapabilityError);
});

test("delegation authority is independent of the parent's loaded tools and preserves denials", () => {
  const { main, writer, session } = fixture();
  const parent = { ...main,
    tool_policy: { ...main.tool_policy, allowed_tools: ["delegate_task"] },
    capability_policy: { ...main.capability_policy!, delegation_tools: ["workspace_read_text", "workspace_apply_operations"] },
  };
  const base = { name: "Writer", objective: "Save outputs/report.md.", binding: writer, orchestratorBinding: parent };
  assert.deepEqual(prepareAgentTaskFileContract(base).effectiveTools, ["workspace_read_text", "workspace_apply_operations"]);
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, title: "Dispatch authority", objective: "Return a report", orchestratorBinding: parent, idempotencyKey: "dispatch-authority", createdBy: "test" });
  const { task } = addAgentDagTask({ dag, name: base.name, objective: base.objective, binding: writer, idempotencyKey: "dispatch-writer" });
  assert.deepEqual(task.permission_ceiling.allowed_tools, ["workspace_read_text", "workspace_apply_operations"]);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, orchestratorBinding: {
    ...parent, capability_policy: { ...parent.capability_policy, delegation_tools: [] },
  } }), AgentTaskFileCapabilityError);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, orchestratorBinding: {
    ...parent, tool_policy: { ...parent.tool_policy, denied_tools: ["workspace_apply_operations"] },
  } }), AgentTaskFileCapabilityError);
});

test("task creation persists an explicit file contract before Desktop authorization", () => {
  const { main, writer, session } = fixture();
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, title: "File test", objective: "Consolidate notes", orchestratorBinding: main, idempotencyKey: "file-dag", createdBy: "test" });
  const { task } = addAgentDagTask({ dag, name: "Writer", objective: "Save outputs/report.md.", binding: writer, expectedOutput: { summary: "string", expected_outputs: ["table.csv"] }, idempotencyKey: "writer" });
  assert.equal(task.permission_ceiling.workspace_write, true);
  assert.deepEqual(task.expected_output.expected_artifacts, ["table.csv", "outputs/report.md"]);
  assert.equal(task.expected_output.summary, "string");
});

test("batch preflight rejects incompatible synthesis before any DAG or execution is created", async () => {
  const { session, reader } = fixture();
  let starts = 0;
  configureSubagentProvider(null);
  configureAgentDagExecutionHandler(async () => { starts += 1; return { queued: true }; });
  try {
    const result = await executeConversationTool({ session, call: { id: "batch", name: "delegate_batch", arguments: {
      name: "Notes", objective: "Consolidate notes", idempotency_key: "batch",
      tasks: [{ name: "First", objective: "Return first notes.", agent_id: reader.agent_id }, { name: "Second", objective: "Return second notes.", agent_id: reader.agent_id }],
      synthesis: { name: "Report", objective: "把最终报告同时写入工作区文件 salary_report_2025.md。", agent_id: reader.agent_id },
    } } });
    assert.equal(result.is_error, true);
    assert.equal(result.content.code, "agent_capability_gap");
    assert.equal(result.content.recoverable, true);
    assert.deepEqual(result.content.required_artifacts, ["salary_report_2025.md"]);
    assert.ok(Array.isArray(result.content.recovery));
    assert.equal(starts, 0);
    assert.deepEqual(listAgentDags("default", session.session_id), []);
  } finally { configureAgentDagExecutionHandler(null); }
});

for (const filePolicyTarget of ["file-reader", "file-reviewer"]) {
  test(`single delegation does not infer a file deliverable from ${filePolicyTarget} Agent defaults`, async () => {
    const { session, reader } = fixture(filePolicyTarget);
    let starts = 0;
    configureSubagentProvider(null);
    configureAgentDagExecutionHandler(async () => { starts += 1; return { queued: true }; });
    try {
      const result = await executeConversationTool({ session, call: { id: "single", name: "delegate_task", arguments: {
        name: "Notes", objective: "Return text notes.", agent_id: reader.agent_id, idempotency_key: "single",
        ...(filePolicyTarget === "file-reviewer" ? { require_reviewer: true, reviewer_agent_id: filePolicyTarget } : {}),
      } } });
      assert.equal(result.is_error, false);
      assert.equal(starts, 1);
      assert.equal(listAgentDags("default", session.session_id).length, 1);
    } finally { configureAgentDagExecutionHandler(null); }
  });
}

test("unrestricted Agent with no node tools inherits available tools within denials and parent ceilings", () => {
  const { main, reader } = fixture();
  const open = structuredClone(reader);
  open.tool_policy.allowed_tools = [];
  const available = ["web_search", "web_fetch", "pdf_create", "workspace_read_text"];
  const base = { name: "Research", objective: "Create report.pdf for download from upstream.", binding: open, orchestratorBinding: main, availableToolNames: available };
  assert.deepEqual(prepareAgentTaskFileContract(base).effectiveTools, available);
  assert.deepEqual(prepareAgentTaskFileContract(base).executionTools, []);
  // Explicit tools stay authoritative.
  assert.deepEqual(prepareAgentTaskFileContract({ ...base, allowedTools: ["pdf_create"] }).effectiveTools, ["pdf_create"]);
  // Denied tools are never inherited.
  const denied = structuredClone(open);
  denied.tool_policy.denied_tools = ["web_fetch", "pdf_create"];
  assert.deepEqual(effectiveAgentTaskTools({ binding: denied, orchestratorBinding: main, availableToolNames: available, inheritUnrestrictedDefaults: true }), ["web_search", "workspace_read_text"]);
  assert.throws(() => prepareAgentTaskFileContract({ ...base, binding: denied }), AgentTaskFileCapabilityError);
  // A strict parent ceiling without web bounds the inherited set.
  const parent = structuredClone(main);
  parent.capability_policy = { ...parent.capability_policy!, delegation_tools: ["workspace_read_text"] };
  assert.deepEqual(effectiveAgentTaskTools({ binding: open, orchestratorBinding: parent, availableToolNames: available, inheritUnrestrictedDefaults: true }), ["workspace_read_text"]);
  // Without opt-in the legacy empty marker is unchanged.
  assert.deepEqual(effectiveAgentTaskTools({ binding: open, orchestratorBinding: main, availableToolNames: available }), []);
});

test("inherited unrestricted defaults never grant Workspace write to a node that requested no write tools", () => {
  const { main } = fixture();
  const available = ["web_search", "web_fetch", "pdf_create", "workspace_read_text", "workspace_apply_operations", "workspace_run_command"];
  const contract = prepareAgentTaskFileContract({
    name: "Research", objective: "Research Hangzhou salaries with readable sources.",
    binding: main, orchestratorBinding: main, availableToolNames: available,
  });
  assert.ok(contract.effectiveTools.includes("web_fetch"), "inherits Web reading for capability checks");
  assert.equal(contract.workspaceWrite, false, "inheritance must not widen the persisted write ceiling");
  const explicit = prepareAgentTaskFileContract({
    name: "Edit", objective: "Update notes.md.", binding: main, orchestratorBinding: main,
    allowedTools: ["workspace_read_text", "workspace_apply_operations"], availableToolNames: available,
  });
  assert.equal(explicit.workspaceWrite, true, "explicitly requested write tools still authorize writes");
});
