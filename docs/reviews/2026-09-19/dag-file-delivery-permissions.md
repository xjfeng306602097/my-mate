# DAG 文件交付缺失：诊断与修复

日期：2026-09-19

## 生产会话证据

会话 `sess_20260919T054809604Z_000_pkw0tf` 请求并行调研广州、深圳、北京、上海的 2025 年程序员年收入及岗位薪酬分布。

真实 DAG 为 `agent_dag_25c5c6f7-d0cc-4cbf-9716-76e235024f52`，包含四个城市调研节点和一个汇总节点。DAG 记录为 `completed`，但会话仍是 `waiting_human`，任务交付契约仍是 `awaiting_acceptance`。五个节点的 artifact refs 均为空，没有生成可预览的文件或 Change Set。

汇总节点 `node_1a6cc196-a12c-4755-a78c-22976c789bda` 的目标明确要求“把最终报告同时写入工作区文件 salary_report_2025.md”，实际绑定的是 `web-research-deepseek-flash`：

- 可用工具只有 `web_search`、`web_fetch`。
- 任务的 `permission_ceiling.workspace_write` 为 `false`。
- 会话工作区绑定为 `snapshot-read`，没有沙箱写入授权。
- 节点 `expected_output` 为空，完成验收没有要求文件证据。

因此，这次是**任务分配与能力不匹配，加上交付验收遗漏**。没有证据显示 Windows 文件 ACL 或 Norton 拦截过实际写入；这个节点没有发起真实文件写入。

另有两点需要区分：

1. 初始回复曾声称没有真实 DAG 记录，但此前 `delegate_batch` 已成功创建并启动上述 DAG。完成状态查询不应只依赖会话 metadata 的快捷引用。
2. 汇总正文中的薪酬表大多标记“未获得可靠来源”。即使把这段正文保存为 Markdown，也不能称为完成了用户要求的薪酬调研。

## 本次修复范围

- 在派工时提取明确的文件写入要求，保存为交付契约；核对工具、权限上限和路径范围。整批派工（含汇总节点）通过预检后才创建任务，能力不匹配时返回可恢复的结构化错误。
- 未解决的能力缺口返回 `blocked`，不再通过无效自动续跑耗尽重试。同一派工请求改用合法 Writer 并成功后可以解除阻塞。Control Plane 和 Runtime Worker（含恢复路径）使用同一份完成判定。
- 在运行器中兼容历史缺少文件契约的节点。明确要求的文件必须有真实交付证据，正文中的“已完成”不能替代文件；无写入能力时阻塞，而不是继续无效重试。
- 文件证据检查实际仍存在的沙箱文件；写入后又删除的路径、同名但扩展名不符的文件，以及用普通附件冒充明确的工作区输出，均不能通过验收。
- 查询真实会话所属 DAG，修复 metadata 快捷引用缺失时的误报，并拒绝用其他会话的 DAG 充当当前会话的执行证据。
- Files 与 Results 根据完整工作区相对路径合并 DAG 文件和 Change Set 的重复记录。不同目录的同名文件、普通同名附件仍保留独立身份。
- 没有待审批记录、但完成契约明确受阻的任务，界面展示 `Waiting for you`、真实原因和 `Review blocker`，不再误报 `Ready` 或虚构一项 Inbox 决策。
- 保留纯文本调研与附件生成语义，保留既有 Desktop 沙箱授权和最终审阅保存流程，不自动提高 Agent 或工作区权限。

## 验证

已完成的回归覆盖：

- 单次派工、整个 batch 和默认 Reviewer 验收条件在持久化前预检；能力不足时不留下空 DAG 或已启动的兄弟节点。
- 保留纯文本任务、正常附件、真实写入、同内容重写和原有工作区授权门禁。
- 历史空契约、禁用写工具、错误扩展名、附件冒充工作区、写入后删除都不能假完成。
- 英文源文件摘要、中文源文件摘要和代码评审请求不被误判为重写源文件。
- 精确 DAG ID 与缩写校验会话归属；metadata 缺失的真实 DAG 仍能正常展示和查询状态。

真实 Electron 测试使用独立 profile、工作区和本地确定性 Provider，保留真实桌面端、Gateway、Control Plane、DAG runner、文件写入和预览链路。通过 UI 输入、点击 Files、打开 Markdown 预览，并核对持久化 DAG 和文件证据。未使用用户生产 Provider；沙箱授权为 fixture 预置，因此不宣称本轮验收了原生授权弹窗或真实薪酬数据质量。

后端验证结果：

- 文件契约与工作区授权：28/28，通过日志 `output/dag-file-delivery-contract-final-20260919.log`。
- 文件存在性与删除证据：3/3，通过日志 `output/dag-file-delivery-evidence-20260919.log`。
- 派工、协议、Subagent Provider、会话 DAG 路由：147 项全部通过；其中两处旧 fixture 改为真正具备写入能力并真实写入文件，保留原有的节点归属和跨尝试证据断言。
- Provider 与 Runtime Worker 全文件回归：86/86，通过日志 `output/dag-file-delivery-provider-final-20260919.log`。
- 全项目 `npm run check` 通过：`output/dag-file-delivery-final-check-20260919.log`。收尾改动另通过后端类型检查及质量门禁 `output/dag-file-delivery-quality-final-20260919.log`。

最终桌面验收通过：

- 证据：`output/desktop-dag-file-contract-e2e/2026-09-19T06-40-15-103Z/evidence.json`。
- 只读汇总 Agent：仅一次派工失败，0 DAG、0 子 Agent 启动；checkpoint 为 `waiting_human`，completion contract 为 `blocked`，界面显示 `Waiting for you` 与 `Review blocker`，没有自动续跑耗尽或 `Ready` 误导。
- 合法 Writer：真实三节点 DAG 完成，生成 `salary_report_2025.md` 工作区文件；Files 计数为 1，点击预览读取真实 Markdown 内容。
- 截图：同一证据目录下的 `01-readonly-batch-rejected.png`、`02-dag-file-entry.png`、`03-dag-file-preview.png`，均已视觉复核。
- 最终 Studio 全量语法及交互检查 498/498：`output/dag-file-delivery-studio-final-20260919.log`。Desktop 全量 90/90 包含在全项目检查中。

运行中的旧开发版服务需要重启以加载本次源码修复；本轮没有中断用户的生产桌面进程。

## 历史会话处理边界

本次诊断只读查询生产记录，没有重写历史 DAG、重放用户请求、改动 Provider 或扩大工作区授权。修复代码不会自动为这个历史会话补出报告。后续要完整交付，应先补足可信薪酬来源，再由具备文件写入能力的 Agent 生成文件并进入预览、审阅保存流程。
