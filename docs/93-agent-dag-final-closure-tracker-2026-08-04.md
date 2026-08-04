# AgentDag 最终收口跟踪表

日期：2026-08-04
仓库：`C:\project\my-mate`
分支：`codex/data-03-registry-governance`
基线 HEAD：`822df47b2e9784cd32e58b35c35640ac1608bf82`
当前状态：已完成。核心控制流、Desktop R5/R6、隔离候选树、边界提交和 clean new-HEAD verification 均已通过。

## 1. 使用方式

本文件是后续执行者的唯一进度跟踪入口。开始工作前完整阅读：

1. `docs/89-agent-dag-control-flow-closure.md`
2. `docs/90-account-handoff-agent-dag-control-flow-2026-08-04.md`
3. `docs/91-agent-dag-post-closure-next-steps-2026-08-04.md`
4. `docs/92-agent-dag-final-closure-handoff-2026-08-04.md`
5. 本文件

状态只使用：`未开始`、`进行中`、`等待确认`、`已完成`、`阻塞`、`失败`。

每次更新状态时必须同时填写执行时间、执行者、证据路径和失败归因。不能仅凭模型回复
把事项标记为完成，也不能通过删除失败记录或重复执行覆盖第一次失败。

## 2. 当前问题结论

### P0-1 最终候选版本已形成隔离 staged snapshot

历史测试通过的是包含多个批次修改的 dirty worktree。Sol 已从基线
`822df47b2e9784cd32e58b35c35640ac1608bf82` 构造 detached candidate，并将其精确
diff 导入主工作区 index。`output/verification/verification-report.json` 仍记录旧的：

- SHA：`822df47b2e9784cd32e58b35c35640ac1608bf82`
- `dirty: true`

候选已完整纳入 `services/control-plane/src/agent-reviewer-contract.ts`，并排除
Provider、long-task、Workspace、supervisor、Studio Preview、R4、日志和 runtime data。
隔离候选树的 Control Plane check、主套件 `59/59` 和 routing/loop/edge 矩阵 `25/25`
通过。

结论：B1/B2/B3 已完成。隔离 candidate 的仓库 `check`、`test`、`verification`
和 Studio check 均通过；verification 覆盖 134 个测试文件、867 个测试用例。仍需在
最终提交后的新 HEAD 上重新生成 verification，不能用候选或历史 dirty report 代替。

### P0-2 Verification 与 R5 证据没有绑定到同一提交

当前 verification report 的 `desktop_e2e` 仍指向旧的
`production-incident` 场景，而本次 AgentDag R5 证据位于：

`docs/evidence/agent-dag-control-flow-e2e-20260804/`

风险：仓库回归、Desktop R5 和最终代码版本属于三条分离的证据链。

结论：必须在最终提交 HEAD 上重新生成 verification，并登记 R6/R5 的正确证据引用。

### P1-1 Desktop 重启恢复和幂等性已验证

R5 已证明 Proposal、Human Gate、批准后自动继续、sibling skipped 和显式 End，但没有
覆盖 Gate waiting 期间重启 Desktop。

风险：Desktop/Studio 重连后可能丢失活动流、重复执行已完成 Agent、错误跳过 queued
节点或不能继续等待中的 Gate。

结论：全新 R6 Session `sess_20260804T114555495Z_000_it5cnl` 已通过 Gate waiting、
Desktop 重启恢复、批准后自动续跑、Agent 不重复执行和 `7/7 completed`。只运行到
`Preparing conversation...` 的旧尝试仍保留为历史不完整证据，不纳入成功候选。

### P1-2 工作区改动边界高度混杂

当前有 84 个 tracked 文件修改和大量 untracked 文件，核心 runner、protocol、store、
conversation tools、provider 和 tests 均混有其他会话内容。

风险：整文件暂存会混入 Provider、long-task、Workspace、supervisor、Studio Preview
等其他批次；拆分不完整又会产生缺失 import 或行为依赖。

结论：必须使用按 hunk 或手工 staged patch 的方式构造候选版本，并在隔离候选树中
测试。

### P2-1 `Preparing conversation...` 暂无根因证据

旧 R6 在产生有效 Session ID 前停止，无法判断是 Desktop 会话创建、Control Plane、
Provider、网络还是测试工具中断。

结论：不要根据这一次现象修改代码。新 R6 若再次复现，先记录时间、界面截图、请求
结果、Control Plane 日志和是否存在真实 Session，再进行归因。

## 3. 已确认修复的历史根因

以下内容已有实现、自动化测试和 R5 证据，不应再次作为开放开发项：

- persisted node kind 与绑定 Agent role 存在两套语义；
- 证据消费节点没有上游依赖就提前执行；
- fenced Reviewer JSON 被拒绝，repair prompt 丢失节点自定义字段；
- `dag_propose` schema 支持 `edges`，运行时 whitelist 却拒绝；
- blocked/rejected outcome 没有显式 Agent 或 Human Gate 干预路线；
- Human Gate 等待时后继节点被过早标记为 `skipped`；
- 显式 DAG route 没有优先于 Reviewer 兼容返工逻辑。

只有新的失败证据明确指向这些语义时，才能重新开启对应开发项。

## 4. 总体跟踪表

| ID | 优先级 | 工作项 | 负责人 | 状态 | 完成证据 |
| --- | --- | --- | --- | --- | --- |
| A1 | P0 | 固化当前事实基线和变更归属 | Sol | 已完成 | P0-1 归属审计结论、`git status --short` |
| A2 | P0 | 当前 dirty worktree 全量回归 | Terra | 已完成 | check/test/verification PASS，182 文件、1187 用例 |
| B1 | P0 | 构造隔离 AgentDag staged snapshot | Sol | 已完成 | detached candidate、staged file/hunk 清单、cached diff |
| B2 | P0 | 验证 staged snapshot 依赖闭包 | Sol | 已完成 | check PASS、59/59、25/25，无缺失 import 或无关批次依赖 |
| B3 | P0 | 在隔离候选树执行聚焦和全量回归 | Terra | 已完成 | check/test/verification、Studio check PASS；134 文件、867 用例；首次 check 为缺少 junction 的环境失败，干净重跑通过 |
| C1 | P1 | 使用全新 Session 创建 Desktop R6 Proposal | Terra | 已完成 | `sess_20260804T114555495Z_000_it5cnl`、`prop_20260804T114749437Z_000_efq010`、`r6-proposal-review-ready.png` |
| C2 | P1 | 验证 7 节点、6 Edge 和差异化 Agent 契约 | Terra | 已完成 | `r6-evidence.json`，7 nodes/6 edges，exact `fast_path`/`direct` ports |
| C3 | P1 | 验证 Human Gate waiting 和 queued 后继 | Terra | 已完成 | `agent_gate_77c78efe-1ad3-4a24-aa57-49182fd5f31b`、`r6-human-gate-waiting.png` |
| C4 | P1 | Gate waiting 期间重启 Desktop | Terra | 已完成 | `r6-recovered-waiting.png`，decision run count 仍为 1，后继仍 queued |
| C5 | P1 | 批准 Gate 后自动续跑到 `7/7 completed` | Terra | 已完成 | `r6-gate-approved-auto-run.png`、DAG sequence 32 `run.completed` |
| D1 | P0 | 脱敏、哈希并登记 R6 证据 | Terra/Orchestrator | 已完成 | `r6-evidence.md/json`、SHA-256、`docs/verification-evidence-index.json` |
| D2 | P0 | 创建边界清晰的 AgentDag 提交 | Sol | 已完成 | `cdc631acfe5c2ff3abce7050aef7d76922ee95c8`，27 个文件、2074 additions、33 deletions |
| D3 | P0 | 在新 HEAD 上运行最终 verification | Terra/Orchestrator | 已完成 | clean detached worktree PASS；report `git.sha` 等于被测 HEAD，`dirty=false`，134 文件、867 用例 |
| D4 | P0 | 最终证据和失败归因审核 | Orchestrator | 已完成 | R6 通过/失败证据均保留；候选环境失败与工具超时已归因；无运行数据、凭据或无关批次进入提交 |

## 5. 阶段 B：候选版本隔离

### B1 构造 staged snapshot

- [x] 运行 `git status --short`，确认暂存区和工作区现状。
- [x] 逐个检查 AgentDag 核心文件的 diff。
- [x] 按 Sol 审计结论逐 hunk 或使用手工 staged patch 暂存。
- [x] 完整纳入 `services/control-plane/src/agent-reviewer-contract.ts`。
- [x] 完整审查 `services/control-plane/src/runtime/edge-condition.ts`。
- [x] 只纳入属于 AgentDag 的测试、状态文档和脱敏证据。
- [x] 排除 `services/control-plane/data/**`、日志和临时运行产物。
- [x] 排除 R4、其他 Session evidence 和 evidence index 中的其他 scenario。
- [x] 排除 Provider、long-task、Workspace authorization、supervisor 和 Studio Preview
      等非本批修改。
- [x] 运行 `git diff --cached --check`。
- [x] 保存 `git diff --cached --stat` 和 staged 文件清单。

不得运行 `git reset --hard`、`git checkout --`、`git clean` 或批量回滚。

### B2 依赖闭包检查

- [x] 检查所有新增 import 都存在于 staged snapshot 或基线 HEAD。
- [x] 确认没有依赖未暂存的 `agent-role-policy.ts`、planner、Provider、Workspace 或
      supervisor 实现。
- [x] 确认 Proposal schema、validator、mapper、compiler、runner 和 tests 的改动闭合。
- [x] 确认 `agent-reviewer-contract.ts` 被 store/protocol/runner 正确引用。
- [x] 确认 staged snapshot 可以单独解释，不依赖 dirty worktree 中的无关文件。

首次隔离候选主套件运行保留了一次真实失败：显式 End 测试把完整 runtime envelope
投影进严格 state schema，隐式依赖 dirty worktree 的无关 state-projection 清理。测试
夹具已收窄为只验证 structured outcome 到 End 的路由；第二次运行 `59/59` 通过。

### B3 候选树回归

由 Terra 在 staged snapshot 构造的隔离候选树或等价环境中执行：

```powershell
npm run check
npm test
npm run verification

Push-Location services/control-plane
npm run check
node --import tsx --test test/agent-orchestration.test.ts test/conversation-provider.test.ts
node --import tsx --test test/agent-dag-controlled-loop.test.ts test/agent-dag-long-task-e2e.test.ts test/agent-dag-provider-block.test.ts test/edge-condition.test.ts
Pop-Location

npm --prefix apps/studio run check
```

验收条件：所有命令退出码为 0；任何失败必须保留第一次结果，并归类为本次回归、既有
缺陷或环境问题。

执行记录（2026-08-04，Terra）：

- 首次 `npm run check` 在 `services/runtime-worker` 停止，因为 detached candidate
  缺少该包的 `node_modules` junction；归类为环境设置失败，未修改源代码。
- 补齐仅位于 detached candidate 的缺失 junction 后，`npm run check` 通过。
- `npm test` 通过。
- `npm run verification` 通过：134 个测试文件、867 个测试用例。
- `npm --prefix apps/studio run check` 通过。
- Terra 的另一组候选命令因测试工具 120 秒调用上限中止：`npm test` 在
  123.2 秒后被终止并出现后续 `EPIPE`，`npm run verification` 在 124.1 秒后被终止。
  未捕获到断言失败，归类为测试执行环境超时；该首次失败没有被删除或包装为通过。
- 随后在同一隔离候选内容上使用足够的命令超时完成全量验证；最终 clean new-HEAD
  verification 也独立通过。

## 6. 阶段 C：Desktop R6

R6 使用的 Studio Prompt 见 `docs/92` 第 6 节。

- [x] 使用 Desktop 应用和全新 Session，不复用旧 R6。
- [x] 记录 Session ID。
- [x] Proposal 恰好包含 7 个节点、6 条显式 Edge。
- [x] 不同 Agent 的 objective、输入、输出契约和 outcome 与职责相符且不同。
- [x] 不存在 inferred `role_*` 节点。
- [x] 记录 Proposal ID，并保存 review-ready 截图。
- [x] 点击 `Approve & start` 后 decision 只执行一次。
- [x] 确认 `decision=escalate`、`fast_path=skipped`。
- [x] Human Gate 进入 waiting，后继节点保持 `queued`。
- [x] 记录 DAG ID 和 Gate ID，保存 waiting 截图。
- [x] Gate waiting 期间重启 Desktop。
- [x] 重启后 Gate 仍在等待、后继仍 queued、decision 没有重复执行。
- [x] 只在 Studio 中批准 Gate，不发送新的会话消息。
- [x] 确认 `specialist_decision=remediate`、`direct_end=skipped`。
- [x] remediation 只执行一次并进入 final_end。
- [x] 最终 Session、Task、DAG 和 Run book 均显示 `7/7 completed`。

若再次停在 `Preparing conversation...`：

1. 不要连续点击或创建多个 Workspace。
2. 保存界面截图和发生时间。
3. 检查 Control Plane 是否存在真实 Session 记录。
4. 记录请求错误、Provider 状态和相关脱敏日志。
5. 有真实 Session 时从该记录继续诊断；没有记录时聚焦会话创建链路。
6. 先完成根因归类，再决定是否交给 Sol 修改代码。

## 7. 阶段 D：证据、提交和新 HEAD

### D1 R6 证据

- [x] Proposal review-ready 截图。
- [x] Human Gate waiting 截图。
- [x] Desktop 重启后恢复截图。
- [x] Gate 批准后自动续跑截图。
- [x] 最终 Run book/时间线截图。
- [x] 第一次 `Preparing conversation...` 不完整尝试截图作为非通过证据保留。
- [x] Session、Proposal、DAG、Gate、节点状态和事件序列 JSON/Markdown。
- [x] 所有文件完成脱敏。
- [x] 计算 SHA-256 和大小。
- [x] 更新 `docs/verification-evidence-index.json`，且只加入本次 scenario。

### D2 提交

- [x] 再次审核 staged diff，不包含运行数据、凭据或无关批次。
- [x] 创建边界清晰的 AgentDag 提交。
- [x] 记录 commit SHA 和提交文件清单。
- [x] 保留其余工作区修改，不进行回滚或清理。

实现与证据提交：`cdc631acfe5c2ff3abce7050aef7d76922ee95c8`
（`feat(control-plane): close AgentDag control-flow routing`）。

### D3 新 HEAD 复验

- [x] 在新 HEAD 上运行 `npm run verification`。
- [x] verification report 的 SHA 与被测 HEAD 一致。
- [x] report 不再依赖 `dirty: true` 的混合工作树结论。
- [x] Desktop AgentDag R5/R6 证据路径已经正确登记。

最终验证在 `C:\project\my-mate-agentdag-final` clean detached worktree 中执行。报告记录
`dirty=false`，`npm run check` 和 `npm test` 均退出 0；报告同步到
`output/verification/`。状态文档提交后必须再次执行同一命令，最终以报告中的
`git.sha` 与当前 HEAD 相等为放行依据。

### D4 最终审核

- AgentDag 提交不包含 `services/control-plane/data/**`、Provider/long-task、Workspace
  authorization、supervisor、Studio Preview 或其他会话证据。
- R4 失败产物继续留在工作区且未提交；第一次 R6 `Preparing conversation...` 截图以
  `historical_incomplete_attempt` 登记，不作为通过证据。
- R6 的 Proposal、Gate waiting、Desktop 重启恢复、自动续跑、终态 Run book、结构化
  Session/DAG/Gate/Event 证据均已脱敏、哈希并登记。
- 主工作区的其他历史修改保持未提交，没有回滚或覆盖。

## 8. 失败跟踪模板

发现失败时追加记录，不要改写历史记录：

```text
时间：
执行者：
工作项 ID：
Session/Proposal/DAG/Gate ID：
操作步骤：
预期结果：
实际结果：
首次错误信息：
截图或日志路径：
归因：本次回归 / 既有缺陷 / 环境问题 / 尚未确定
是否需要 Sol 修改实现：
下一步：
```

## 9. 最终放行条件

以下条件必须全部满足：

- [x] B1、B2、B3 全部完成。
- [x] C1 至 C5 全部完成，包含 Desktop 重启恢复。
- [x] D1 至 D4 全部完成。
- [x] R6 证据已脱敏、可复算并登记索引。
- [x] AgentDag 提交不包含运行数据和无关批次。
- [x] 新 HEAD verification 全部通过并指向正确 SHA。
- [x] 没有用“全盘修复”掩盖未完成项或残余风险。

全部条件已满足，总体状态更新为 `已完成`。
