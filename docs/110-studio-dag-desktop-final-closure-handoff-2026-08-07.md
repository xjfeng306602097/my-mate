# My Mate Studio / AgentDag Desktop 最终收口交接

日期：2026-08-07

仓库：`C:\project\my-mate`

分支：`codex/data-03-registry-governance`

交接时 HEAD：`dd8d1b8daca1eb68db1df3e4d08ce53e62d83337`

## 1. 交接结论

本轮已经完成 Studio 长任务主流程的关键行为修复，并完成两轮真实 Electron Desktop Workflow E2E：

- R5 验证从 Workflow 创建、发布、选择、Proposal 确认、子 Agent 会话、Human Gate 到最终完成的完整流程。
- R6 验证 Human Gate 等待期间停止整个 Desktop 托管进程树，重启后恢复同一 DAG，并只通过 Studio 批准 Gate 后自动续跑到终态。
- 最终全量 `npm run check` 和 `npm test` 均通过，共发现 745 个测试文件、6453 个测试用例。

但是，本轮修改仍处于高度混杂的 dirty worktree 中，尚未形成隔离 staged snapshot、独立提交和新 HEAD 的 clean verification。因此：

> 功能与真实 Desktop 验证已通过；发布工程收口尚未完成。接手者不得把当前状态直接宣布为 clean release baseline。

## 2. 开始前必须执行

```powershell
Set-Location C:\project\my-mate
git status --short
git branch --show-current
git rev-parse HEAD
git log -6 --oneline
git diff --check
git diff --cached --check
```

预期分支和 HEAD：

```text
codex/data-03-registry-governance
dd8d1b8daca1eb68db1df3e4d08ce53e62d83337
```

若 HEAD 已变化，不要强行恢复。先确认新增提交和工作区变化的来源，再更新本交接基线。

## 3. 必读文档与证据

按以下顺序阅读：

1. `docs/94-agent-dag-final-account-handoff-2026-08-04.md`
2. `docs/95-post-agentdag-workstream-priority-2026-08-04.md`
3. `docs/108-task-routing-notification-closure-2026-08-05.md`
4. `docs/109-multi-agent-collaboration-capability-assessment-2026-08-06.md`
5. 本文档
6. `output/desktop-workflow-production-e2e-20260807-r5/evidence.md`
7. `output/desktop-workflow-production-e2e-20260807-r6-post-restart/evidence.md`
8. `output/desktop-workflow-production-e2e-20260807-r6-post-restart/restart-evidence.json`
9. `docs/evidence/full-verification-20260807-post-r6-final/verification-report.md`
10. `docs/verification-evidence-index.json`

旧文档中的 AgentDag 通用控制流基线已经由提交 `cdc631ac` 和 `dd8d1b8` 收口，不要在没有新失败证据时重复开发旧控制流语义。本交接主要处理 `dd8d1b8` 之后尚未提交的 Studio、Auto DAG、Supervisor、Provider、Workspace 和 Desktop 候选改动。

## 4. 本轮已完成的行为修复

### 4.1 Direct Task 与 Auto DAG

- Direct Task 不再把模型提出的澄清问题误判为任务完成。
- 用户明确要求 Direct 或不要 DAG 时，禁止模型调用 `dag_propose`。
- Auto DAG 在存在恢复语义、并行依赖或 Human Gate 等需审查特征时，只生成 `review_ready` Proposal，不自动确认和执行。
- Workflow 新节点不再默认伪造 `expected_artifacts: ["agent-report"]`；没有真实文件交付契约的节点保持空数组。
- Provider 403、额度、billing、quota 等使用受限错误统一归类为 `provider_usage_blocked`，DAG 转为 `waiting_human`，而不是伪装成普通模型输出失败。

### 4.2 Reviewer 打回与唯一恢复动作

- Reviewer 打回后，Task Guide 进入 recovery 状态。
- 未被用户手动折叠过的右侧 Guide 自动展开。
- 页面只显示一个明确的 `Revise and retry` 主动作。
- 用户手动折叠后，后续局部刷新不会强制再次展开。
- 新旧 UI E2E 同时兼容旧中心 Guidance 和新版右侧 Task Guide Rail，但产品方向以右侧 Rail 为准。

关键实现位置：

- `apps/studio/src/app.js` 中 `recoveryAction`，当前约 20767 行。
- `apps/studio/src/app.js` 中 `taskRailNeedsImmediateAttention`，当前约 20956 行。
- `apps/studio/scripts/desktop-workflow-e2e.mjs` 中 Reviewer recovery surface 判断，当前约 618 行。
- `apps/studio/test/task-workspace-rail-ui.test.mjs` 中 recovery、手动折叠和抽屉导航回归。

### 4.3 子 Agent 抽屉导航

- 从子 Agent 抽屉点击进入完整 Task 时，先关闭事件流并移除旧抽屉 DOM。
- 修复旧抽屉覆盖目标页面、拦截鼠标操作的问题。

关键实现位置：

- `apps/studio/src/app.js` 中 `delegationDrawer?.remove()`，当前约 12800 行。

### 4.4 Conversation Timeline 候选实现

工作区还包含未提交的 Conversation Timeline 改动：

- `apps/studio/src/conversation-timeline-model.js`
- `apps/studio/test/conversation-timeline-model.test.mjs`
- `apps/studio/test/conversation-timeline-ui.test.mjs`

该实现按 `turn_request_id` 组织工具动作，支持历史/直播去重、只读工具折叠、失败步骤展开和子 Agent action 展示。它与后端 `ConversationActionRecord.turn_request_id` 穿线改动有关。接手者必须按 hunk 审计其完整依赖，不能只提交前端模型或只提交后端字段。

## 5. 真实 Desktop E2E 结果

### 5.1 R5：完整 Workflow 主流程

```text
Session: sess_20260807T105307825Z_000_ywbxs6
DAG:     agent_dag_8ff3cfc4-f1c5-4921-86f3-f78deb674d9a
Nodes:   11
Edges:   11
Result:  passed
```

已验证：

- 在真实 Desktop Workflow Editor 中生成、编辑、校验并发布 Workflow。
- 从 Workflow Library 选择已发布 Workflow。
- 生成 Proposal，并通过 `Approve & start` 启动 DAG。
- 查看父任务的 Agent Activity。
- 打开子 Agent 工作抽屉，再进入完整子 Task，并返回父 Task。
- Reviewer 首次打回后通过 `Revise and retry` 恢复。
- Human Gate 等待和批准。
- 11/11 节点完成。
- Reviewer 最终 `accepted`。
- 保留 8 个子 Session。
- 最终聚合一次成功，completion contract 为 `satisfied`。

证据目录：

```text
output/desktop-workflow-production-e2e-20260807-r5/
```

### 5.2 R6：Desktop 进程树重启恢复

```text
Session: sess_20260807T111347327Z_000_bqocn7
DAG:     agent_dag_bee35cd0-8e71-4612-9cb5-1ffd6e265b50
Gate:    agent_gate_b7c51e61-1006-460f-9dd6-e71a8eabf967
Result:  passed
```

验证序列：

1. Workflow 运行到 Reviewer rejection。
2. 使用真实 Desktop 鼠标点击 `Revise and retry`。
3. Reviewer 接受修订，DAG 到达 pending Human Gate，state revision 为 12。
4. 停止整个 Desktop 托管进程树，确认 6372、6374、9223 无监听。
5. 重启 Desktop，Control Plane、Studio、CDP 的 PID 全部变化。
6. 同一 DAG 恢复在 revision 12，同一 Gate 仍为 pending。
7. 不发送新的 Conversation 消息，只在 Studio 批准 Gate。
8. DAG 自动续跑并完成 11/11 节点，最终 revision 为 17。
9. Reviewer 为 `accepted`，8 个子 Session 被保留。
10. 最终聚合一次完成，completion contract 为 `satisfied`。

证据目录：

```text
output/desktop-workflow-production-e2e-20260807-r6-post-restart/
```

## 6. 必须保留的失败证据

以下目录不得删除、覆盖或重新包装成通过结果：

```text
output/desktop-workflow-production-e2e-20260807-r6-restart/
output/desktop-workflow-production-e2e-20260807-r6-restart-recovery/
output/desktop-workflow-production-e2e-20260807-r6-restart-recovery-r2/
output/desktop-workflow-production-e2e-20260807-r6-restart-recovery-r3/
```

它们分别证明：

- Reviewer recovery CTA 被折叠的 Guide 隐藏。
- E2E 仍依赖已退役的中心 Guidance selector。
- 子 Agent drawer 遮挡并拦截父 Task 导航。
- Gate waiting 的 pre-restart 状态被真实保留，测试按设计在批准前停止。

失败记录是缺陷归因和修复有效性的证据，不能用最终成功运行覆盖。

## 7. 最终全量验证事实

不可变副本：

```text
docs/evidence/full-verification-20260807-post-r6-final/command-results.json
docs/evidence/full-verification-20260807-post-r6-final/verification-report.json
docs/evidence/full-verification-20260807-post-r6-final/verification-report.md
```

结果：

```text
npm run check: passed, exit 0, 96535 ms
npm test:      passed, exit 0, 139086 ms
Test files:    745
Test cases:    6453
git diff --check: passed
```

注意：报告中的 `git.sha` 是 `dd8d1b8...`，但 `dirty=true`。这只能证明当前工作区候选组合通过，不能证明某个可复现提交通过。

外层 `npm run verification` 调用曾在约 8 分钟时由调用工具返回 timeout，但其子进程继续运行并完成；最终落盘的 check/test 命令均为 exit 0。接手者在 clean candidate 中重跑时，应给 verification 足够的超时，并确认没有遗留子进程后再判断结果。

## 8. 当前工作区风险

交接时工作区约有 123 个 tracked 文件被修改，另有大量 untracked 文件，`git diff --stat` 约为：

```text
18191 insertions, 1938 deletions
```

大型混合文件尤其危险：

```text
apps/studio/src/app.js
services/control-plane/src/app.ts
services/control-plane/src/agent-dag-runner.ts
services/control-plane/src/conversation-provider.ts
docs/verification-evidence-index.json
```

这些文件同时包含多个历史会话和多个功能批次的修改。禁止整文件暂存，必须逐 hunk 确认归属及依赖闭包。

`services/control-plane/data/**` 下还有本地运行数据和 E2E 生成的数据。它们不是实现代码，不得修改、暂存或提交。

工作区中还存在二进制缓存：

```text
services/artifact-worker/__pycache__/worker.cpython-313.pyc
```

不得把该缓存混入功能提交。处理它时也不得用会覆盖其他修改的批量清理命令。

## 9. 尚未完成的工作

### P0：隔离本轮候选改动

- 逐 hunk 审计 Direct Task、Auto DAG、Provider blocked、Supervisor、runtime facts、Studio recovery 和 E2E 修改。
- 画出每个功能的实现文件、测试文件和生成类型依赖闭包。
- 对混合大文件使用交互式或 patch 级暂存，禁止 `git add <whole-large-file>`。
- 排除本地数据、日志、临时目录、凭据、失败证据副本和其他会话改动。

### P0：构造可复现 staged snapshot

- 检查 `git diff --cached --check` 和 `git diff --cached --stat`。
- 从 staged snapshot 构造隔离 candidate worktree，而不是直接信任当前 dirty worktree。
- 在 candidate 中运行聚焦测试、Studio check、仓库 check/test 和 verification。
- 若 candidate 失败，先判断缺失依赖 hunk，不能直接把整个 dirty 文件补进去。

### P0：形成 clean release commit

- 提交应按可独立解释的功能边界拆分，至少不要把 Artifact Worker、Preview、Provider soak 和 Studio recovery 全塞进一个提交。
- 每个提交不得包含 Provider Key、Desktop bridge token、运行数据或机器私有路径。
- 最终候选 HEAD 必须在 clean worktree 中再次运行 `npm run verification`。
- 新报告必须满足 `git.sha=<new HEAD>`、`dirty=false`、`verification.status=passed`。

### P1：重新验证 Desktop release candidate

- 在 clean candidate 上至少重跑 R5 主流程。
- 必须重跑 R6 Gate waiting -> Desktop 全进程树重启 -> Studio 批准 -> 自动完成。
- 使用真实 Electron/CDP 鼠标和键盘输入，不得用浏览器页面或直接 API 替代用户操作。
- 失败时先保存截图、DOM 文本和结构化运行数据，再修实现并执行新一轮验证。

### P1：Evidence Index 不可变迁移

`docs/verification-evidence-index.json` 中仍有旧条目指向共享的可变路径 `output/verification/*`。旧文件已被后续 verification 覆盖，当前有 historical 条目哈希失配，原始内容无法恢复。

正确处理方式：

- 不得伪造旧哈希或用新文件哈希覆盖旧事实。
- 为旧条目增加明确的 `superseded`、`mutable_legacy_path` 或等价迁移语义。
- 新 verification 一律复制到带日期/批次的不可变目录后再登记。
- 索引迁移应做成独立提交并提供校验脚本测试。

## 10. 建议的 hunk 审计范围

优先审计：

```text
services/control-plane/src/app.ts
services/control-plane/src/conversation-provider.ts
services/control-plane/src/agent-dag-runner.ts
services/control-plane/src/agent-dag-supervisor.ts
services/control-plane/src/conversation-orchestration-claim.ts
services/control-plane/src/conversation-action-store.ts
services/control-plane/src/conversation-tools.ts
services/control-plane/src/conversation-turn-lease-store.ts
services/control-plane/src/types.ts
apps/studio/src/app.js
apps/studio/src/conversation-timeline-model.js
apps/studio/src/task-workspace-model.js
apps/studio/scripts/desktop-workflow-e2e.mjs
apps/studio/scripts/task-capability-desktop-e2e.mjs
apps/studio/test/task-workspace-rail-ui.test.mjs
apps/studio/test/conversation-timeline-model.test.mjs
apps/studio/test/conversation-timeline-ui.test.mjs
docs/verification-evidence-index.json
```

相关 OpenAPI 和生成类型必须成对检查：

```text
openapi/control-plane.openapi.yaml
packages/shared-types/src/generated/control-plane.ts
```

不要假定上面所有 diff 都属于同一批次；这只是需要核对的候选范围。

## 11. 验证命令建议

先运行聚焦回归：

```powershell
npm --prefix apps/studio run check
node --test apps/studio/test/conversation-timeline-model.test.mjs
node --test apps/studio/test/conversation-timeline-ui.test.mjs
node --test apps/studio/test/task-workspace-rail-ui.test.mjs

Push-Location services/control-plane
npm run check
node --import tsx --test --test-force-exit `
  test/conversation-dag-transition.test.ts `
  test/conversation-agent-loop.test.ts `
  test/conversation-turn-lease.test.ts `
  test/agent-dag-provider-block.test.ts `
  test/agent-dag-supervisor.test.ts `
  test/agent-dag-long-task-e2e.test.ts
Pop-Location
```

隔离 candidate 通过后运行：

```powershell
npm run check
npm test
npm run verification
```

Desktop E2E 的具体启动参数和环境变量应从脚本及现有证据中读取。不得把本机密钥写进文档或命令记录。

## 12. 严格禁止事项

- 禁止 `git reset --hard`。
- 禁止 `git checkout --`。
- 禁止 `git clean`。
- 禁止批量回滚、批量暂存或覆盖不明来源改动。
- 禁止直接修改、暂存或提交 `services/control-plane/data/**`。
- 禁止删除或覆盖 R5/R6 及其失败尝试证据。
- 禁止把 Provider Key、Desktop bridge token、系统凭据写入代码、文档、日志、截图或提交信息。
- 禁止把 dirty verification 宣布成 clean release baseline。
- 禁止通过直接 API 写状态或修改持久化 DAG JSON 制造 Desktop E2E 通过结果。

## 13. 完成标准

只有以下条件全部满足，才能宣布本批最终收口：

1. 本轮功能 hunk 归属和依赖闭包完成审计。
2. staged snapshot 不包含本地数据、凭据、缓存或其他会话改动。
3. 隔离 candidate 的聚焦测试、Studio check、`npm run check`、`npm test` 和 `npm run verification` 全部通过。
4. clean candidate 上的真实 Desktop R5 和 R6 通过，且失败尝试证据保留。
5. 创建边界清晰、可审查的提交。
6. 新 HEAD 的 clean verification 满足 SHA 一致和 `dirty=false`。
7. 新证据使用不可变目录并登记 SHA-256、大小和用途。
8. 旧可变 verification 索引完成诚实的 superseded 迁移，或明确登记为后续独立任务。

## 14. 可直接交给下一位 ChatGPT 的 Prompt

```text
请接手 C:\project\my-mate 中 My Mate Studio / AgentDag Desktop 候选改动的最终工程收口，并持续执行到完成或遇到明确阻塞。

开始前完整阅读：

1. docs/110-studio-dag-desktop-final-closure-handoff-2026-08-07.md
2. docs/94-agent-dag-final-account-handoff-2026-08-04.md
3. docs/95-post-agentdag-workstream-priority-2026-08-04.md
4. docs/108-task-routing-notification-closure-2026-08-05.md
5. docs/109-multi-agent-collaboration-capability-assessment-2026-08-06.md

交接基线：

- 分支：codex/data-03-registry-governance
- HEAD：dd8d1b8daca1eb68db1df3e4d08ce53e62d83337
- 工作区高度混杂，约 123 个 tracked 文件修改，另有大量 untracked 文件。
- 当前功能候选已通过 dirty-worktree 的 check/test 和真实 Desktop R5/R6，但尚未形成 clean release commit。

首先运行 git status --short、git branch --show-current、git rev-parse HEAD、git diff --check 和 git diff --cached --check。若状态不同，先归因，不得强制恢复。

已完成且不要重复开发：Direct Task 澄清不误完成；Direct/明确不要 DAG 时禁止 dag_propose；复杂 Auto DAG 只生成 review_ready Proposal；空文件契约不再伪造 agent-report；Provider 403/额度/billing/quota 转为 provider_usage_blocked 和 waiting_human；Reviewer 打回显示唯一 Revise and retry；右侧 Guide 自动展开但尊重用户手动折叠；子 Agent drawer 进入完整 Task 前正确关闭。

真实 Desktop R5 已完成 11 节点 Workflow 的创建、发布、Proposal、子 Agent、Reviewer recovery、Human Gate 和 11/11 完成。R6 已在 Gate pending 时停止完整 Desktop 进程树，重启后恢复同一 DAG，只在 Studio 批准 Gate 且不发送新消息，随后自动完成 11/11。证据位置见交接文档。

你的主要任务不是继续堆功能，而是：

1. 逐 hunk 审计本轮 Auto DAG、Supervisor、Provider blocked、Conversation Timeline、Studio recovery 和 Desktop E2E 修改。
2. 构造不依赖其他 dirty 改动的 staged snapshot 和隔离 candidate。
3. 在 candidate 中运行聚焦测试、Studio check、npm run check、npm test 和 npm run verification。
4. 在 clean candidate 上重新执行真实 Electron Desktop R5 和 R6。
5. 创建边界清晰的提交，并在新 HEAD clean worktree 中再次生成 verification。
6. 对旧 output/verification 可变索引设计 superseded/immutable migration，不得伪造已经失效的历史哈希。

禁止 git reset --hard、git checkout --、git clean、批量回滚和整文件暂存大型混合文件。不得修改或提交 services/control-plane/data/**。不得删除失败证据。不得泄露 Provider Key、Desktop bridge token 或其他凭据。Desktop E2E 必须使用真实 Electron/CDP 鼠标键盘操作，不得通过浏览器或直接 API 替代。

只有 hunk 审计、隔离候选回归、真实 Desktop R5/R6、可审查提交、新 HEAD clean verification 和不可变证据索引全部完成后，才能宣布最终收口。
```
