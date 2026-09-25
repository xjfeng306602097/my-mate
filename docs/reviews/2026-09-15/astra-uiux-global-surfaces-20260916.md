# Settings / Inbox / Memory / Skills 全局 UI/UX 补审

> 后续状态：本文是 `9402f597` 源码快照的发现记录。Terra 随后在未打包源码补充 Skills 扫描路径/source/内容比对及失效清理；原跨路径问题已有前端防护，服务端仍需原子绑定已审阅摘要，真实安装验收未完成。其余四项未据此宣称修复，完整状态见主评审。

本轮保留 **5 项当前高影响发现**，按真实入口→渲染→动作核对，不重复 Tasks 主报告。源码快照：`apps/studio/src/app.js` SHA-256 `9402f5974f7c0ac40da15de1c79807e01dc0483517d447f28efed9e8b6c1789e`；纯函数证据时间 `2026-09-16T04:30:29.321Z`，前后指纹一致。

当前 Settings 主入口实际为 `renderProductSettingsPanel`，高级管理为 `renderRegistryManagerPanel`。Skills 已有包扫描/安装管理，Memory 的协作/备份等放在 details 内；没有沿用“所有设置默认技术面板展开”或“Skills 只有旧注册表”的历史判断。本文未启动服务、读取用户数据、调用 Provider、安装包或控制桌面。前四项执行了实际源码提取函数，第五项为完整焦点链源码核对；下述真实 UI 验收步骤尚待执行，不能当作已通过。

## 1. P1 — Skills 换路径后仍把旧扫描的权限批准提交给新包

**链路与证据：** 高级管理→Skills→本地目录→Scan→Install/Approve upgrade。路径输入 [app.js:24732](C:/project/my-mate/apps/studio/src/app.js:24732) 只更新 sourcePath，没有清 scan；[app.js:18135](C:/project/my-mate/apps/studio/src/app.js:18135) 从旧 scan 的 `permission_delta.requires_review` 推导批准标记，再与当前 sourcePath 一起提交。成功安装在 [app.js:18141](C:/project/my-mate/apps/studio/src/app.js:18141) 清路径但仍保留 scan。界面 [app.js:18324](C:/project/my-mate/apps/studio/src/app.js:18324) 因旧 scan 显示 Approve upgrade。fixture：scan 来源 A，当前路径 B，实际 action 请求体为 `{source_path:"B", approve_permission_delta:true}`，安装后仍保留 A scan。

**用户影响：** 用户看到 A 的权限增量，却批准 B 的升级。后端虽重新隔离扫描，但 [app.ts:17770](C:/project/my-mate/services/control-plane/src/app.ts:17770) 仅用该布尔值跳过 B 的权限复核提示，未把批准绑定到用户看过的具体包；不能把“后端重新扫描”当成修复。

**最小修复：** 路径变化/安装成功清 scan；绑定扫描结果与规范路径及包内容摘要，只允许批准相同扫描版本。路径或内容变化必须重新呈现增量再批准。无需重建整个包管理器。

**真实 UI 验收：** 在隔离 Workspace 准备两个有不同新增权限的安全测试包 A/B；扫描 A 后改为 B，旧权限提示和 Approve upgrade 应失效；第一次安装 B 必须展示 B 的增量，重新批准才安装。A 安装成功后输入 B 也不得继承批准。

## 2. P2 — 新 Provider 草稿借用旧连接 Verified，并可直接 Finish

**链路与证据：** Settings→Manage model→Saved connection→Add another connection。该选择在 [app.js:24117](C:/project/my-mate/apps/studio/src/app.js:24117) 创建没有 connectionId 的 new editor；[app.js:17916](C:/project/my-mate/apps/studio/src/app.js:17916) 查不到该 editor 后回退 `getSetupConnection()`，从默认/旧连接拿 verification。[app.js:17929](C:/project/my-mate/apps/studio/src/app.js:17929) 用它决定 canFinish；[app.js:18068](C:/project/my-mate/apps/studio/src/app.js:18068) 据此启用 Finish setup。fixture 已确认：无新连接 ID、凭证未配置，却出现 Connection verified，切到 Workspace 后 Finish 可点。

**用户影响：** 草稿看似验证完成；用户关闭引导后实际仍使用旧连接，新增配置没有保存。已验证连接编辑后的脏草稿也缺少与持久验证状态的区分。

**最小修复：** new/dirty editor 不继承其他连接或旧版本的验证；展示“待保存验证”，验证状态绑定保存版本，Finish 再检查该版本。现有保存/测试链可保留。

**真实 UI 验收：** 已有验证通过 A 且环境/Workspace 就绪，新增 B 不保存，Model 应显示未验证，Workspace 的 Finish 应禁用；保存验证 B 后才允许完成。编辑 A 的模型/端点/凭证后同样重新进入待验证状态。

## 3. P2 — Inbox 忽略审批 session_id，缺任务映射时丢失审阅入口

**链路与证据：** Inbox 的审批/补充输入使用 [app.js:23112](C:/project/my-mate/apps/studio/src/app.js:23112) 与 [app.js:23126](C:/project/my-mate/apps/studio/src/app.js:23126) 的 `findMissionForRun`；该函数 [app.js:23015](C:/project/my-mate/apps/studio/src/app.js:23015) 只查当前 missions 的 latest_run_id/两个 snapshot run 字段。审批实际支持 session_id，桌面审批 action 在 [app.js:11033](C:/project/my-mate/apps/studio/src/app.js:11033) 使用它。未映射的审批只留 Approve/Reject，不留 Open task；输入只显示 Task unavailable。[app.js:23033](C:/project/my-mate/apps/studio/src/app.js:23033) 还会按 resource_id 过滤具有 session_id 深链的重复通知。

**用户影响：** 明明知道所属 session 的会话审批无法从 Inbox 打开上下文；用户面临脱离上下文批准/拒绝。有效输入请求的 run 不在当前 mission 快照时，无法从该卡片完成补充。fixture 同时证实审批按钮仍存在、两类 Open Task 均缺失、输入显示 Task unavailable。

**最小修复：** 优先使用项目自身 session_id 生成 Open Task，标题找不到时使用中性回退；run-only 项通过后端/已知 session 映射解析，不把当前 mission 快照当唯一事实来源。未能提供等价入口前，不过滤带有效 session 深链的通知。

**真实 UI 验收：** 隔离环境制造 direct conversation 审批（session_id 有效、run 不在 missions 快照），Inbox 可打开正确 Task 再审阅；刷新/筛选任务列表后该入口仍有效。另用较早 run 的输入请求验证可进入正确 Task 回答。

## 4. P2 — Memory 可选诊断失败使成功的核心列表结果全部丢弃

**链路与证据：** Memory 页面/筛选调用 `loadMemoryStatus`。[app.js:9874](C:/project/my-mate/apps/studio/src/app.js:9874) 将 canonical records、设置、诊断、智能评估、协作等 19 项结果放进一个 Promise.all，仅 reviews 有单独容错；[app.js:9905](C:/project/my-mate/apps/studio/src/app.js:9905) 要等全部成功才更新 records。fixture 中 `/api/memories` 返回新记录，仅 intelligence evaluation 拒绝，records 仍保留旧记录，整体 error 置为诊断失败。

**用户影响：** 不相关诊断暂时不可用也阻止浏览/筛选记忆；旧结果没有列表级 stale 标记，首次进入会保持空列表。不是仅一块诊断数据显示失败。

**最小修复：** 独立提交核心 records 的成功结果；可选辅助请求分别降级/保留旧值，失败状态放对应区块。核心列表失败时显式显示错误/旧结果与重试，避免以空列表冒充全局没有记忆。

**真实 UI 验收：** 隔离测试仅令 evaluation 或 external-sources 接口失败，memories 正常，仍能看到最新筛选结果并编辑记录，失败诊断有局部反馈；反过来仅核心列表失败，不能显示一个看似成功的空状态。

## 5. P2 — Setup 弹窗没有初始焦点及关闭后返回焦点

**链路与证据：** [app.js:8799](C:/project/my-mate/apps/studio/src/app.js:8799) 打开 Setup 只设状态并 render，不记录触发元素或安排弹窗内焦点；[app.js:15247](C:/project/my-mate/apps/studio/src/app.js:15247) 的 Later 及 [app.js:26883](C:/project/my-mate/apps/studio/src/app.js:26883) 的 Escape 都只关闭并 render。render 在 [app.js:23998](C:/project/my-mate/apps/studio/src/app.js:23998) 替换 root.innerHTML，旧触发按钮节点也被替换。afterRender [app.js:14757](C:/project/my-mate/apps/studio/src/app.js:14757) 只对通用 studio dialog 等安排焦点，不涵盖 setup；[app.js:14613](C:/project/my-mate/apps/studio/src/app.js:14613) 的 modal trap 只在 Tab 事件时将焦点拉回，不能补足打开/关闭契约。

**用户影响：** 键盘/读屏用户打开弹窗后未被带入对话框，关闭后丢失 Manage model 的位置，继续 Tab 会从页面其他位置开始。根审已实际 Escape 关闭成功并观察 UIA focused_element=RootWebArea，但 UIA 存在缓存延迟，本文不将这次读数单独当浏览器焦点断言；缺失契约由源码确认。

**最小修复：** 打开前保存可重定位的触发器标识；render 后聚焦标题或第一个恰当输入；全部关闭路径在新 DOM 中重查并聚焦触发器。异步 registry 刷新引发重绘时保留弹窗内当前焦点，避免只修第一次打开。

**真实 UI 验收：** 键盘 Tab 到 Manage model 后 Enter，焦点立即进入并读出弹窗；Tab/Shift+Tab 不离开；等待 registry 刷新焦点不丢；Escape、Later、Finish 都返回 Manage model（触发器已不存在时返回合理相邻元素）。

## 证据

- [4 个实际源码 fixture 结果](C:/project/my-mate/tmp/review-current/uiux-recheck-0916/global-surfaces-results.json)
- [可复跑脚本](C:/project/my-mate/tmp/review-current/uiux-recheck-0916/global-surfaces-probe.mjs)
- 运行：`node tmp/review-current/uiux-recheck-0916/global-surfaces-probe.mjs`，仅更新旁边 JSON，不启动任何服务。

Tasks 的最终修复单独记于 [continuity 复核](C:/project/my-mate/docs/reviews/2026-09-15/task-continuity-implementation-review-0916.md)，不能将本文的 5 项剩余发现说成已修复。
