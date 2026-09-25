# My Mate UI/UX 编排总评（2026-09-16）

> 后续实测与主渲染链复核请以 [当前评审与落地方案](C:/project/my-mate/docs/reviews/2026-09-15/uiux-current-review-20260916.md) 为准。以下为此前的方向记录，不能据此认定完整 UI 改版已经落地。

## 结论

当前 Studio/Desktop 已有完整的对话、Workspace、执行时间线、Agent 检查和 DAG 审计骨架，但用户主路径仍暴露了过多内部编排概念。当前体验评分 **5.9/10**：工程可观察性较强，首次使用的可理解性、行动确定性和恢复连续性不足。

用户在任意时刻只需要回答三件事：我现在在哪个 Task、系统正在做什么、我下一步要做什么。当前界面会同时展示 Main Agent、DAG、Workflow、Proposal、Gate、node status 和技术字段，导致这些事实分散在多个卡片和抽屉中。

## 当前编排与目标编排

```mermaid
flowchart LR
  U[用户目标] --> I[理解需求]
  I --> P[审阅计划]
  P --> E[执行中]
  E --> R[交付结果]
  E --> W[等待用户决定]
  W --> E
  E --> F[失败与恢复]
  F --> E
```

产品界面只应把这四个主阶段和一个明确的下一步动作放在主视觉层；Agent、DAG、依赖、预算、binding snapshot、error code 进入可展开的检查器。

## 优先级

### P1：主路径

1. 将 composer 的 `DAG` 改为“执行方式”，默认只显示“自动（推荐）”和“仅主 Agent”；Workflow/DAG 放进高级执行方式。
2. 统一状态字典：运行中、等待你的决定、已完成、失败、已取消；所有非终态必须有一个明确的下一步按钮。
3. 固定四步进度头：理解需求 → 审阅计划 → 执行中 → 交付结果。每个阶段只能有一个 primary action。
4. 执行抽屉实现完整焦点契约：打开聚焦标题或关闭按钮，Tab 只在抽屉内循环，Escape 和关闭后恢复到触发按钮，并提供 `aria-labelledby`。

### P2：连续性与信息架构

1. 创建前固定展示 Workspace / Agent / Model 归属，运行后锁定并在会话头部持续显示。
2. Tasks 一级入口显示后台运行数量、每个 Task 的 spinner 和“后台继续”提示；新 Task 始终打开独立草稿。
3. 错误卡片统一为“发生了什么 / 已保存什么 / 现在可以做什么”，技术错误码收进 Technical details。
4. Provider、Skills、Runtime 从 Advanced 的深层入口提升为 Settings 分组；Legacy records 默认折叠。
5. 状态不依赖颜色：文字、图标、`aria-label` 与 reduced-motion 行为必须同时存在。
6. 节点卡默认突出目的、状态、结果摘要；tokens、depends_on、condition、binding 放入 Technical details。

## 验收方式

必须用真实 Electron 窗口验证：运行 Task 时新建第二个 Task、切换 Workspace、Proposal 审阅/确认/拒绝/重试、Provider 失败恢复、刷新后状态与抽屉焦点恢复。HTML/source contract 测试只能证明结构，不能替代这些交互验收。

## 本轮落地（2026-09-16）

- Composer 已将内部 `DAG` 入口改为用户语义的 `Execution mode`，首屏明确 `Automatic (recommended)`、`Main Agent only`，发布 Workflow 进入高级选项。
- Task guidance 源码包含四阶段投影，但主 Tasks 页面没有调用它；`decision` 还混合了计划批准、运行审批和文件审阅。此项未完成，必须先修正语义再接入实际主路径。
- 新任务创建区持续展示 Workspace、Agent 路由和 Model 归属；Tasks 导航在有后台运行任务时显示运行数量。
- Workflow 检查抽屉改为 `aria-labelledby`，打开后聚焦关闭按钮，Tab 限制在抽屉内，Escape/关闭后恢复触发按钮焦点。
- 抽屉、步骤和汇总统一使用用户状态文案，原始错误码收进 `Technical details`。

验证：此前定向 UI/UX 测试 23/23 通过；后续 focus/primary-path/controller 定向测试 19/19 通过，均只是对应源码时点的结构与行为证据。packaged-v5 Electron 新任务页已观察到 Execution、Task execution context 和 Tasks 入口结构。完整 DAG 抽屉与任务并行交互未完成应用验收；不能用源码字符串测试通过代替此验收。
