# AgentDag 收口后的工作流优先级

日期：2026-08-04  
仓库：`C:\project\my-mate`  
分支：`codex/data-03-registry-governance`  
起始 HEAD：`dd8d1b8daca1eb68db1df3e4d08ce53e62d83337`

## 1. 当前判断

AgentDag 通用控制流已经完成，不重新开发 entry、outcome、Edge、blocked、Human Gate、
sibling skipped、显式 End 或 Reviewer 兼容语义。

接下来需要处理的 Provider、long-task、Workspace、Studio 和 Preview 并不是五个彼此独立
的平行功能。正确依赖顺序是：

```text
Auto DAG 意图保真
  -> Provider 与长任务持续执行
  -> Workspace 授权和 Task 投影
  -> Conversation-first Studio + 静态 Preview
  -> TW-05 监督式开发服务器 Preview
```

当前工作区包含 80 多个 tracked 修改文件和大量 untracked 文件。以下多个修复已经存在
于 dirty worktree，但尚未在隔离候选版本中证明可独立提交。每一批必须先审计归属，再
测试和提交，不能继续叠加成一个大提交。

## 2. 优先级总表

| 顺序 | ID | 优先级 | 批次 | 当前状态 | 主要原因 |
| ---: | --- | --- | --- | --- | --- |
| 1 | `NEXT-P0-A` | P0 | Auto DAG 意图保真与可执行 Proposal | 实现与聚焦回归通过；待隔离候选及 Desktop 双层验收 | R12/R14/R15 有真实失败证据，是后续长任务测试的前置条件 |
| 2 | `NEXT-P0-B` | P0 | Provider resilience 与 long-task 自动持续执行 | 未开始 | 计划正确后，才有意义验证自动续跑、错误透明度和恢复 |
| 3 | `NEXT-P0-C` | P0 | Workspace 授权、Change Set 与 Task 投影 | 未开始 | 长任务写入和 Preview 所有权依赖这条链 |
| 4 | `NEXT-P1-D` | P1 | Conversation-first Studio 与静态 Electron Preview | 未开始 | TW-01 至 TW-04 已实现但仍未形成 clean-HEAD 批次 |
| 5 | `NEXT-P1-E` | P1 | TW-05 监督式开发服务器 Preview | 未开始 | 真实新功能，必须建立在静态 Preview clean baseline 上 |
| 6 | `NEXT-P2-F` | P2 | 独立 Luna 回归、证据治理与兼容观察 | 外部条件/时间窗等待 | 不阻塞前五批，但不能伪造通过 |

## 3. 第一批：Auto DAG 意图保真

### 3.1 历史失败事实

以下证据必须保留，不能删除或改写为成功：

- `docs/evidence/desktop-auto-dag-long-task-e2e-20260802/`
  - R12 把用户要求的 5 个 Agent 压缩成 3 个串行 Agent；
  - `routing_mode=inherit` 没有继承 KIMI/k3；
  - Provider HTTP 503 被二次 output contract 错误覆盖；
  - 用户声明的无外网、无 Workspace 写入没有约束编译后的权限面。
- `docs/evidence/2026-08-03-auto-dag-r14-terra/`
  - 6 个明确角色被压缩为 3 个 Agent；
  - 节点 outcome 和 deliverables 使用重复的通用文本。
- `docs/evidence/2026-08-03-auto-dag-r15-terra/`
  - 6 个角色和差异化契约已经恢复；
  - `architecture`、`implementation` Agent binding 缺失被正确报告；
  - 依赖图仍是线性链，没有实现 Architect 后 Frontend/Core 并行及后续 join。

### 3.2 当前 dirty worktree 中已经存在的候选修复

已有实现和自动化测试表明以下方向已经落地，但尚未完成隔离收口：

- 英文数字词和显式 Agent 数量识别；
- 显式角色和 Agent ID 保留；
- 不同角色生成不同 objective、input、output、deliverables、acceptance 和 verification；
- 软件交付拓扑生成 Architect -> Frontend/Core 并行 -> Test/Documentation -> Review；
- `evaluateExplicitDagIntentConformance` 在确认前阻止节点、Agent ID 和依赖压缩；
- `routing_mode=inherit` 使用 Session/Orchestrator route，pinned Agent 保持 pinned；
- Provider 失败优先于 output contract validation；
- Supervisor 接管已确认但未 dispatch 的长任务。

主要涉及：

- `services/control-plane/src/app.ts`
- `services/control-plane/src/orchestration-protocol.ts`
- `services/control-plane/src/planner/rule-based.ts`
- `services/control-plane/src/planner/local-semantic.ts`
- `services/control-plane/src/planner/node-contract.ts`
- `services/control-plane/src/agent-dag-supervisor.ts`
- `services/control-plane/src/agent-role-policy.ts`
- `services/control-plane/src/conversation-orchestration-claim.ts`
- `services/control-plane/src/agent-dag-runner.ts`
- `services/control-plane/test/planner.test.ts`
- `services/control-plane/test/conversation-dag-transition.test.ts`
- `services/control-plane/test/agent-orchestration.test.ts`
- `services/control-plane/test/agent-dag-provider-block.test.ts`
- `services/control-plane/test/agent-dag-supervisor.test.ts`

这些文件同时包含其他批次改动，不能整文件暂存。

### 3.3 第一批仍需确认或修复

- [ ] 逐 hunk 确认上述候选修复的完整依赖闭包。
- [x] 确认用户显式“无外网、无 Workspace 写入、无命令工具”等约束进入 Proposal 和
      compiled permission ceiling；存在差异时必须阻止确认。
- [ ] 明确缺失 `architecture`、`implementation` binding 的产品策略：使用真实已发布
      Agent、由用户在 Review plan 中分配，或提供受控默认 Agent；不得静默替换。
- [ ] capability gap 必须对照用户原始意图，而不是只检查 Planner 保留下来的节点。
- [ ] 聚合报告中的 Provider/model、工具和节点状态必须来自 canonical runtime facts。
- [ ] 使用 R12、R14、R15 原始 Prompt 建立确定性回归夹具。
- [ ] 构造隔离候选版本，并由 Terra 完成聚焦回归。
- [ ] 由 Terra 使用真实 Desktop 重新执行：
  - 无缺失 binding 的完整成功链；
  - 有真实 capability gap 的 fail-closed Proposal review 链。
- [ ] 保存新的替代证据，但继续保留第一次失败记录。
- [ ] 创建仅包含本批的提交并在新 HEAD 上运行 clean verification。

第一批聚焦命令：

```powershell
Push-Location services/control-plane
npm run check
node --import tsx --test --test-force-exit `
  test/planner.test.ts `
  test/conversation-dag-transition.test.ts `
  test/agent-orchestration.test.ts `
  test/agent-dag-long-task-e2e.test.ts `
  test/agent-dag-provider-block.test.ts `
  test/agent-dag-supervisor.test.ts `
  test/agent-dag-workspace-authorization.test.ts `
  test/task-workspace-projection.test.ts
Pop-Location
```

## 4. 第二批：Provider 与长任务持续执行

目标是确认正确 Proposal 被批准后，Orchestrator 能持续运行到终态，并以真实 Provider
错误和 checkpoint 状态解释失败。

- [ ] 收口 `providerFetchWithRetry` 的 retryable/non-retryable/attempt ceiling 行为。
- [ ] 收口 Conversation continuation、checkpoint、resume、turn identity 和幂等性。
- [ ] 收口 Provider 配置错误、网络错误、HTTP 错误和 resume-limit 的主错误优先级。
- [ ] 验证确认后 Supervisor 自动接管，不需要用户询问进度。
- [ ] 验证 Desktop/Control Plane 重启后任务继续且已完成节点不重复执行。
- [ ] 验证 reported usage 与 estimated usage 不混用。
- [ ] 审计 Kimi fault matrix、两小时 soak 和 memory reanalysis 工具后形成独立提交。

Kimi 不返回 streaming input usage 是 Provider 协议边界。现有两次两小时运行可以证明
功能和内存稳定性，但总体 reported-token acceptance 必须继续保持 `blocked`；重复付费
soak 不能消除这个协议缺口。

## 5. 第三批：Workspace 授权和 Task 投影

- [ ] write-ready DAG frontier 在执行前进入可恢复的 Workspace authorization Gate。
- [ ] 未提升 binding 时批准 Gate 仍然 fail closed。
- [ ] binding 获得 sandbox-write 后节点自动 requeue，不重复成功写入。
- [ ] Docker/Workspace interruption 保留真实错误并生成一个可操作 Gate。
- [ ] Change Set apply、binding repair 和 checkpoint settlement 幂等。
- [ ] Task-owned notice、文件和 outputs 不泄露到其他 Task。
- [ ] Task Guide 和 Agent changed files 来自 canonical DAG、path claim 和 Change Set。
- [ ] Preview owner 必须解析到同 Workspace 的 root Task 且拥有 active binding。

该批通过后，Studio 和 Preview 才有稳定的服务端真源。

## 6. 第四批：Studio 与静态 Preview

`TW-01` 至 `TW-04` 已有实现和 2026-08-01 Electron 证据，但这些证据绑定旧 dirty
baseline，不能直接作为新候选提交的放行依据。

- [ ] Conversation 保持中心主表面并自动跟随最新消息；用户向上滚动时暂停自动滚动。
- [ ] Agent delegation、Run book 和关键时间线按一个可折叠组原位更新。
- [ ] Guide 使用真实 DAG 节点，Outputs 区分 final 与 supporting。
- [ ] Proposal、Human Gate、失败和恢复入口使用 canonical 状态。
- [ ] Task detail 使用紧凑摘要，点击后以 drawer 展开完整步骤和上下文。
- [ ] 静态 HTML Preview 使用 task-owned `WebContentsView` 和同一可观察页面会话。
- [ ] 验证 reload、desktop/mobile、expand、Console、network failures 和 close。
- [ ] 验证 modal、Agent drawer、task switch 时 native surface 正确 unmount。
- [ ] 验证 Desktop 重启后 Preview 为 stale，必须显式 reopen。
- [ ] 验证 390 x 844 和 360 x 800 没有横向溢出或遮挡。
- [ ] 生成新的 Desktop E2E 证据，并在 clean candidate 上运行 Studio/Desktop/仓库回归。

## 7. 第五批：TW-05 监督式开发服务器 Preview

该批是真正的新功能，不得与静态 Preview 收口混在同一提交。

- [ ] 只识别受支持 manifest、package manager 和 allowlisted preview scripts。
- [ ] 命令和 working directory 由可信 Desktop 端解析，不接受模型任意 shell。
- [ ] 分配 Task-owned loopback port、child process group 或 Windows Job。
- [ ] 实现 bounded readiness、stdout/stderr、restart、timeout 和 process-tree cleanup。
- [ ] readiness 通过后才注册 exact origin，不放宽公共 SSRF 策略。
- [ ] Studio 提供 Start、Restart、Stop 和紧凑 server-log 状态。
- [ ] Agent 和 Studio 操作同一 task-owned page session。
- [ ] Desktop 重启后 orphan 进程和 session 标记为 stale，不谎报 live。
- [ ] 完成 injection、path escape、port adoption、cross-task、origin escape、secret
      redaction 和 orphan cleanup 安全测试。
- [ ] 使用受支持 Vite fixture 完成真实 Desktop E2E。

## 8. 第六批：独立验收和治理

- [ ] Luna 可用时执行独立 Luna 回归；不得用其他模型替代后保留 Luna 标签。
- [ ] 修正 evidence index 中指向旧 `output/verification/*` 哈希的过期 baseline 条目。
- [ ] 每个新批次的 verification report 必须满足 `git.sha` 等于该批 HEAD、
      `dirty=false`、`verification.status=passed`。
- [ ] 通用 verification 的 `desktop_e2e` 字段与按场景 evidence index 保持清晰边界。
- [ ] 兼容观察窗口到期前不删除 legacy Run/Profile/Workflow 读取字段。

## 9. 执行与提交规则

设计、实现、diff 归属和代码修复由 Sol 负责。聚焦测试、全量回归、Desktop E2E 和
证据采集由 Terra 负责。测试 Agent 不修改被测实现。

每一批都按以下顺序执行：

1. 运行 `git status --short` 并审计相关文件现有 diff。
2. 明确本批文件和 hunk 边界。
3. Sol 完成设计审查与必要修复。
4. Sol 完成确定性聚焦测试。
5. 构造隔离 candidate，不依赖 dirty worktree 的其他修改。
6. Terra 在 candidate 上重新运行聚焦和全量测试。
7. Terra 完成该批真实 Desktop smoke/E2E。
8. 脱敏证据、计算 SHA-256/大小并登记 evidence index。
9. 创建一个边界清晰的提交。
10. 在新 HEAD 的 clean worktree 中运行 `npm run verification`。

始终禁止：

- `git reset --hard`
- `git checkout --`
- `git clean`
- 批量回滚、批量暂存或覆盖无关修改
- 修改或提交 `services/control-plane/data/**`
- 删除 R4、R12、R14、R15 或第一次 R6 的失败证据
- 在代码、文档、日志、截图或提交中写入 Provider Key、Desktop bridge token 或凭据

## 10. 当前执行断点

`NEXT-P0-A` 的权限意图缺口及 compiler 绕过已经修复。Planner、Proposal 确认和 direct
compile 使用同一套 fail-closed 约束；显式空 `allowed_tools` 保持 deny-all。Sol 聚焦回归
通过，Terra 独立执行第 3.3 节八文件门禁为 130/130 通过；compiler 补丁后的独立回归为
64/64 通过。

本批仍未形成隔离候选、未暂存、未提交，也尚未完成两层 Desktop 验收，因此 R12、R14、
R15 继续保留为历史失败或阻塞证据，不标记为通过。下一步先审计和收口 `NEXT-P0-B`；在
进入发布候选前，仍必须完成本节剩余的原始 Prompt 门禁、Desktop 双层验收和 clean-HEAD
verification。
