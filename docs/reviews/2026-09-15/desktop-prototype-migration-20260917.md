# Electron 桌面端原型风格迁移 — 2026-09-17

本轮以 `show-me-uiux-direction.html` 为设计基准，将原型的配色、排版、导航、任务上下文与详情披露方式落入真实 Studio renderer。实现由 Terra 分工，主任务负责公共主题、集成审查与 Electron 操作验收。

## 已实现

| 范围 | 当前实现 |
| --- | --- |
| 视觉基础 | 浅灰画布、白色内容面、蓝色主操作、语义状态色、统一文字层级、9px 控件与 12px 面板圆角、轻阴影、可见键盘焦点 |
| 桌面导航 | 纵向主导航、顶部 New task、底部 Settings；高级入口独立滚动；工作区与任务树保留实际归属和运行状态 |
| 任务页 | 工作区面包屑、标题/状态、Agent/模型上下文；主会话占据中心；下一步提示与辅助细节分层 |
| 输入区 | 统一外观与上下文提示；稳定的输入框可访问名称；长会话在内部滚动 |
| 任务活动与 Agent 详情 | 先展示状态、目标、下一步和产物，技术记录按需展开；保留原有执行、恢复与审阅入口 |
| 二级页面 | Settings、Inbox、Scheduled、Memory、Library、Agents 与高级页面接入公共主题；Operations 诊断折叠 |
| 抽屉与弹窗 | 宽屏为右侧活动抽屉预留空间；窄屏右侧覆盖；命令面板显示在抽屉之上；Esc 优先关闭最上层命令面板 |
| Electron 启动画面 | 启动页 CSS 已使用相同配色、文字和卡片样式；本轮运行的旧 app.asar 尚未包含该文件，未计作原生启动验收通过 |

标题通过共享渲染函数更新，从首页打开现有任务和完整刷新都会显示相同上下文。工作区名称来自会话实际绑定的 Project，不依赖当前选中的工作区。非任务页面不再带入之前任务的状态点。

## 验证

- `npm run check`（`apps/studio`）：470/470；日志 `apps/studio/output/studio-tests-20260917-prototype-migration.log`。
- `node --check apps/studio/src/app.js` 与 Desktop 语法检查通过。
- 最终真实隔离 Electron 的 renderer 输入验收通过：`output/desktop-ui-design-acceptance-20260917-final/evidence.json`。覆盖主导航、已有任务归属、抽屉开关、390px 窄屏、929×585 下发送控件可达性、命令面板点击层级与 Esc 顺序。
- Windows 原生输入已验证页面导航、Settings 的 Setup 弹窗和关闭后的焦点回归。原生快捷键缩放与 CDP 窄屏模拟分别记录，不将浏览器页面缩放当作 Electron 缩放。
- 原生约 157.7% 缩放发现输入框底部裁切，已修复并通过实际鼠标滚动复验：会话内容区域允许缩小，为输入框保留完整高度；长标题旁的状态点不再单独占行。复验时输入框高度 193.50px，完整可见高度也是 193.50px，页面无水平溢出；随后通过 Ctrl+0 恢复 100%。

最终验收目录为 `output/desktop-ui-design-acceptance-20260917-final/`：

- `native-high-zoom.json/.png`：Windows 原生缩放和鼠标滚动的观测，DPR 2.366161 / 基准 1.5 = 157.744%，`visualViewport.scale` 为 1。
- `native-normal-zoom.json/.png`：恢复正常缩放后的观测，输入框完整可见。
- `compact-existing-task-composer.png`：929×585 的自动化回归；只滚动用户可滚动的中心面板，发送按钮可命中且未被任何滚动/裁切父容器遮住。
- `source-runtime-evidence.json`：10 个本轮相关 Studio 源文件与实际运行文件的 SHA-256 一致；单独标记尚未打入运行中 app.asar 的启动页 CSS。

470 项 Studio 检查完成后，仅追加了上述 CSS 高缩放修正与 renderer 几何回归；最终 renderer 验收在追加修改后通过。没有把较早的测试记录冒充全部改动后的再次全量运行。

## 验收与发布边界

运行对象为 `tmp/desktop-resilience-20260917/packaged-resumed-r3/win-unpacked/My Mate.exe`，使用 `profile-interim` 隔离配置及 19462–19465 端口。Studio 源文件同步进该包的 runtime 后验收；这不是重新发布的完整安装包，也未替换用户正常安装和配置。

本轮确认公共视觉风格、导航与列出的交互路径。尚未逐一验收所有低频表单、所有状态组合和完整多语言体验；Memory/Agents 等复杂页更深的内容重组仍可沿用本次主题继续细化。

历史 DAG 的 `Failed / 5 of 5 succeeded` 是隔离数据中的真实未完成恢复状态，不是成功证据。终态汇总恢复、真实容器 Worker/Skill 验收和既有 Docker 故障不属于本轮视觉验收通过范围。没有通过 UI 外观检查推断 Provider、持久化或后端执行正确。

## 主要代码入口

- `apps/studio/src/styles.css`：设计基础变量。
- `apps/studio/src/styles/desktop-theme.css`：全局外观、导航、任务中心、响应式布局与弹层。
- `apps/studio/src/styles/secondary-surfaces.css`：二级页面样式。
- `apps/studio/src/app.js`：共享任务标题、导航、页面层级与 Esc 顺序。
- `apps/studio/src/agent-inspection-view.js`、`task-activity-view.js`：详情抽屉。
- `apps/studio/scripts/desktop-ui-design-acceptance-e2e.mjs`：真实 renderer 交互回归入口。

二级页面的详细迁移说明见 `prototype-secondary-migration-notes-0917.md`。
