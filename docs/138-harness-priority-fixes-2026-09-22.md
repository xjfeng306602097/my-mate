# Harness 三项优先修复与验收

日期：2026-09-22。实现基线：已验证候选 `6506e8dadc2c2ba140c3d0a444525671139129c3`；本轮修改在原工作区，旧候选与安装包未改动。

## 1. 轮内压缩与恢复

- 用户原文和 current goal 持久化到内部 Context Snapshot Action，通过现有 `tool_result_read` 分页、同 session/workspace 授权及 digest 校验回读。
- 压缩摘要保留完整预算内用户消息与真实 Action locator；超量内容明确指向完整快照。digest 来自持久 Action 重算，不信任模型/工具内容自带 digest。
- 记录原始 Session 消息游标，避免初始上下文裁剪已经丢掉用户消息尾部；后续快照保留前一快照指针。内部摘要有结构标记，避免递归保存为原文；内部标记不发给 Provider。
- 恢复提示先给完整 locator，避免较长 rolling summary 把 locator 挤掉。快照不计入用户工具调用预算、完成证据或公开 Action 时间线。最近 Action 页中出现快照时，回退到完整过滤列表再取尾部，保证不隐藏真实工具；长历史下该分支有全量读取成本，后续可把内部类型过滤下推到存储查询。
- 回归覆盖 generate/stream、多次压缩、第 510 字符后约束、24KB 原文分页恢复、真实 Action 结果回读、错误 digest/跨 Session 拒绝、重新加载持久记录后继续。Provider 响应与工具执行是 deterministic fixture，运行的是生产 loop 和 Action 存储/读取；重新加载记录不等同于进程强杀测试。

## 2. Skill / Artifact 容器生命周期

- 共享唯一命名容器生命周期：`create -> start -> inspect/logs -> rm --force`。只有 create 明确成功才 start，避免 run 客户端超时后 daemon 晚创建并启动的竞态。
- timeout/cancel 使用执行期限与 AbortSignal；finally 清理使用独立期限，不受已经取消的 signal 阻断。清理完成后才删除宿主挂载临时目录。
- 不能确认清理时明确返回 `skill_script_cleanup_failed` / `artifact_worker_cleanup_failed`；日志读取失败不能伪装为空输出成功。所有 Artifact 创建、提取、转换入口传递 turn signal。
- Docker 不可达时无法从客户端保证容器已停止，因此明确失败而非虚报清理成功。daemon 极迟完成 create 仍可能留下未启动容器，本轮不承诺断电/daemon 故障后所有资源自动回收。

## 3. Planner、汇总及交付质量门禁

- 新 `evaluatePlannerQuality` 调用实际 Planner、DAG 编译与规范化，并检查明确任务覆盖、依赖、并行关系和发布 Agent 能力；遗漏任务、串行化、错误依赖、不支持能力均有变异负例。
- 长任务评测要求引用同时出现在 canonical upstream 和最终汇总；可配置最终文本必须包含/禁止出现的约束。
- 交付检查读取受授权项目目录中的真实文件，校验声明与实际 SHA-256、字节数，可附加独立预期 hash/大小/必需与禁止文本。仅文件名和 artifact metadata 不能算交付成功。读取前限制文件为 64 MiB 以内；文本内容断言限 8 MiB UTF-8。失败结果、未完成节点、不存在的指定交付节点、缺失 hash/文件及目录 junction 越界均有负例。
- 这些是可重复、可失败的确定性验收，不是通用语义真伪判定；引用字符串出现不证明每项论断由相应文献支持。文本内容检查不声称能评估 DOCX/PDF 排版或二进制文档语义。真实模型的开放式规划质量仍需单独标注样本评测。

## 验证证据

最终结果：根级 `npm run check` 通过；Control Plane 全量 **226 个文件全部通过**；Provider 定向回归 **55/55**；Planner/长任务质量/Artifact/Docker 生命周期组合定向测试 **24/24**。真实 Docker smoke **5 项通过**，Skill/Artifact 取消前确认 ready/running，返回后无残留。

执行结果、源码摘要和日志摘要记录于 `output/harness-rereview-20260922/fixes-verification.json`。期间曾发现公开 Action 数量回归及新测试 fixture 生命周期错误，均已修正；以冻结代码后的 `fixes-control-plane-final.log` 为最终全量结果。

可复现命令（仓库根目录）：

```powershell
npm run check
npm --prefix services/control-plane test
```

真实 Docker smoke（`services/control-plane` 目录）：

```powershell
node --experimental-sqlite --import tsx scripts/docker-container-lifecycle-smoke.ts
```

原始证据：`output/harness-rereview-20260922/fixes-check.log`、`fixes-control-plane-final.log`、`fixes-provider-test.log` 与 `docker-container-lifecycle-smoke.json`。本轮未重新发布 Electron 安装包，也未以旧版本 E2E 证据替代新版本 UI 验收。
