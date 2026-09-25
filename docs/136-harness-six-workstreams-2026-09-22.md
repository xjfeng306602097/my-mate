# Harness 六项落地跟踪

日期：2026-09-22。依据：[评分复核与优化顺序](./135-harness-scorecard-adjudication-response-2026-09-22.md)。

由主 Agent 统筹接口、代码评审与集成验收，三个 Terra 分模块实现。开始时原工作树已有 881 项变更，基线保存在 `output/harness-closure-20260922/starting-workspace.json`。发布候选在隔离分支 `codex/harness-six-closure-20260922`，包含继承的产品变更，不能将整份候选全部归为本轮新增。用户 Provider 配置与运行数据库不重置。

| 项目 | 已落地 | 验收边界 |
|---|---|---|
| 输出治理 | 最终工具 JSON 5 KiB 硬上限；完整结果持久化到 Action；按 Session、Workspace、digest 授权分页回读；逃逸字符与伪造 locator 回归 | 跨独立 OS 进程的持久化回读及跨 Session 拒绝已测；真实 Provider 短工具回合已测，短输出不证明真实大输出 spill |
| 执行权限 | Worker、Command、Skill、Artifact 共用真实 Docker 权限契约；明确断网/公网/防火墙 allowlist；只读根、cap drop、资源上限 | 真实 Command smoke 已发现并修正 node 用户缓存路径；Skill/Artifact 与最终镜像验收记录到独立证据 |
| 可复现发布 | 隔离候选；commit、源树、lockfile、安装包哈希与验收摘要绑定；拒绝 dirty/stale/tampered 来源 | 最终构建、全量测试、真实 Provider、OS 重启、打包 Electron 的通过情况以 release verification report 为准 |
| 长任务与 DAG | 生产 loop 驱动的两次压缩与 summary 恢复；压缩输入事实断言；DAG 角色、并行分支、join、来源 digest、交付物与写权限评测 | deterministic 测试不是百万 token 真实长跑；DAG quality evaluator 为固定场景回归 |
| 历史修复/兼容退出 | bounded dry-run、Reviewer 合并修复计划；apply 重验版本/租约/预算；默认 Workspace、导入结构、checksum、限额校验；备份证据引用和 telemetry digest 门禁 | 不伪造缺失产物/成功状态；异常与缺交付留待复核；兼容代码删除仍需真实 30 天零读取观察与备份演练 |
| Memory/桌面矩阵 | 实际 searchMemoryRetrieval 的隔离召回、跨 Workspace、过期和更新场景；原生 Electron Running、Stop & save、Failed、Completed、文件预览、900px/125% 布局；人工 gate 批准/拒绝 | 固定小语料 precision/recall 不能代表生产召回质量；已修复失败仍显示 Clarifying/转圈的问题；独立 Blocked/awaiting_acceptance 覆盖及打包应用结果以桌面证据为准 |

## 可运行入口

- 根目录 `npm run check`、`npm test` 包含类型、生成协议、质量、发布工具测试。
- Control Plane：`npm run dag:repair-historical-batch -- --workspace <id> --limit 100` 为只读 dry-run；保存 JSON 后通过 `--apply --plan <file>` 应用可安全修复项。缺交付和其他历史异常不会自动假定成功。
- Control Plane：`node --experimental-sqlite --import tsx scripts/execution-permission-smoke.ts` 为真实 Docker 入口验证，使用隔离数据与 Workspace。
- `node apps/studio/scripts/desktop-greeting-files-e2e.mjs` 启动隔离 Electron；通过 `MY_MATE_E2E_DESKTOP_EXECUTABLE`、`MY_MATE_E2E_PACKAGED=1` 指向打包程序。
- `npm run desktop:dist` 从干净候选构建；`MY_MATE_RELEASE_EVIDENCE` 指向同源验收报告后运行 `npm run desktop:hash`；`MY_MATE_REQUIRE_DESKTOP_ARTIFACTS=true node scripts/verify-desktop-release.mjs` 做严格包/证据门禁。

## 证据与环境

本轮预检证据保存在 `output/harness-closure-20260922`，最终候选的证据保存在候选 worktree 的同名 output 目录及 release 清单内；不能把旧 commit 的预检直接标成新候选验收。

Docker 曾因 AppData 临时 socket 目录失败而无法启动。本轮只保留并重建两个临时端点目录后正常启动，未改 Norton、未删除 WSL/镜像/卷。此恢复不证明 Docker Desktop 长期重启故障已经根治。

发布验收分别标注 deterministic、真实 Docker、真实 Provider、实际 OS 进程重启、原生 Electron UI。备份引用是可审计引用，不能单凭非空字符串证明已经执行恢复演练。

真实历史盘点：对原 SQLite 只读 backup 快照扫描 default 工作区全部 31 DAG；32 项 empty_expected_output 需复核，0 个可安全自动 Reviewer 修复项。没有生产 apply；兼容 telemetry 无记录，不满足观察期。盘点文件在 `output/harness-closure-20260922/historical-dag-inventory/summary.json`。
