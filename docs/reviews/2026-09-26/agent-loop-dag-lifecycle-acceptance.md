# Agent Loop / DAG 联合生命周期验收

日期：2026-09-26（Asia/Shanghai）
基线：`a76bdee`；分支：`codex/long-task-release-candidate-20260812`。

最终联合矩阵 **10/10 组通过（3 个真实 Electron 场景 + 249 个后端测试）**。本轮修复了派工恢复误判和 Windows 写入误报成功；Windows 助手间歇静默退出的触发条件仍未确定，不能据此宣称生产稳定性问题全部解决。

本轮由 3 个 GPT-5.6 Terra 子 Agent 分别补派工恢复、DAG 状态交接和 Electron 用例，主 Agent 复核断言、修复共享判定逻辑、执行桌面恢复验收和全量回归。测试使用隔离数据目录、独立端口及本地确定性 Provider，不读取日常模型凭据、不改写日常会话、不替用户批准待处理授权。

状态判断分三层：主 Agent 回复结束只代表该回合结束或完成了可靠派工；DAG 必须等依赖、子任务与汇总进入真实终态；生成物还可能处于“Changes ready to apply”。不能把这三层用一个“模型停止输出”信号替代。本轮断言同时检查持久化状态、派工次数和桌面显示。

## 发现并修复的缺陷

### 1. 旧成功记录掩盖新失败

原有恢复判定收集所有成功 Action 的 `tool_name + idempotency_key`；一旦同键出现过成功，后续真正的派工失败也会被过滤。这样会让完成契约误以为没有待解决失败。

现在两个完成契约入口共用 `hasSuccessfulDelegationRetry`：必须是失败结束后创建的成功 Action；同毫秒按已有 Action ID 中的时序区分。失败 Action 保留作为审计记录，只对有对应恢复证据的失败解除阻塞。

### 2. 无有效派工回执也被认为恢复成功

原判断只检查 Action 状态或工具结果的 `is_error`，未检查其 `ok` 和 DAG 回执。回归用例构造的 `status=succeeded / ok=false`、空白 `dag_id` 都能错误消除失败。

现在要求持久化 Action 同时满足 `status=succeeded`、`result.ok=true`、非空 `dag_id`、同一工具和上述时间顺序；变更重试键时仍只允许已验证的角色修正路径，不能凭无关任务成功掩盖原任务失败。

### 3. Windows 写文件助手缺少正向完成回执

加强桌面用例后，复现了一次写文件工具返回成功，但对应隔离目录里没有文件的情况。事务记录在计算文件哈希时已经得到 `null`，后续重试则回放此前的“成功”。DAG 最终正确进入缺少交付物的人工 Gate，并非无原因挂起。

旧 Windows 写入助手只判断子进程退出码。新增反例证明：子进程退出 `0`、没有执行回执时，原实现会错误报告成功。现为每次调用生成独立随机回执，原生写入操作完成后才能回传；缺失或不匹配都报错，不能登记为成功。保留原有目录句柄固定、禁止链接及原子重命名措施。

加上回执后，联合矩阵再次遇到同类故障，事务明确记为失败：`status=0 signal=none error=none acknowledgement=missing stdout_bytes=0 stderr_bytes=0`。这次没有成功事务或成功幂等回放。新增集成回归也通过真实工作区事务入口模拟该结果，连续两次同 key 调用均失败，隔离目录无目标文件。

该修复关闭“无完成证据也算成功”的缺口，**没有解释 Windows 助手为何偶发提前退出**。相同代码单独重跑 Electron DAG 流程可以生成文件并预览；普通 Node、Electron-as-Node 的 import/tsx CLI 启动探针也均成功。不能把原因直接归为 Norton，不能将一次重跑成功解释为间歇故障已根治，也不能承诺防止其他进程在完成后删除文件。

### 4. 旧桌面验收脚本与新 UI 不一致

- 默认隐藏测试数据后，恢复脚本仍直接寻找被隐藏的测试模型。现通过隔离应用里的 **Show in lists** 按钮显式显示测试记录，保留 fixture 标记。
- DAG 能力不足状态的 UI 已变为 **Needs your decision**，旧脚本仍断言旧文案。更新到当前状态，同时保留数据库 `waiting_human / blocked` 及“不自动重复派工”的断言。
- 恢复测试新增自启动隔离 Electron 的入口，避免依赖已打开的日常实例；端口占用时拒绝启动。

## 核心不变量及验收层次

| 场景 | 必须满足的不变量 | 层次 |
|---|---|---|
| 角色绑定失败后换重试键 | 只建立一个持久化 DAG；旧角色错误不阻塞已成功修正的派工 | Provider loop + 真实工具/存储集成 |
| 先成功、后失败，同重试键 | 后续失败仍为未解决；不得返回任务已完成 | 完成契约回归 |
| 无效成功回执 | `ok=false`、空 DAG ID 不能解除失败 | 完成契约回归 |
| Windows 写入子进程静默退出 | 退出码为 0 但没有匹配本次调用的完成回执时，必须报告失败 | 子进程协议回归 + 真实 Windows 文件写入 |
| 否定“等待批准”后又提出真实等待 | 否定句不误杀；后续无结构化证据的批准声明仍被拒绝 | HTTP / streaming Provider 路径 |
| 并行分支完成后等待 Gate | Gate 解除不重跑已完成分支；全部依赖满足才汇总，汇总只执行一次 | DAG Runner + 持久化存储集成 |
| 并行执行中取消 | barrier 确保两个真实子 turn 同时已启动；二者收到中止信号，node/AgentRun/Session 全部取消，lease 释放；未就绪汇总不能派工 | DAG Runner 集成 |
| 服务进程重启 | 复用已有结果、回执与预算；过期 owner 不能覆盖新执行 | 实际子进程及存储恢复测试 |
| 主回复结束、子 DAG 尚在运行 | 子任务继续执行；切换/创建任务不能取消原 DAG | 真实源代码 Electron + 本地 Provider |
| 产出文件 | Files 能找到真实 Change Set 文件，并打开内容预览 | 真实源代码 Electron |
| 人工 Gate 批准/拒绝 | 批准前不继续；按钮决定正确持久化，批准后完成/拒绝后失败 | 真实源代码 Electron，鼠标输入 |
| 断网、刷新、重启服务、竞争 Continue | 原任务恢复；仅一次有效恢复执行；最终状态停止显示运行 | 真实源代码 Electron，鼠标/键盘输入及断网注入 |

## 可重复执行

从仓库根目录运行：

```powershell
npm run desktop:resilience
```

该命令运行三个隔离 Electron 场景和相关后端状态/恢复用例。测试模型为本地 fixture。各组日志实时落盘到本次 `output/desktop-resilience-matrix/<stamp>/`，最终生成 `report.json` 和 `report.md`。UI 包装器核对当前子进程返回的证据路径与隔离端口，不能从“最新目录”取代当前执行证据。原有 `MY_MATE_DESKTOP_RESILIENCE_SKIP_UI=1` 仅用于后端验证，不能作为 Electron E2E 的替代证据。

也可单独运行：

```powershell
node apps/studio/scripts/desktop-conversation-resilience-isolated-e2e.mjs
node apps/studio/scripts/desktop-dag-lifecycle-e2e.mjs
node apps/studio/scripts/desktop-human-gate-state-e2e.mjs
```

## 证据范围与限制

- Electron 验收打开真实源代码桌面端，操作真实渲染器控件，经过 Gateway、Control Plane 和持久化存储；不是仅调用 API 的测试。但模型是本地确定性 Provider，不能据此证明真实模型的自主规划与调研质量。
- DAG 文件测试使用隔离 fixture 的预授权；人工 Gate 的批准/拒绝是另一条真实 UI 用例。两者不能合称已验收 Windows 原生文件授权弹窗。
- 本轮不声称覆盖已安装发行包、真实商业 Provider、Docker 强制清理或长时间压力浸泡。
- 之前偶发的关系化重启预算 `285 / 1260` 差异，单独重复未复现；未找到根因前不将其列为已修复。
- 并行取消、租约与预算是后端集成断言；不声称已经通过桌面按钮验收取消。Gate 恢复测试与实际进程重启测试也不能合并解释为覆盖所有交叉排列。

## 本轮最终结果

已完成的验证如下；报告保留失败证据，后续成功不覆盖原结果。

| 验证 | 结果 | 证据 |
|---|---|---|
| Provider / loop / turn / Runtime Worker 专项 | 128/128 通过 | `output/lifecycle-adversarial/provider-loop-regression.log` |
| Studio 全量 | 553/553 通过 | `output/lifecycle-adversarial/studio-full.log` |
| Control Plane 全量（Windows 回执修改前） | 238 文件无失败；1630 通过、1 跳过（需显式启用真实 Anthropic） | `output/lifecycle-adversarial/control-plane-full.log` |
| Windows 回执协议 + 真实路径守卫 | 9/9 通过，含长路径和实际 junction 竞争 | `output/lifecycle-adversarial/windows/focused-windows-guarded-write.tap` |
| 双 child barrier / 取消终态补强 | 2/2 通过 | `output/lifecycle-adversarial/dag/agent-dag-lifecycle-adversarial-2026-09-26.tap` |
| 联合矩阵首轮 | **9/10 组通过**；文件交付组失败，已被正确阻断 | `output/desktop-resilience-matrix/2026-09-25T18-24-53-991Z/report.json` |
| 相同版本单独重跑文件交付 UI | 通过；两路事实进入 Writer，实际文件在 Files 中可预览 | `output/lifecycle-adversarial/electron/2026-09-25T18-36-35-489Z/evidence.json` |
| 最终联合矩阵（含补强断言） | **10/10 组通过；3 个真实 Electron 场景 + 249 个后端测试，无失败或跳过** | `output/desktop-resilience-matrix/2026-09-25T18-44-18-718Z/report.json` |
| TypeScript / staged quality / diff 检查 | 通过 | `output/lifecycle-adversarial/control-plane-final-check.log`、`output/lifecycle-adversarial/final-quality-gate.log` |

首轮矩阵中的另外两条 Electron 场景验证了人工 Gate 批准/拒绝，以及断网、刷新、通过 System 按钮重启服务、竞争 Continue 被拒绝、恢复后 UI 停止转圈。文件场景另外验证了只读 Writer 在创建任何 DAG/child 前被拒绝，以及换重试 key 修正角色后只建立一个 DAG。

最终文件场景还核对当前 DAG / Writer node / Task / AgentRun 来源，要求产物哈希与 Change Set 快照、预期完整 Markdown 的 SHA-256 三者一致。文件处于待应用 Change Set 时，验证生成快照与预览，不能错误要求真实用户工作目录已经写入。

仍需跟进的真实问题是 Windows 助手偶发静默退出的系统级触发条件；目前可保证这类失败不会再被该入口登记为成功。发布包/真实 Provider 验收及更长时间压力运行需要独立证据。
