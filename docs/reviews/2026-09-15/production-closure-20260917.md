# 2026-09-17 生产可靠性收尾记录

本次承接桌面端原型风格迁移后的生产可靠性工作。测试使用隔离数据、合成凭据与本地 Provider fixture；用户正常安装的桌面配置未被替换。以下是当前源码与本轮实测的记录，不累计早期报告的测试数量。

更新至 2026-09-18：本轮代码修复与定向回归已经完成，生产验收尚未全通过。仍有三项门槛：历史 DAG 的预算受限补审、修复后的原生 Electron 任务操作、Docker Worker/Skill 容器 E2E。

## 已确认并修复

### Direct 手动继续保留原始完成条件

手动输入 `Continue` 时，应沿用 checkpoint 对应的原始请求与有效路由快照。此前默认 Auto 路由在缺少持久配置时每次读取都会生成新时间戳，导致快照被误判失效；最新用户文本 `Continue` 又不能代表原任务的事实检索要求。

当前实现复用有效的 checkpoint route profile，并将独立于历史压缩的 completion context 传给 Provider 完成判定。显式路由修改仍会使工具投影失效，但新增可选 `requires_web_evidence` 会随同一源请求的 checkpoint 继承，不能因为工具范围变宽而被清除。动态应用入口回归验证：询问 AAPL 当前价格且没有网页工具证据时，首轮、手动继续以及修改路由后的连续两次 Continue 均保持 `incomplete`。

- 最后一次边界/Worker/checkpoint/关系化恢复整合回归：59/59，通过日志 `services/control-plane/tmp/review-current/loop-evidence-lineage-20260917.log`；包含公共 Worker 入口与路由变更后多次 Continue。
- 在最后追加边界修复前，Provider、边界、Worker、投影与 checkpoint 组合通过 109/109，日志 `services/control-plane/tmp/review-current/loop-worker-final-20260917.log`。两个数字有重叠，不能累加为独立测试数。
- 2026-09-15 报告中“新 Worker 没有 route profile”的旧问题已经有实现和应用入口回归，不能继续计为当前开放问题。

### Memory 注入重新校验调用身份

自动召回在没有明确请求身份时返回 `memory_recall_identity_required`，不从 Session 元数据直接推定授权。此次复核进一步发现：仅保护自动召回不能覆盖冻结 core snapshot、手动 overlay 与已冻结 turn context。

当前修复包含：

- core snapshot 渲染要求可信请求上下文及匹配的 Workspace；用户记忆仅对当前主体可见。
- 冻结 turn context 的复用、输入条目和 overlay 都按 user/workspace/project/Agent scope 过滤。
- 无调用身份的 Provider 路径不激活 turn Memory；受信的 development/system Workspace 上下文保留本地 Session owner 行为。

`memory-provider-input-acceptance.test.ts` 实际捕获发送给 Provider 的 system 内容：原 owner 可见自己的 core/overlay，匿名调用不可见，新主体复用同一 source message 也不可见原 owner 的条目。测试使用确定性 Provider 响应，不证明真实模型会语义使用记忆。

- `memory-provider-input-acceptance`、`memory-atomic-funnel`、M6/M7/M8/M9：40/40 通过，日志 `services/control-plane/tmp/review-current/memory-final-20260917.log`。
- Provider 索引故障定向回归：1/1 通过。
- 两项旧断言已核对后更新：无 verified Provider 的 draft Session 不应获得默认 Agent 记忆；模型主动 ignore 的提案记录为 `filtered`。保留 workspace/project 与不发生持久修改的断言。

## 跨进程验收

基础 smoke 已通过：独立 Worker 在 Control Plane 被强制终止后重连并完成任务，序列达到 5。日志 `output/runtime-worker-process-restart-20260917-final.log`。该 smoke 使用本地确定性 harness，不含真实 Provider 请求，也不是容器测试。

真实 RuntimeWorkerHub / 独立 daemon / Claude Agent SDK 对本地 HTTP Provider 的请求中断恢复已通过（1/1）。测试等待 durable accepted receipt 与主请求到达后 SIGKILL Control Plane，保留 Worker，再用原数据库和端口启动替代 Control Plane，释放延迟响应。

- 证据：`tmp/review-current/runtime-worker-receipt-recovery-IMhPmk/evidence.json`，`ok: true`。
- 原 receipt、job、run、node、checkpoint 身份保持一致；job/checkpoint 最终 completed，assistant completion contract 为 satisfied。
- 主请求 1 次，SDK 辅助请求 3 次；替代 Control Plane 的 provision 调用 0 次。
- 实测修复：自动恢复允许重新挂接仍为 `in_progress` 的已接收 checkpoint；Windows 上产物目录对 run/node ID 中的冒号编码，逻辑 ID 不变。Harness 回归 19/19，Control Plane / Runtime Worker 类型检查通过。
- 最终 review 补齐“job 已完成、checkpoint 还没完成就重启”的边界：直接恢复 durable output 时也复用原 checkpoint，保持 receipt tuple 不变。最终 Worker turn 回归 31/31，日志 `services/control-plane/tmp/review-current/worker-turn-final.log`；该边界由 store/dispatcher 定向回归覆盖，未另做 OS 进程中断试验。

这一用例覆盖 conversation receipt 和真实 SDK/Worker 进程，Provider 响应仍为本地确定性 SSE。它不代表外部 Provider、Docker 或完整 DAG reservation/generation 的多进程验收。

## 历史 DAG 验收

历史 DAG `agent_dag_3998cd63-4b54-4fc4-892b-8cc3ef8ee6cf` 的五个节点均已完成。缺失的 terminal event 已通过受租约保护的修复补齐，未重新启动已完成节点。第二次汇总对应恢复后的新结果：旧汇总属于失败的 state revision 5，新汇总属于完成的 state revision 9，并非同一输入重复执行。

进一步复核发现历史 worker 结果仍为 unverified，旧父 checkpoint 仍为 failed。父 Session 曾错误地显示 completed/satisfied。父任务完成判断现已要求 acceptance gate 通过，并把当前完成但未验收的 DAG 投影为 `awaiting_acceptance`。重复请求汇总后，DAG events 仍为 68、汇总 attempts 仍为 2、消息 ID 不变；没有重跑完成节点。

原生 Electron 实际点击历史任务后仍发现 `Failed + 5/5`，证据 `tmp/desktop-resilience-20260917/native-layout-2026-09-17T13-53-15-795Z.json/.png`。随后补齐 CP attention、Studio Guidance、Workflow rail 与 Outputs 的当前 DAG 验收投影，定向回归 105/105 + attention 6/6 通过，且已放入隔离包，指纹见 `acceptance-ui-fingerprints.json`。修复后原生点击验收尚待完成，不能将这些单元测试称为应用端 E2E。

另发现新 DAG 编译器只将 Reviewer 的直接依赖加入审核输入：显式指派给同一 Reviewer、但位于 synthesis 上游的 Worker 会被遗漏。现已将明确指派给 Reviewer 的上游节点纳入真实审核输入，绑定不可变结果版本；缺失、非 Reviewer 或不在下游的指派在编译前拒绝。定向回归 2/2，包含 Reviewer prompt 中 A/B/synthesis 的实际结果及审核后的验证回写，日志 `services/control-plane/tmp/review-current/reviewer-coverage-final.log`。历史结果未直接改成 verified；仍需补做有证据绑定的审核才能完成历史验收。

### 历史结果补审入口

新增维护命令 `npm --prefix services/control-plane run dag:repair-historical-review -- --workspace <workspace-id> --dag <dag-id> --reviewer <node-id> --result <result-id>`；多条结果可重复指定 `--result`，数据目录使用显式配置的 `MY_MATE_DATA_DIR`。默认只输出 dry-run 计划，`--apply` 只准备 Reviewer 的队列状态，执行仍复用现有 DAG Runner；没有新增桌面补审按钮，也未对历史任务自动迁移。

计划要求 completed DAG、可证明的原 Reviewer 指派和上游关系、最新 completed 的不可变结果。执行准备受租约、fencing token、事务、版本校验与预算约束，保存精确结果 ID/digest/state revision，并保留旧审核输入与运行记录。只重新排队 Reviewer；被拒绝时停在待人工处理，不触发 Worker 自动重做。相同计划的重复 apply 不重复创建事件或审计。

Review 还补齐了已完成父 AgentRun 的处理：补审创建有来源链接的新父编排记录，保留旧父记录与旧 Reviewer 的 completed 状态，避免拒绝结果触发非法的 completed → waiting_human 转换。实际 Runner 接受/拒绝测试均验证只新增一个 Reviewer 子执行、零 Worker 子执行、只写回指定版本且旧版本不变。测试 Provider 为确定性 turn handler，不是外部模型或原生 UI。

历史隔离 DAG 的 dry-run 证据在 `tmp/historical-dag-review-repair-dry-run.json`：A/B 结果均能证明审核授权，但 AgentRun 预算已耗尽，`eligible: false`。没有修改预算、没有执行 apply、没有把旧结果改成 verified。

最终组合回归 **125/125**：原调度 114、补审执行与边界 8、Reviewer 编译覆盖 2、桌面列表 HTTP 1，日志 `services/control-plane/tmp/review-current/dag-closure-final-20260918.log`。SQLite relational-primary 补审保存与重开读回另通过 **1/1**（移除兼容 JSON 镜像后仍读到 Reviewer 排队及固定结果，Worker 保持 completed/unverified），日志 `agent-dag-review-repair-relational.log`。类型检查通过，日志 `final-typecheck-20260918.log`。这些覆盖不等于完整 Control Plane 测试集或生产应用 E2E。

## 本轮回归发现的额外问题

全量 orchestration 回归暴露了并行调度、动态 fanout 和四城市 delegation 三处失败，报错包括 `agent_dag_task_status_mismatch`。最终验证的根因是兄弟节点完成时刷新 `dag.nodes`，而补位队列仍持有已经脱离当前 DAG 的节点对象。调度前现按 node ID 重新绑定当前节点；失败落库与成功路径一样合并当前节点状态。没有增加全局锁，也没有放松 store 完整性断言。

三项原失败定向回归 3/3 通过，日志 `services/control-plane/tmp/review-current/focused-three-after-reconciliation.log`。新增“兄弟节点完成刷新后另一节点失败”回归，并将两项旧恢复测试按当前无 receipt 的显式 Gate/abandon 策略更新，验证旧 owner 不能覆盖恢复状态，明确放弃后才进入新的执行。

最终整个 `agent-orchestration.test.ts` **114/114 通过**，日志 `services/control-plane/tmp/review-current/agent-orchestration-full-final.log`；类型检查通过，日志 `npm-check-final.log`。之前的 111/113 失败记录保留，未放松生产恢复门禁来迎合旧断言。

### 原生复测环境记录

隔离 Electron 已成功启动并读到更新后首页，但最终点击历史任务未成功：原生工具曾返回 `coordinate input geometry is unavailable`，随后工具审批多次超时。再次检查时隔离 `packaged-resumed-r3/win-unpacked/My Mate.exe` 文件已不存在（runtime/profile 文件仍在），重新启动返回系统找不到指定文件；原因尚未确认。本轮没有重置系统、变更安全设置、恢复或替换正常用户安装。

更新后的首页观测为 `native-layout-2026-09-17T14-26-38-711Z.json/.png`（CDP 只读）；它还暴露了未选中任务时侧栏状态仍为 failed 的问题。现已补齐：桌面 compact mission 列表和 task-tree 列表按当前已完成 DAG 的验收事实输出 `agent_dag_acceptance_pending`，保持轻量读取，不为每个任务重建完整历史摘要。Studio 的 Task/Session 侧栏统一显示 `Verification required`；新失败 Session 不被历史验收状态覆盖。

最终侧栏回归 9/9（`tmp/review-current/sidebar-final.log`），真实 HTTP compact/task-tree 回归 1/1（`services/control-plane/tmp/review-current/desktop-mission-list-final.log`），包含旧 failed snapshot 与后续新失败。侧栏修正后的 Control Plane 源码编译到独立 r4 runtime 成功；随后新增的历史补审实现尚未进入该包。以上仍不是原生点击 E2E。

再次通过标准 electron-builder 构建 `packaged-acceptance-r4` 成功。首次启动出现 Windows `unknown software exception (0x80000003)`；第二次在隔离实例关闭硬件加速后，启动日志记录 `15:50:39Z services-ready / studio-loaded`，Windows 工具也枚举到该实例窗口。但窗口观测随后失败，进程退出且 r4 的 `My Mate.exe` 再次不存在，原因未确认。未绕过安全设置或变更正常安装。完整失败记录见 `tmp/desktop-resilience-20260917/acceptance-r4-attempt.json`；任务打开与验证操作仍未通过。

## 明确未通过的环境门槛

2026-09-18 后续恢复：已升级 Docker Desktop 4.91.0，重新创建临时 socket 目录后 Engine 29.8.0 可用，真实 DOCX/XLSX 容器写读通过，原有镜像全部保留。修复隔离 smoke 的内部认证密钥注入后，本机已有镜像的两节点 Runtime Worker Docker 集成也通过，包含结果交接、trace/replay 和资源清理；未重建最新源码镜像，不能据此覆盖最新 Worker 全部改动。但正常重启仍复现 AppData 特定路径的 Windows AF_UNIX 1920 错误，永久恢复门槛尚未通过。完整现状见 [Docker 恢复记录](docker-engine-recovery-20260918.md)，下述“引擎不存在”是前一轮收尾时的历史状态。

Docker Desktop 普通权限启动仍在删除 `sailor-ingest.sock` 时失败，最新复现日志时间为 `2026-09-17T12:56:17Z`；`dockerDesktopLinuxEngine` 未建立。没有执行 Docker/WSL 数据重置或更改系统权限。

收尾时再次执行只读 `docker info`，仍返回找不到 `dockerDesktopLinuxEngine` 命名管道，容器验收环境尚未恢复。

因此真实 Worker/Skill 容器 E2E 仍受环境阻塞。详细证据见 [docker-acceptance-blocker-0917.md](docker-acceptance-blocker-0917.md)。非容器跨进程测试、SDK loopback 测试或 UI 测试不能替代此门槛。

桌面视觉迁移已有独立的原生窗口与高缩放证据，见 [desktop-prototype-migration-20260917.md](desktop-prototype-migration-20260917.md)；它不等于本轮后端变更已经发布到用户正常安装。
