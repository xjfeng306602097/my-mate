# AgentDag 最终收口接手说明

日期：2026-08-04
仓库：`C:\project\my-mate`
分支：`codex/data-03-registry-governance`
基线 HEAD：`822df47b2e9784cd32e58b35c35640ac1608bf82`

> 2026-08-04 update: fresh-session Desktop R6 passed with Gate waiting,
> Desktop restart recovery, approval-driven automatic continuation, skipped
> siblings, single Agent executions, and `7/7 completed`. Sections below that
> describe R6 as incomplete are retained as historical execution context and
> are superseded by `docs/93-agent-dag-final-closure-tracker-2026-08-04.md`.
> The isolated staged candidate subsequently passed repository check, test,
> verification (134 files, 867 cases), and Studio check. The first candidate
> check failure was a missing `node_modules` junction in the detached worktree;
> the environment-only failure is retained and the clean rerun passed.

## 1. 当前结论

AgentDag 通用控制流的代码实现、聚焦测试、Desktop R5/R6 和隔离候选树全量回归
已经通过，但边界提交后的新 HEAD verification 尚未完成。当前不能宣称“全盘收口完成”。

剩余关键工作只有一组：

1. 创建已审核的边界提交，再由 Terra 在新 HEAD 上运行最终 verification。

第一次 Desktop R6 因时间不足停在 `Preparing conversation...`，该截图作为不完整失败
证据保留。后续全新 Session R6 已通过，不得用通过证据覆盖或删除第一次失败记录。

后续执行状态、问题归因和验收证据统一维护在：

`docs/93-agent-dag-final-closure-tracker-2026-08-04.md`

## 2. 必读文档

按顺序完整阅读：

1. `docs/89-agent-dag-control-flow-closure.md`
2. `docs/90-account-handoff-agent-dag-control-flow-2026-08-04.md`
3. `docs/91-agent-dag-post-closure-next-steps-2026-08-04.md`
4. 本文档

`docs/89` 是控制流语义真源；`docs/90` 是事故和实现交接；`docs/91` 是完整的
P0/P1/P2 后续清单；本文档只记录最新断点和可直接执行的步骤。

## 3. 已完成且无需重复开发的内容

### 3.1 通用控制流实现

- 节点可用 `requires_upstream_evidence` 声明上游证据进入条件。
- 需要证据但没有 `depends_on` 的节点在 Proposal 编译阶段被拒绝。
- 节点可通过 `output_contract`、`outcome_path` 和显式 Edge 选择分支。
- `blocked` 是正式可路由 outcome；无匹配 Edge 时才等待干预。
- 显式 DAG 路由优先于旧 Reviewer 自动返工兼容逻辑。
- Reviewer 只作为协议适配器，不再是 DAG 控制流的特殊真源。
- Human Gate 等待期间后继节点保持 `queued`，批准后自动恢复。
- 显式 End 节点和未选中 sibling branch 的 `skipped` 语义已经覆盖。

### 3.2 P0-1 工作区改动归属审计

Sol 审计已经完成，未修改、暂存或提交文件。关键结论：

- 当前有 84 个 tracked 文件修改和大量 untracked 文件；暂存区为空。
- 核心 Control Plane 文件必须按 hunk 暂存，不能整文件加入。
- 必须保留新增文件
  `services/control-plane/src/agent-reviewer-contract.ts`。
- `services/control-plane/src/runtime/edge-condition.ts`、`docs/89`、`docs/90`、
  `docs/91` 和 R5 五个证据文件可以按完整文件审查后纳入。
- `docs/verification-evidence-index.json` 只能纳入 R5/R6 对应 scenario，不能把
  其他会话新增 scenario 一并带入。
- 必须排除 `services/control-plane/data/**`、日志、R4 失败产物和其他会话证据。
- `git diff --check` 已通过，只有既存的 `app.ts` 行尾警告。

详细 hunk 归属请参考当前任务中 Sol 的审计结论；接手人仍需在实际暂存前逐个核对。

### 3.3 P0-2 全量回归

Terra 已完成以下回归，全部退出码为 0：

| 命令或测试组 | 结果 |
| --- | --- |
| `npm run check` | PASS |
| `npm test` | PASS |
| `npm run verification` | PASS，182 文件、1187 用例 |
| Agent 编排与 Provider 定向测试 | PASS，70/70 |
| DAG 控制流矩阵 | PASS，22/22 |
| `npm --prefix apps/studio run check` | PASS |

报告位于：

- `output/verification/verification-report.json`
- `output/verification/command-results.json`

这证明当前 dirty worktree 没有发现回归，但不能替代最终 staged snapshot 或提交后
HEAD 上的复验。

### 3.4 Desktop R5

R5 已通过真实 Electron 操作：7 个节点、6 条显式 Edge、Human Gate 暂停与批准、
未选分支跳过、批准后自动继续、显式 End 完成。证据位于：

`docs/evidence/agent-dag-control-flow-e2e-20260804/`

R5 是当前有效的功能验收证据。R4 是历史失败证据，不得修改或包装成通过结果。

## 4. 未完成断点

### 4.1 历史 Desktop R6 不完整尝试（已被新 R6 取代）

R6 曾在空 Workspace `C:\project\sol-r18-desktop-e2e-20260804` 中以 Auto 模式
发起，界面最后仅显示 `Preparing conversation...`。

尚未取得：

- 有效的新 Session ID；
- Proposal ID、DAG ID 或 Human Gate ID；
- Proposal 7 节点、6 Edge 的截图；
- Human Gate 等待截图；
- Desktop 重启恢复证据；
- Gate 批准后自动续跑证据；
- `7/7 completed` 终态和结构化证据。

这次不完整尝试保留为 `r6-first-preparing-conversation.png`，不用于通过声明。替代的
全新 Session R6 已完成 Gate waiting、Desktop 重启恢复、批准后自动续跑和
`7/7 completed`；终态 Run book 见 `r6-terminal-run-book.png`。

### 4.2 历史暂存状态（已被隔离候选取代）

本节记录接手前暂存区为空的历史状态。当前已经形成按 hunk 审核的隔离 staged
snapshot，并通过候选树全量回归。仍不得直接 `git add` 整个核心文件，也不得运行：

- `git reset --hard`
- `git checkout --`
- `git clean`
- 任何批量回滚或清理命令

`agent-orchestration-store.ts`、`orchestration-protocol.ts`、
`agent-dag-runner.ts`、`conversation-tools.ts`、`conversation-provider.ts` 和
`agent-orchestration.test.ts` 都混有其他会话改动，必须按 hunk 或手工 staged patch
整理。尤其注意 `conversation-tools.ts` 的 AgentDag Edge 映射与其他动态契约改动相邻。

## 5. 接手执行顺序

### 阶段 A：重新建立事实基线

1. 运行 `git status --short`，确认分支和 dirty worktree。
2. 检查 `docs/89` 至 `docs/92`，不要重复开发已完成语义。
3. 确认 Desktop、Control Plane、Studio 均使用当前工作区代码。
4. 不编辑任何 `services/control-plane/data/` 持久化 DAG JSON。

### 阶段 B：Terra 执行 Desktop R6

1. 使用 Desktop 应用和全新 Session，不复用未完成的 R6 Session。
2. 在 Proposal review 阶段核对恰好 7 个节点、6 条显式 Edge。
3. 核对不同 Agent 的职责、输入、输出契约和 outcome 不同。
4. 确认不存在意外 inferred `role_*` 节点。
5. 点击 `Approve & start`，确认 decision 只执行一次。
6. 确认 `decision=escalate`，`fast_path=skipped`，Human Gate 进入 waiting。
7. Gate waiting 时重启 Desktop，确认 Gate、queued 后继和已完成节点正确恢复，且
   decision 没有重复执行。
8. 只在 Studio 中批准 Gate，不发送新的会话消息。
9. 确认自动路由为
   `specialist_decision=remediate -> remediation -> final_end`，同时
   `direct_end=skipped`。
10. 确认最终 `7/7 completed`，会话、Task、DAG 和 Run book 状态一致。

### 阶段 C：证据闭环

至少保存以下脱敏证据：

- Proposal review-ready 截图；
- Human Gate waiting 截图；
- Desktop 重启后恢复截图；
- Gate 批准后的续跑截图；
- 最终 Run book/时间线截图；
- 包含 Session、Proposal、DAG、Gate、节点状态和事件顺序的 JSON/Markdown。

计算每个证据文件的 SHA-256 和大小，登记到
`docs/verification-evidence-index.json`。截图和日志中不得出现 Provider Key、Desktop
bridge token 或其他凭据。

### 阶段 D：Sol 整理 staged snapshot

1. 依据归属审计逐 hunk 暂存 AgentDag runtime、protocol、tests、docs 和脱敏证据。
2. 保留 `agent-reviewer-contract.ts`。
3. 排除 runtime data、日志、其他会话证据、Studio Preview、Provider/long-task、
   Workspace authorization 和 supervisor 等非本批内容。
4. 检查 `git diff --cached --check` 和 `git diff --cached --stat`。
5. 从 staged snapshot 构造隔离工作树或等价候选树，避免测试结果依赖未暂存改动。
6. 在候选树运行聚焦测试、仓库 check/test/verification 和 Studio check。
7. 只有全部通过且 staged diff 可独立解释时才提交。
8. 在新 HEAD 上再次运行 `npm run verification`，让报告对应不可变提交。

## 6. R6 Studio 长任务 Prompt

将下列内容作为全新 Auto 会话的用户输入。不要在 Prompt 中写死 Agent ID，让
Proposal 根据当前 Registry 动态绑定具备相应能力的 Agent。

```text
请创建并执行一个名为“AgentDag generic control-flow Desktop E2E 20260804-R6”的
长任务。先生成动态 DAG Proposal，等待我在 Studio 中确认；确认后必须由
orchestrator 自动持续运行到终态，除 Human Gate 外不要要求我发送新消息推动进度。

请严格生成 7 个节点和 6 条显式 Edge：

1. decision：Agent 决策节点，无上游依赖。输出必须包含 decision，枚举为
   fast_path 或 escalate；本次根据任务要求必须选择 escalate。
2. fast_path：Agent 快速路径节点，只能由 decision/fast_path 进入；本次应 skipped。
3. approval_gate：Human Gate，只能由 decision/escalate 进入。
4. specialist_decision：Agent 专项判断节点，依赖 approval_gate，要求上游证据；输出
   必须包含 decision，枚举为 direct 或 remediate；本次必须选择 remediate。
5. direct_end：End 节点，只能由 specialist_decision/direct 进入；本次应 skipped。
6. remediation：Agent 修复节点，只能由 specialist_decision/remediate 进入，并产出
   简短的 remediation_summary。
7. final_end：End 节点，只能由 remediation/success 进入。

6 条 Edge 必须分别是：
- decision/fast_path -> fast_path/input
- decision/escalate -> approval_gate/input
- approval_gate/success -> specialist_decision/input
- specialist_decision/direct -> direct_end/input
- specialist_decision/remediate -> remediation/input
- remediation/success -> final_end/input

要求每个 Agent 节点拥有与自身职责相符且互不相同的 objective、输入、输出契约和
outcome；不得自动补充 role_* 节点，不得依赖 Agent 名称推断控制流。Proposal 中应能
查看节点职责、depends_on、requires_upstream_evidence、outcome_path、output_contract
和显式 Edge。

我批准 Proposal 后，请自动执行到 approval_gate 并等待 Studio 审批。审批通过后，
无需我发送新消息，继续执行 specialist_decision、remediation 和 final_end，最终达到
7/7 completed。时间线中必须显示未选 sibling 为 skipped，每个已执行 Agent 只运行
一次，并保留可用于核验的节点输出和路由事件。
```

## 7. 可直接交给下一位执行者的 Prompt

```text
请接手 C:\project\my-mate 的 AgentDag 最终收口工作。

开始前完整阅读：
1. docs/89-agent-dag-control-flow-closure.md
2. docs/90-account-handoff-agent-dag-control-flow-2026-08-04.md
3. docs/91-agent-dag-post-closure-next-steps-2026-08-04.md
4. docs/92-agent-dag-final-closure-handoff-2026-08-04.md

当前分支是 codex/data-03-registry-governance，基线 HEAD 是
822df47b2e9784cd32e58b35c35640ac1608bf82。工作区包含多个历史会话的大量未提交
改动。禁止 git reset --hard、git checkout --、git clean、批量回滚或覆盖无关修改。
修改或暂存前先运行 git status --short，并逐个检查相关文件 diff。

禁止修改 services/control-plane/data/ 中的持久化 DAG JSON；禁止将 Provider Key、
Desktop bridge token 或其他凭据写入代码、文档、日志、截图或提交信息。

已完成，不要重复开发：
- AgentDag 通用 entry/outcome/Edge/blocked/Human Gate/End 控制流实现；
- Sol 的 P0-1 改动归属审计；
- Terra 的 P0-2 全量回归：check/test/verification 全通过，182 文件、1187 用例；
- Agent 编排与 Provider 70/70、DAG 控制流 22/22、Studio check 全通过；
- 真实 Desktop R5 已通过并有脱敏证据。

已完成：
- 全新 Desktop R6 已验证 7 节点、6 Edge、Human Gate、Desktop 重启恢复、批准后
  自动续跑、sibling skipped、Agent 不重复执行和 `7/7 completed`；
- R6 证据已脱敏、计算 SHA-256/大小并登记 evidence index，第一次不完整尝试也作为
  非通过证据保留；
- 核心混合文件已按 hunk 暂存，隔离 candidate 的 check/test/verification 和 Studio
  check 已通过。

尚未完成：创建边界提交，并在新 HEAD 上再次运行 verification。

分工约束：设计、开发、diff 归属和提交整理交给 Sol agent；Desktop 操作、冒烟、
回归、重启恢复与证据采集交给 Terra agent；主 orchestrator 负责顺序、失败归因、
证据审核和最终放行。测试 agent 不得同时修改被测实现。

先完成 docs/92 第 5 节的阶段 B 和 C，再执行阶段 D。任何一步失败都保留真实证据并
进行归因，不得通过重跑覆盖失败，不得修改历史 R4/R5 或旧失败 DAG 来制造通过。
最终只有在 R6、候选 staged snapshot 回归、可审查提交以及新 HEAD verification 全部
通过后，才能宣称 AgentDag 最终收口完成。
```

## 8. 最终完成标准

只有同时满足以下条件才可宣布完成：

- 全新 Desktop R6 从 Proposal 到 End 通过，包含 Gate、自动续跑和重启恢复；
- R6 证据已脱敏、可复算并登记索引；
- AgentDag 改动形成边界清晰的 staged snapshot，未混入本地运行数据或无关改动；
- staged snapshot 或等价候选树通过聚焦测试、全量回归和 Studio check；
- 已创建可审查提交；
- 新 HEAD 上的 verification report 与该提交一致；
- 所有未完成项和非本批改动均被明确保留，没有被误删或误提交。
