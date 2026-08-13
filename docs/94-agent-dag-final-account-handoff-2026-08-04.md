# AgentDag 最终收口账号交接

日期：2026-08-04

仓库：`C:\project\my-mate`

分支：`codex/data-03-registry-governance`

最终 HEAD：`dd8d1b8daca1eb68db1df3e4d08ce53e62d83337`

总体状态：AgentDag 通用控制流已经完成最终收口。Desktop R6、重启恢复、隔离候选
回归、边界提交和最终 clean-HEAD verification 均已通过。

## 1. 接手结论

下一位 ChatGPT 不需要继续开发或重新证明本批 AgentDag 控制流语义，除非出现新的、
可复现的失败证据。

本批已经完成：

- AgentDag 控制不依赖特定 Agent 名称或 Reviewer 角色。
- 任意 Agent 节点可声明 `requires_upstream_evidence`。
- 需要证据但没有 `depends_on` 的节点在 Proposal 编译阶段被拒绝。
- 任意 Agent 可通过结构化输出、`outcome_path` 和显式 Edge 选择分支。
- `blocked` 是正式可路由 outcome。
- blocked 有匹配 Edge 时继续执行，无匹配 Edge 时等待干预。
- 显式 DAG 路由优先于旧 Reviewer 自动返工兼容逻辑。
- Reviewer 的 Prompt、修复、解析和运行时 Schema 使用同一有效输出契约。
- Human Gate 等待时后继节点保持 `queued`，批准后自动恢复。
- 未选分支进入 `skipped`，显式 End 节点确定性完成。
- Desktop 重启后 Gate、节点和执行次数可以从持久状态恢复。

## 2. 不可变提交基线

实现与证据提交：

```text
cdc631acfe5c2ff3abce7050aef7d76922ee95c8
feat(control-plane): close AgentDag control-flow routing
```

该提交包含 27 个文件，`2074` additions、`33` deletions，边界包括：

- AgentDag runner、orchestration store、protocol 和 Edge condition；
- `dag_propose` 的 Edge、entry policy 和 outcome 配置；
- 新增 `services/control-plane/src/agent-reviewer-contract.ts`；
- AgentDag 聚焦测试；
- docs/89 至 docs/93；
- R5/R6 脱敏 Desktop 证据和 evidence index。

最终状态记录提交：

```text
dd8d1b8daca1eb68db1df3e4d08ce53e62d83337
docs: record AgentDag final verification
```

当前分支 HEAD 必须保持为 `dd8d1b8daca1eb68db1df3e4d08ce53e62d83337`，除非接手人
明确开始新的工作批次。

## 3. Desktop R6 验收事实

通过的全新 Session：

```text
Session:  sess_20260804T114555495Z_000_it5cnl
Proposal: prop_20260804T114749437Z_000_efq010
DAG:      agent_dag_c1df1589-51a9-440d-bcff-527fc66694f4
Gate:     agent_gate_77c78efe-1ad3-4a24-aa57-49182fd5f31b
```

精确拓扑：

```text
decision/fast_path -> fast_path/input
decision/escalate -> approval_gate/input
approval_gate/success -> specialist_decision/input
specialist_decision/direct -> direct_end/input
specialist_decision/remediate -> remediation/input
remediation/success -> final_end/input
```

实际选择的路线：

```text
decision=escalate
fast_path=skipped
approval_gate=waiting_human -> approved
specialist_decision=remediate
direct_end=skipped
remediation=completed
final_end=completed
```

关键验收结果：

- Proposal 恰好 7 个节点、6 条显式 Edge。
- 没有 inferred `role_*` 节点。
- `decision` 只运行一次。
- Gate waiting 时后继保持 queued。
- Gate waiting 期间重启真实 Electron Desktop 后状态正确恢复。
- 重启后没有发送新会话消息，只在 Studio 中批准 Gate。
- 批准后 DAG 自动续跑到 `7/7 completed`。
- `fast_path`、`direct_end` 均为未选 sibling，模型运行次数为 0。
- Durable event 最终 sequence 为 32，事件为 `run.completed`。

## 4. 证据入口

主要证据目录：

`docs/evidence/agent-dag-control-flow-e2e-20260804/`

关键文件：

- `r6-proposal-review-ready.png`
- `r6-human-gate-waiting.png`
- `r6-recovered-waiting.png`
- `r6-gate-approved-auto-run.png`
- `r6-terminal-run-book.png`
- `r6-evidence.json`
- `r6-evidence.md`
- `r6-first-preparing-conversation.png`

`r6-first-preparing-conversation.png` 是第一次不完整尝试的历史失败证据，明确标记为：

```text
evidence_role=historical_incomplete_attempt
used_as_pass_evidence=false
```

所有 R5/R6 证据的 SHA-256 和大小记录在：

`docs/verification-evidence-index.json`

最终审计结果：2 个 AgentDag evidence entries、13 个 artifacts，所有 committed blob 的
SHA-256 和大小均匹配。

## 5. 最终 verification

最终 verification 在 clean detached worktree 中执行：

`C:\project\my-mate-agentdag-final2`

执行命令：

```powershell
npm run verification
```

最终结果：

```text
HEAD:       dd8d1b8daca1eb68db1df3e4d08ce53e62d83337
dirty:      false
status:     passed
test files: 134
test cases: 867
check:      exit 0, 91304 ms
test:       exit 0, 130433 ms
```

报告已同步到主工作区：

- `output/verification/command-results.json`
- `output/verification/verification-report.json`
- `output/verification/verification-report.md`

最终文件摘要：

```text
command-results.json
sha256=05d62564eb322cc60b5e56a50ed29c053a793db2bf10e0936ba276f169707030
size=593

verification-report.json
sha256=def338511a235e9341f298e8bd1b59aa1b68b7892e18e878363ba35c0b650788
size=1279

verification-report.md
sha256=369a3d7bc3fb662d51b6815df232d2a651b4870eefbab5818a9c123218393125
size=686
```

## 6. 已保留的失败记录

不能删除或重新包装以下历史失败：

1. 第一次 Desktop R6 停在 `Preparing conversation...`，没有有效 Session，不算通过。
2. 隔离候选第一次 `npm run check` 因缺少 candidate-only `node_modules` junction 停止，
   归类为环境设置失败。
3. Terra 的另一组候选全量命令触发 120 秒工具调用上限，随后出现 `EPIPE`；没有捕获
   到断言失败，归类为测试执行环境超时。
4. 隔离显式 End 测试曾暴露夹具隐式依赖 dirty worktree state projection，夹具已收窄
   为只验证 structured outcome 到 End 的路由。

这些失败均未被删除。最终通过结果来自修正环境或测试边界后的独立 clean run。

## 7. 工作区边界

主工作区仍包含大量其他历史会话的 tracked/untracked 修改。这些修改不属于 AgentDag
最终收口提交，接手人必须继续保留。

禁止执行：

- `git reset --hard`
- `git checkout --`
- `git clean`
- 批量回滚、批量暂存或批量删除

禁止修改或提交：

- `services/control-plane/data/**`
- 本地浏览器预览数据和运行日志
- Provider Key、Desktop bridge token 或其他凭据
- R4 失败运行产物
- 与当前新任务无关的 Provider、long-task、Workspace、Preview、Studio 改动

开始新工作前必须运行：

```powershell
git status --short
git log -3 --oneline
git diff --cached --check
```

逐个检查相关文件 diff，不得把 dirty worktree 当成同一功能批次。

## 8. 后续工作建议

AgentDag 本批没有阻塞项。下一位 ChatGPT 应根据用户的新目标开启独立批次，不要继续
修改已经收口的控制流，除非出现新的可复现证据。

Provider、long-task、Workspace、Studio 和 Preview 的后续批次已经按依赖关系登记在
`docs/95-post-agentdag-workstream-priority-2026-08-04.md`。该文档是新的执行顺序和
状态入口，但不会改变本批 AgentDag 已完成结论。

可独立排期但不属于本批的问题：

- verification report 的通用 `desktop_e2e` 字段仍面向 production-incident 输出；
  AgentDag R5/R6 证据当前通过 `docs/verification-evidence-index.json` 绑定。
- 主工作区其他 Provider、long-task、Workspace、Studio 和 Desktop Preview 修改仍需按
  各自功能边界审计、测试和提交。
- 两个 clean verification worktree 和一个旧 candidate worktree仍保留在
  `C:\project\`，删除前必须确认不再需要其中的 ignored output 证据。

## 9. 接手步骤

1. 阅读本文。
2. 阅读 `docs/89-agent-dag-control-flow-closure.md`。
3. 阅读 `docs/93-agent-dag-final-closure-tracker-2026-08-04.md`。
4. 核对当前分支和 HEAD。
5. 查看 `output/verification/verification-report.json`。
6. 查看 R6 terminal Run book 和 structured evidence。
7. 运行 `git status --short`，确定新任务涉及的文件边界。
8. 为新任务建立独立计划、测试和提交，不混入 AgentDag 已完成提交。

## 10. 可直接交给下一位 ChatGPT 的 Prompt

```text
请接手 C:\project\my-mate 的后续工作。

开始前完整阅读：
1. docs/94-agent-dag-final-account-handoff-2026-08-04.md
2. docs/89-agent-dag-control-flow-closure.md
3. docs/93-agent-dag-final-closure-tracker-2026-08-04.md

当前分支：codex/data-03-registry-governance
当前最终 HEAD：dd8d1b8daca1eb68db1df3e4d08ce53e62d83337

AgentDag 通用控制流已经完成最终收口，不要重复开发。实现与证据提交为
cdc631acfe5c2ff3abce7050aef7d76922ee95c8，最终状态提交为
dd8d1b8daca1eb68db1df3e4d08ce53e62d83337。

Desktop R6 已通过 7 节点、6 Edge、Human Gate waiting、Desktop 重启恢复、批准后
自动续跑、sibling skipped、Agent 不重复执行和 7/7 completed。证据位于
docs/evidence/agent-dag-control-flow-e2e-20260804/，索引位于
docs/verification-evidence-index.json。

最终 clean-HEAD npm run verification 已通过：git.sha=dd8d1b8d...、dirty=false、
134 个测试文件、867 个用例。报告位于 output/verification/。

主工作区仍有大量其他历史会话的未提交修改。禁止 git reset --hard、git checkout --、
git clean、批量回滚或批量暂存。禁止修改或提交 services/control-plane/data/**，禁止把
Provider Key、Desktop bridge token 或其他凭据写入代码、文档、日志或提交。

开始新任务时先运行 git status --short，逐个检查相关文件 diff，只处理用户新指定的
功能边界。除非出现新的可复现失败证据，不要重新开启 AgentDag 控制流开发。
```

## 11. 本文档提交说明

本文档是在最终 verification 之后创建，当前故意不提交。这样可以保持
`output/verification/verification-report.json` 指向最终 HEAD `dd8d1b8d...` 且
`dirty=false` 的事实。

如果下一位执行者决定提交本文档，提交后 HEAD 会变化，必须在新的 clean worktree 中
再次运行 `npm run verification`，并让新报告的 `git.sha` 与新 HEAD 一致。
