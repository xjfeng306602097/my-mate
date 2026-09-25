# Claude 建议落地记录（上一阶段历史记录）

本页仅保存上一阶段记录。后续六项实现和当前验收状态以 [六项补充落地记录](six-followups-implementation.md) 为准；下列历史测试、源码指纹和旧包均不能认证当前工作树。

日期：2026-09-18。依据：[复核后的六个工作包](claude-recommendations-review.md)。本轮由主代理统筹 UI、交叉审阅与集成验收，三个 GPT-5.6-Terra Agent 分别处理质量门禁、执行边界和存储迁移。

本文件记录当前工作区的实现与验证，不代表已发布到用户正在运行的 Electron。历史工作区已有大量未提交修改；本轮保留它们，未进行整体暂存、清理或重置。

## 实现范围

| 工作包 | 本轮落地 | 仍需完成的验收或后续范围 |
| --- | --- | --- |
| 交付门禁 | CI 使用完整历史及 PR merge-base/base/head；本地覆盖 staged、unstaged、untracked 维护源码；排除运行数据和构建产物；三大单体零增长预算；消除字符串误报并修复真实显式 any | 干净、可提交的分批交付基线仍需从历史工作树整理；不能把工作区指纹当成完整可复现提交 |
| 任务状态 | 继续复用展示投影，新增直接会话 checkpoint 的暂停/继续入口；审批、当前终态优先；历史 checkpoint 不覆盖已完成或已取消状态 | 最新原生 Electron 中的状态矩阵与高缩放验收仍受宿主环境阻塞 |
| UI 可读性与操作 | Agent 折叠行直接显示进展；结构化 summary 优先；去重全局主操作；首次任务展开示例卡；移除重复执行摘要；窄屏工作区树可折叠并保留键盘焦点；输入优先；示例卡图标不再与文字重叠 | 浏览器没有 Electron 工作区 bridge，不能证明原生工作区树和系统缩放已通过 |
| Worker 与 DAG | 明确 inline 依赖能力与缺失能力；dispatch 前检查完整性和身份；不完整输入拒绝；`network=none` 与 Manager 冲突时在 Docker launch 前 fail-closed；无外部强制 proxy/CNI route 时 `proxy_allowlist` 明确拒绝；恢复仅对白名单进程内边界启用；Worker 未知 receipt 继续人工裁决；下游、Reviewer、Fork 使用完成结果 ID；控制节点与 Fork 保存自身运行来源且不占 Provider 执行预算 | 尚未建设真正的 proxy/CNI 部署级出口；应用 fetch guard 不是 OS 隔离；没有全局切换 Worker 默认；真实目标 Provider、最新 Worker 镜像及原生全链路尚未认证 |
| 退出兼容双写 | 只开放 conversation 的 relational_only；检查已完成 primary 迁移证据，明确不再由旧镜像回灌权威表；数据库 phase 读取失败明确报错；回滚在 writer lock 下从当前关系表重建兼容记录与 lease/fence；文件投影使用 staging/swap；新增显式 CLI | 其余四域仍拒绝 relational_only；未对正常用户数据库执行迁移；compatibility_removed 未开放 |
| 模块与指标 | app.ts、app.js、styles.css 设零增长预算；复用现有 metrics 导出，接入 DAG 终态、租约冲突、恢复、自动重试和 Provider 瞬态失败/fallback 重试；标签不含会话或运行 ID | 全面拆分单体、队列时延和存储耗时指标仍为后续维护；当前计数器不是完整 SLO 仪表盘 |

## 验证边界

所有本轮应用验收使用独立临时数据、独立浏览器 profile 和确定性本地 Provider。正常用户的 Provider 配置、桌面 profile、Docker/Norton 设置没有作为测试修改对象。

- 根 `npm run check` 已通过，包含 Node/OpenAPI/文档/质量门禁、各包类型检查、Studio 检查及 Desktop 87 项测试。
- 根检查中的 Studio 完整测试通过 477 项；状态与展示定向回归通过 89 项。
- Worker 对话、supervisor、dispatcher、网络策略定向回归通过 51 项。
- 未知执行边界负例、三种存储后端的进程重启恢复均通过。
- 存储切换 21 项通过；最终 Control Plane 全量 210 个测试文件全部通过。

浏览器操作覆盖创建会话、审批门、失败后重试、取消，以及控制面进程重启后的 UI 和持久状态。审批前 Provider 调用为 0，审批后才执行；重试提升 generation；重启保持 completed/completed/cancelled。

原生 Electron 隔离包和源码实例仍需重新验收；此前的主要失败原因已定位为 launch metadata 使用 `19872/19875`，而 Electron entry 实际使用 `19882/19885`。driver 现在会在任何 HTTP/CDP 连接前拒绝陈旧记录，并保留独立 profile/进程清理约束。旧环境中观察到的 Suspended/超时仍不能标记为原生 E2E 通过，不能归因 Norton。记录见 [环境阻塞证据](../../../output/claude-optimization-20260918/electron-environment-blocker.json) 和 [端口诊断](../../../output/claude-optimization-20260918/electron-environment-diagnosis.json)。

## 证据

- [根检查](../../../output/claude-optimization-20260918/root-check-final.log)
- [Studio 完整测试](../../../output/claude-optimization-20260918/studio-tests-final.log)
- [UI 末次定向回归](../../../output/claude-optimization-20260918/ui-targeted-final2.log)
- [Worker 边界回归](../../../output/claude-optimization-20260918/worker-boundary-final.log)
- [Worker egress 门禁](../../../output/claude-optimization-20260918/worker-egress-enforcement-final.log)
- [Runtime Worker egress 策略](../../../output/claude-optimization-20260918/runtime-worker-egress-policy-final.log)
- [DAG 控制循环与长任务回归](../../../output/claude-optimization-20260918/dag-binding-final.log)
- [Fork 三后端回归](../../../output/claude-optimization-20260918/fork-result-final.log)
- [Agent orchestration 整文件回归](../../../output/claude-optimization-20260918/agent-orchestration-final.log)
- [存储切换说明](../../../output/claude-optimization-20260918/relational-only-conversation.md)
- [存储切换回归](../../../output/claude-optimization-20260918/relational-only-conversation-test.log)
- [浏览器应用操作验收](../../../output/claude-optimization-20260918/browser-e2e-final.log)
- [Control Plane 全量回归](../../../output/claude-optimization-20260918/control-plane-full-final.log)
- [最终源码指纹](../../../output/claude-optimization-20260918/source-fingerprint.json)
- [最终包与源码核对](../../../output/claude-optimization-20260918/final-package-evidence.json)
- [最终运行资源构建](../../../output/claude-optimization-20260918/desktop-prepare-final.log)
- [最终 Windows 打包](../../../output/claude-optimization-20260918/desktop-pack-final.log)

## 最终验收记录

交叉复审中发现的实际问题已经修复并验收：未知执行边界不重放；完成结果不被晚到结果替换；控制节点和 Fork 不借用或伪造不存在的 producer run；人工接受部分结果后绑定对应裁决结果；本地来源记录不消耗模型执行预算；历史 Reviewer 修复同步同一严格依赖绑定；关系主存储下 DAG 级失败诊断不再使用非法任务外键；退出双写不会将旧副本回灌到权威关系表。

| 验收 | 结果 |
| --- | --- |
| 根检查 | 通过；包含各包检查、Studio 477 项与 Desktop 87 项测试 |
| Control Plane 最终全量 | 210 个文件，0 失败；使用最终冻结的源码 |
| 质量门禁回归 | 9/9，覆盖 committed delta、暂存、新文件和单体预算 |
| Worker 边界 | 51/51 |
| conversation 存储切换 | 21/21，包含子进程重启、并发锁、损坏数据库、回滚文件交换失败和旧镜像负例 |
| 控制循环与长任务 | 19/19，含精确 6 次真实执行预算下的并行分支、一次重试、汇总与评审 |
| Fork 与 DAG 终结诊断 | 三种后端 Fork、晚到结果、Fork-of-Fork 3/3；关系主存储终结诊断 1/1 |
| 浏览器应用操作 | 通过；创建、审批、重试、取消、服务重启、390×844 首屏输入/发送与示例卡无重叠 |
| 桌面构建 | prepare 与 Windows 目录包构建通过；核对包内 16 个关键文件与输入一致 |
| 原生 Electron E2E | 旧运行未通过；已修复 launch metadata 与 entry 端口不一致的确定性问题，仍需在宿主环境重新跑完整 E2E；没有用浏览器结果替代 |

补充修复后的维护源码、测试与配置共 1,019 个文件，聚合 SHA-256 为 `8dfbff0ed0d95626cf32918938e6ce5c6becd4f517906f9597db5d9c6dad5c47`。完整范围与排除项见指纹文件。该指纹覆盖本轮新增门禁、分类、权限和 E2E 校验文件；它不替代 Git 提交，也不代表所有历史修改都属于本轮。

最终隔离包位于 `C:/project/my-mate/tmp/claude-optimization-20260918/packaged-final/win-unpacked`。这是上一阶段的隔离包，未安装或替换正常桌面实例；它不包含后续六项的当前源码，不能作为本轮最终版本证据。
