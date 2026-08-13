# Execution Strategy 闭环 — 实施与交接状态

生成日期: 2026-08-13
上游文档: `docs/118-execution-strategy-auto-delegation-dag-review-2026-08-13.md`
状态: **Batch A–F 已全部实现，控制平面 + Studio 测试已绿；剩余 Desktop / 根级 / Desktop E2E 待验证**
用途: 新会话的继续跟踪入口

---

## 0. 先读（新会话必读）

1. 本任务是 118 文档定义的实现。118 的 4 个后端缺口（GAP-1…GAP-4）与 6 个实施批次（Batch A–F）已经全部落地。
2. 代码已实现且测试通过，但**尚未提交**。worktree 里有约 378 项未提交变化，其中大量与本任务无关。**不要 `git add -A`，不要 `git reset --hard` / `git checkout --` / `git clean`，不要把无关改动混进提交。**
3. 继续跟踪时优先跑「§5 剩余待验证事项」，补齐 118 第 12 节的最终验收条件。
4. 所有验证命令见 §6；关键约束见 §7。

---

## 1. 目标回顾（一句话）

把 `execution_preference`（用户策略：auto / main_agent_only / workflow）与 `turn_execution_shape`（本轮事实：direct / delegated / durable_dag）彻底分开，使 Main Agent only 在所有入口硬性生效、Auto 的三态真实可达、UI 分开显示「用户策略」与「本轮路径」。

---

## 2. 已完成改动清单（按 Batch）

### Batch A — 先写失败测试（覆盖 15 项回归矩阵 R1–R15 的核心断言）
- `services/control-plane/test/conversation-dag-transition.test.ts`
- `services/control-plane/test/task-route-and-procedure-skill.test.ts`
- 覆盖：Single 硬阻塞、Auto 三轮跨 direct/delegated/durable_dag、Single 拒绝管理 API、direct 完成后可切下一轮策略。

### Batch B — GAP-1：Single 最高优先级覆盖（硬阻塞）
- `services/control-plane/src/app.ts`
  - `singleAgentBoundaryBlocked` 计算 + 门控 `providerDagProposalRequired`
  - `else if (singleAgentBoundaryBlocked)` 分支 → `session.status = "waiting_human"`、`latest_orchestrator_intent = "single_agent_boundary_blocked"`
- 语义：`direct` 不进入 DAG 判定，不构建 DAG context，不注入 Proposal contract。

### Batch C — GAP-2：接通 Auto temporary delegation
- `services/control-plane/src/types.ts` — `OrchestrationDecision.turn_execution_shape?: ExecutionShape`（约 4171 行）
- `services/control-plane/src/orchestration-protocol.ts` — `createOrchestrationDecision` 增 `turnExecutionShape` 参数（约 578/586 行）
- `services/control-plane/src/orchestration-policy.ts` — `evaluateOrchestrationPolicy` 计算并传递 `turnExecutionShape`（约 287/311 行）
- `services/control-plane/src/conversation-provider.ts` — `taskRouteUsesOrchestration` 增加 `turn_execution_shape === "delegated"` 分支（约 2632 行）
- `services/control-plane/src/app.ts` — `turnExecutionShape` 计算 + `projectConversationCapabilities` 按 shape 投射 + tool 过滤（约 8295–8404 行）
- 语义：delegated 允许委派工具但不强制 Proposal；durable_dag 才走 Proposal contract。

### Batch D — GAP-3：封闭管理 API 绕过
- `services/control-plane/src/task-execution-route.ts` — 共享 guard `assertTaskExecutionRouteAllowsOrchestration(session, action)`（约 97 行），throw `{ code: "single_agent_route_enforced" }`
- `services/control-plane/src/domain-error.ts` — `catalogFor` 增加 `single_agent_route_enforced` → 403 warning（约 102 行）
- `services/control-plane/src/app.ts` — guard 接入 dag-draft（21902）、confirm（22173）、supersede（22657）、fork（17954）、run/resume（17763）、`resolveAuthorizedAgentDag`
- `services/control-plane/src/routes/proposal-review-routes.ts` — guard 接入 proposal 创建（75）与 edit（221）
- 语义：读历史允许；写入/确认/执行拒绝，统一 403，无持久副作用。

### Batch E — GAP-4：修 route lock 生命周期
- `services/control-plane/src/task-execution-route.ts` — `taskExecutionRouteLocked` 状态锁列表由 `["running","completed","failed","cancelled"]` 改为 `["running","failed","cancelled"]`
- 语义：普通 direct 对话完成后允许切换下一轮策略；活动 Proposal/Run/DAG 期间仍锁定（`confirmed_proposal_id` / `latest_run_id` / `active_run_ids` 锁保留）。

### Batch F — UI 事实分层（Studio）
- `apps/studio/src/task-execution-route-model.js`
  - `taskExecutionRoutePreferenceLabel` direct → `"Main Agent only"`
  - `taskExecutionRouteLabel` direct → `"Main Agent"`；delegated → `Delegated · N agent(s)`（新增 `delegatedAgentCount`，过滤 human_gate/join/condition 等结构性节点）
- `apps/studio/src/app.js` — 5 处 `Single agent` 文案 → `Main Agent only`（菜单按钮、通知、原因、`taskStatusLabel` 的 direct 映射）
- DAG 图/依赖/Reviewer/Human Gate/产物/checkpoint 展示**未改动**，保持原样。

---

## 3. 验证状态（已完成，绿）

| 验证项 | 结果 |
|---|---|
| 控制平面 `npm test` | ✅ exit 0 |
| 控制平面 `npm run check`（tsc --noEmit） | ✅ 干净 |
| Studio `node --test test/*.test.mjs` | ✅ 276/276 |
| Studio `scripts/check.mjs` | ✅ 通过 |

---

## 4. 关键测试锚点（新会话排查用）

- `conversation-dag-transition.test.ts` — Batch B/C/D 三条红测（Single 硬阻塞、Auto 到 delegated、Single 拒管理 API）
- `task-route-and-procedure-skill.test.ts` — Batch E 红测（direct 完成后可切下一轮）
- `apps/studio/test/task-execution-route-model.test.mjs` — 标签 + delegated 计数
- `apps/studio/test/task-primary-path-simplification.test.mjs` — `Main Agent only` 菜单文案
- 共享 guard：`assertTaskExecutionRouteAllowsOrchestration`
- 错误码：`single_agent_route_enforced`（403，`domain-error.ts` catalog）

---

## 5. 剩余待验证事项（118 第 12 节最终验收尚未覆盖）

按优先级：

1. **Desktop check** — `npm --prefix apps/desktop run check`
2. **根级 check** — `npm run check`（含 shared-types / runtime-worker / api-gateway / cli / mobile / studio / desktop）
3. **根级 test** — `npm test`（含 shared-types / runtime-worker / api-gateway / cli / mobile）
4. **Desktop E2E 长任务**（118 第 9 节最后一段）：
   - Auto 简单请求（direct，无额外 DAG Provider 往返）
   - Auto temporary delegation（真实委派，delegated · N agents）
   - 并行调研 → join → 3 Reviewer → 最终报告（durable_dag，Proposal 人审）
   - 一次中断后 checkpoint 恢复（shape 稳定不漂移）

> 注意：R6「无额外 DAG Provider round」与 R11「checkpoint resume 复用原 shape」依赖真实 Provider 往返，单测只能覆盖到 decision 层面，E2E 才能最终确认。

---

## 6. 验证命令

```powershell
# 已完成
npm --prefix services/control-plane run check
npm --prefix services/control-plane test
npm --prefix apps/studio run check
cd apps/studio; node --test test/*.test.mjs

# 剩余待跑
npm --prefix apps/desktop run check
npm run check
npm test
```

---

## 7. 关键约束（必须持久，禁止破坏）

**Git / 工作区**
- 禁止 `git reset --hard`、`git checkout --`、`git clean`、`git add -A`。
- 禁止覆盖/提交与本任务无关的 worktree 改动。
- 禁止提交：Provider secrets、cookies、Desktop runtime 数据、`services/control-plane/data/**`、`__pycache__`、`.pyc`、临时日志、旧失败 E2E 证据、用户截图。

**设计红线（118 第 10 节，禁止删除/削弱）**
- `task_execution_route`（用户偏好）与自动 decision 分离；一轮结果不覆盖偏好。
- checkpoint route profile + preference timestamp / Proposal signature 校验（防止 shape 漂移与陈旧快照）。
- schema 过滤 + 执行 guard 双层保护（模型与内部 API 都拦）。
- Proposal 人工确认、compile 后再 run。
- DAG 图、Reviewer、Human Gate、产物、checkpoint（核心差异化）。
- Direct fast paths（简单请求零额外 Provider 路由）。

**既有实现红线（不得回归）**
- first-byte timeout / body-chunk replay；`throwIfProviderStreamError`；early selected-model assertion。
- Agent DAG cross-record invariants；Planner structural validation。
- 401/403 fail-closed；circuit breaker + half-open；checkpoint resume lineage。
- Web SSRF / private-host protections。

---

## 8. 交接给新会话的简短指令

> 从 118 的 Batch A–F 继续：代码已全部实现，控制平面与 Studio 测试已绿。请先跑 §5 剩余项（Desktop check → 根级 check → 根级 test → Desktop E2E），补录证据到 `docs/evidence/`，并核对 §7 约束未被破坏。不要提交任何与本任务无关的 worktree 改动。
