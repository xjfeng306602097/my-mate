# AgentDag 收口后的下一步

日期：2026-08-04

分支：`codex/data-03-registry-governance`

当前结论：AgentDag 通用控制流、Desktop R5、全新 Session 的 Desktop R6 重启恢复和隔离 staged candidate 回归已通过；边界提交和新 HEAD verification 尚未完成。

> 最新执行断点、Desktop R6 验收步骤和可直接转交的 Prompt 见
> `docs/92-agent-dag-final-closure-handoff-2026-08-04.md`。R6 已形成有效
> Session 和脱敏证据；本文后续仍以“待执行”描述 R6 的段落属于历史计划，最新状态以
> `docs/93-agent-dag-final-closure-tracker-2026-08-04.md` 为准。
>
> 后续工作项、负责人、状态和证据统一维护在
> `docs/93-agent-dag-final-closure-tracker-2026-08-04.md`。

## 1. 已完成基线

以下内容不应再次列为待修复项：

- Proposal 可以保留不同 Agent 的职责、输出契约、`outcome_path` 和显式 Edge。
- 需要上游证据的节点会在 Proposal 编译阶段校验依赖关系。
- Human Gate 等待时，下游节点保持 `queued`；批准后自动继续。
- `blocked` 有匹配 Edge 时可以继续路由，没有匹配 Edge 时等待干预。
- 显式 DAG 路由优先于旧 Reviewer 自动返工兼容逻辑。
- Desktop R5 已完成 7 节点、6 Edge、Gate 暂停、Studio 批准、分支选择、兄弟节点跳过和显式 End。
- Control Plane 聚焦回归 `70/70`、关联矩阵 `22/22`、Sol 定向审查 `2/2` 和 Studio check 已通过。

证据入口：

- `docs/89-agent-dag-control-flow-closure.md`
- `docs/90-account-handoff-agent-dag-control-flow-2026-08-04.md`
- `docs/evidence/agent-dag-control-flow-e2e-20260804/r5-evidence.md`
- `docs/verification-evidence-index.json`

## 2. P0：形成可合并基线

### P0-1 工作区改动归属审计

当前工作区包含多个历史会话留下的大量未提交改动。提交前必须按功能归属审阅，而不是直接暂存整个文件。

执行项：

1. 将改动划分为 AgentDag runtime/protocol、Studio 任务界面、Desktop Preview、Provider/long-task 和文档证据。
2. 对存在交叉修改的文件逐个检查 diff，明确哪些 hunk 属于 AgentDag 收口。
3. 保留 `services/control-plane/src/agent-reviewer-contract.ts` 等本次新增源文件。
4. 排除 `services/control-plane/data/`、运行日志、临时浏览器数据和任何凭据。
5. 在暂存前再次运行 `git diff --check`，不得使用批量回滚或清理命令。

完成标准：能够列出每个准备提交文件的功能归属，并确认没有运行数据、密钥或无关历史改动进入提交。

### P0-2 当前工作树全量回归

聚焦测试已经通过，但还需要在最终候选工作树上执行仓库级回归：

```powershell
npm run check
npm test
npm run verification
```

同时保留 AgentDag 聚焦命令：

```powershell
Push-Location services/control-plane
npm run check
node --import tsx --test test/agent-orchestration.test.ts test/conversation-provider.test.ts
node --import tsx --test test/agent-dag-controlled-loop.test.ts test/agent-dag-long-task-e2e.test.ts test/agent-dag-provider-block.test.ts test/edge-condition.test.ts
Pop-Location
npm --prefix apps/studio run check
```

完成标准：所有命令退出码为 0；新的 verification report 与实际命令结果一致；任何失败都要区分为本次回归、既有缺陷或环境问题，不能用重跑掩盖。

执行结果（2026-08-04）：隔离候选的 `npm run check`、`npm test`、
`npm run verification` 和 Studio check 均通过；verification 覆盖 134 个测试文件、
867 个测试用例。第一次 `npm run check` 因 detached candidate 缺少
`services/runtime-worker/node_modules` junction 而停止，归类为环境设置失败；补齐仅限
候选树的依赖 junction 后，未修改源代码的干净重跑通过。

### P0-3 新 Session 的 Desktop R6 复验

R5 已证明修复有效。R6 的目的不是重复造证据，而是证明最终候选工作树在全新任务上仍然成立。

建议场景：

1. 启动 Desktop，在一个新的 Workspace 中创建新的长任务 Session。
2. 使用 Auto 模式要求 Main Agent 生成包含决策节点、两个条件分支、Human Gate、补救节点和显式 End 的动态 Proposal。
3. 在 Proposal 中确认不同 Agent 的 outcome、输入、输出契约和职责不同，且没有意外生成 `role_*` 节点。
4. 批准 Proposal 后确认首个决策节点只执行一次，未选分支被标记为 `skipped`。
5. Human Gate 出现时确认后继节点保持 `queued`，Studio 明确显示需要用户确认。
6. 批准 Gate 后不再发送新消息，观察 DAG 自动继续直到 End。
7. 执行中至少重启一次 Desktop 或刷新 Studio，确认任务能从持久化状态恢复且不会重复执行已完成节点。
8. 确认最终 Task、DAG、节点事件和右侧 Run book 均显示一致的终态。

完成标准：新 Session 终态为 `completed`；没有无效 `dag_run` ID、重复首节点、丢失 Proposal 确认、错误跳过后继节点或依赖用户反复询问才能继续的问题。

执行结果（2026-08-04）：全新 Session
`sess_20260804T114555495Z_000_it5cnl` 已通过上述场景并达到 `7/7 completed`。
`r6-terminal-run-book.png` 是终态通过证据；第一次停在
`Preparing conversation...` 的截图作为不完整失败证据单独保留和索引，不用于通过声明。

### P0-4 证据、提交和提交后复验

执行项：

1. 保存 Proposal、Gate 等待、恢复后继续和最终时间线截图。
2. 输出脱敏的 Session、Proposal、DAG、Gate、节点状态和关键事件序列 JSON。
3. 计算证据文件 SHA-256 和大小，并登记到 `docs/verification-evidence-index.json`。
4. 按功能边界创建可审查提交，不提交本地运行数据。
5. 在新提交 HEAD 上再次运行 `npm run verification`，让报告指向不可变提交。

完成标准：提交内容可独立解释、证据可复算、报告与提交 HEAD 对应，工作区剩余改动能够明确说明来源。

## 3. P1：发布前加固

### P1-1 Desktop 打包检查

在全量回归通过后运行：

```powershell
npm run desktop:prepare
npm run desktop:pack
```

验证打包版本能够启动 Control Plane、Gateway、Studio 和 Desktop bridge，并完成一次不依赖开发服务器的 Proposal 审批与 DAG 查看。

### P1-2 历史失败任务的产品表达

旧失败 Session 和 DAG 保持不可变，不直接修改持久化 JSON。Studio 应提供清晰的“以新 Proposal 重试”入口，并明确区分：

- 历史执行失败；
- 当前代码已经修复；
- 新任务或正式 DAG Patch 才会使用新语义。

### P1-3 运行监控和诊断

为以下异常建立稳定诊断信息，但不要向用户暴露内部密钥或调试噪音：

- Proposal 声称已创建但 Control Plane 找不到真实 ID；
- DAG 长时间无进展；
- Gate 等待但 Studio 没有确认入口；
- Desktop/Studio 重连后活动流消失；
- Provider 429 或连接中断，但持久化 DAG 仍在后台继续。

完成标准：用户能够复制 Session ID、Proposal ID 和 DAG ID；支持人员可以通过真实记录定位问题，而不是依赖模型文本声明。

## 4. P2：后续产品体验优化

这些项目不阻塞 AgentDag runtime 收口，但应作为独立 UX 任务验收：

- 将右侧任务区域保持为紧凑摘要，点击后以抽屉展开完整步骤、上下文和 Outputs。
- Run book 采用流式时间线，每个关键动作显示简短归纳，展开后查看具体输入、输出和工具活动。
- Outputs 默认折叠，单击文件或结构化结果时提供预览，不在窄栏中堆叠完整内容。
- 对话在用户停留于底部时自动跟随新消息；用户主动向上滚动时暂停自动滚动并显示“回到最新”。
- Proposal、Gate、失败、等待和完成状态使用统一术语与颜色，避免 `Needs you`、`Waiting for you`、`satisfied` 等混用。
- 长任务步骤展示任务拆分、负责人、输入、输出、验收项和完成登记，而不是只展示模型回复文本。

## 5. 执行分工

按照当前协作约束：

- Sol Agent：改动归属梳理、设计决策、代码修复和提交前代码审查。
- Terra Agent：全量回归、Desktop R6 操作、重启恢复测试和截图证据。
- Orchestrator：控制执行顺序、审核失败归因、核对证据、决定是否允许进入提交和发布阶段。

测试 Agent 不应同时承担被测功能开发；R6 必须使用新的 Session，不得修改 R4/R5 或旧失败 DAG 的持久化数据来制造通过结果。

## 6. 最终完成定义

只有同时满足以下条件，才能把结论从“AgentDag 链路已修复”升级为“当前版本完成全盘收口”：

- 最终候选工作树通过仓库级 check、test 和 verification。
- 全新 Desktop R6 长任务从 Proposal 到 End 全程通过，包含 Gate、自动续跑和重启恢复。
- 证据已脱敏、可复算并登记索引。
- AgentDag 改动已经形成可审查提交，运行数据和无关改动未进入提交。
- 提交后的 verification report 指向新的不可变 HEAD。
- 已知未完成项被明确登记，不再使用“全盘修复”覆盖真实剩余风险。
