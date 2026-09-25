# Settings / Advanced 改版接管评审

日期：2026-09-26。对象：Claude 的 `claude/settings-trim-20260925`，末提交 `fe2bbc2`。

结论：原分支不宜直接照单合并；补齐归档保护、生成类型和本机验收发现的问题后，可以合入当前日常开发分支。功能集成末提交为 `dd7134e`。这不是生产发布认证；重启用量间歇性失败仍需追踪。

## 范围与集成方式

- 日常开发基线是 `codex/long-task-release-candidate-20260812` 的 `6653c94`。
- Claude 分支比该基线多三个提交：`e2d6834`（未打开任务的待应用状态）、`da56bed`（calm 主题）、`fe2bbc2`（菜单与设置精简）。原改版涉及 19 个文件。
- 名为 `main` 的本地及远端分支仍停留在旧基线 `5d0f284`。直接把 UI 分支合入它，会同时带入大量此前积累的功能；本次按日常开发基线评审，不将旧 `main` 的发布治理和 UI 接管混为一次变更。
- 集成分支：`codex/settings-trim-integration-20260925`；独立工作目录：`C:\project\my-mate-settings-integration`。

## 评审发现与修复

### 1. 测试数据识别与归档边界

原实现通过 `e2e-`、`E2E` 等名称推断测试记录，可能隐藏或停用真实记录。现在只接受明确的 `metadata.test_fixture` 或 `deterministic_mock` 标记；未标记的历史数据保持可见，不再承诺此前统计的 17 个连接、29 个 Agent 都会自动隐藏。

归档确认保存具体记录和工作区，显示名称与 ID；提交仅执行已确认、仍符合条件的记录。工作区切换后停止后续变更，不归档确认后新出现的记录。需要治理审批时引导使用记录自己的审批流程，不建议用户降低治理等级。

归档仍是用户主动发起的两步操作。本次只操作隔离测试数据，没有归档日常环境的 Provider、Agent 或 Workflow。

### 2. 生成类型与质量检查

补齐 Claude 修改 OpenAPI 后遗漏的生成类型。全树质量检查此前将存量路由当新增路由、把正则 `(?:any...)` 当 TypeScript `any`，已分别修正。

存量路由取自固定历史提交 `3a0c7480ceaf2f83bbe11a78a8603b551cda4ca8`，逐条计数；新增或重复注册仍失败，基线不会随 HEAD 自动移动。CI 使用完整 Git 历史，缺失固定提交会明确失败。四份测试中的实际显式 `any` 已换成完整类型或运行时对象检查，没有新增豁免掩盖问题。

### 3. Windows 长路径写入

本机全量测试发现实际缺陷：沙箱路径加临时文件名超过 Win32 旧路径限制后，安全写入报“找不到路径”。先加入回归探针，确认旧实现失败，再让原生目录与文件调用统一使用扩展路径。

保留父目录句柄锁定、拒绝 reparse point / 硬链接、按句柄重命名和清理机制。回归覆盖深路径首次写入、覆盖写入、新建多级父目录；原有并发 junction 替换攻击测试也通过。

## 本机验收证据

Control Plane 最终全量对应代码版本：`594a99888bdfd49a73ac790a5d56c5ab6f4c374f`。后续仅调整通知布局及桌面 E2E 脚本，未改变后端代码。

| 检查 | 结果 |
| --- | --- |
| Studio 单元测试 | 551 通过 |
| Desktop 单元测试 | 92 通过 |
| 质量门回归测试 | 21 通过 |
| Windows 写入、DAG 工作区、WebSocket 相关复测 | 189 通过 |
| Control Plane 类型检查、共享类型及生成一致性 | 通过 |
| OpenAPI ID / 路由清单 | 327 个操作与路由匹配 |
| 全树质量门 | 通过，新增路由和显式 any 仍受检查 |
| Control Plane 全量 | 235 个文件，1,617 项通过、1 项跳过、0 失败 |

真实 Electron 设置验收使用独立 profile、SQLite 和端口 `21370–21373`：鼠标操作 Settings、五个 Advanced 入口、模型弹窗、System 两页、归档预览及确认；API 回读确认只停用已标记记录，名称类似测试的真实记录保持 active。另检查 1440、1280、1024 宽度和 classic 回退。结果通过，保留 13 张截图及 JSON 证据：

`output/desktop-settings-integration/2026-09-25T16-18-33-523Z/evidence.json`

完整日志目录：`output/settings-integration/`。首次全量运行日志 `control-full.log` 保留失败，不以复测覆盖它；Windows 修复前失败探针在 `longpath-before.log`，修复后在 `path-guard.log`。

首次全量还出现 relational-primary DAG 重启后的预算用量不一致（285 / 1260）。单独重跑四个重启用例，以及最后的 235 文件全量均通过，未修改断言、未关闭测试。没有证据证明这次 UI 改版引入它，但间歇性问题的根因尚未查清，保留为发布前跟踪项，不能宣称已修复。最终日志：`output/settings-integration/control-final.log`。

### 额外的日常任务验收

复用了 `desktop-greeting-files-e2e.mjs` 检查问候、停止任务、发送后续消息、生成和预览真实 Markdown 内容、窄窗口及 Provider 失败状态。该测试发现通知浮层遮挡发送按钮；通知现在通过 CSS 锚定在输入区上方，保留关闭按钮，同时让输入区和顶栏入口可操作。

旧脚本仍断言“Files ready”并点击已被日常基线隐藏的重复 Files 入口，已改为断言“Changes ready to apply”并通过当前可见的“Preview files”操作。不修改实际文件内容及后端成功条件来迁就测试。

最终日常任务 E2E 六项全部通过，含真实生成文件的 Markdown 正文预览、900px / 125% 缩放、Provider 422 后失败状态及可用输入区。证据：`output/desktop-greeting-files-e2e/2026-09-25T16-32-46-238Z/evidence.json`，日志：`output/settings-integration/greeting-files-current-ui.log`。

该脚本本轮没有启用原工作区 Apply / 安装包重开分支，也没有验证原生授权弹窗；sandbox-write 授权属于测试初始化。截图与 JSON 均保留在集成工作目录，没有把测试数据提交到 Git。

## 验收边界

这是 Windows 本机源码 Electron 的真实操作验收，Provider 相关流程使用隔离确定性模型；不等于同版本安装包、真实付费 Provider、所有工作流的发布认证。

保留 calm 风格及菜单精简。旧主题可通过已有 `my-mate.ui-theme=classic` 回退。未删除用户文件、未清理原工作目录的未跟踪内容、未推送远端。
