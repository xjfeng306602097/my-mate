# 六项后续优化：实现与验收记录

日期：2026-09-18。Terra 分工实施，主 Agent 负责集成审阅和验收。本记录取代上一阶段报告对这六项的完成声明。

| 项目 | 已落地内容 | 当前验收 |
| --- | --- | --- |
| 1. 可复现交付基线 | 独立 Git index、源码里程碑、干净 worktree、完整文件级状态快照 | 8 模块 Windows 全新依赖安装、干净检出的全仓 check、工具测试及 Gateway 测试通过；干净提交 Docker 构建通过 |
| 2. 原生 Electron E2E | 启动记录校验、当前源资源同步、会话/DAG 驱动、生命周期及 CDP 诊断 | **未通过，仍阻塞**：初始就绪后服务无响应；可见启动可枚举窗口，但原生操作工具的应用授权超时 |
| 3. Worker 实际出网边界 | 受信 keeper 默认拒绝 IPv4/IPv6、固定地址/端口、拒绝 Docker DNS、无权修改规则的 Worker、释放及重启对账清理 | 干净提交镜像的真实 Docker keeper 和 provisioner 验收均通过 |
| 4. 执行分类转换 | 集中转换用户偏好、旧 proposal mode、实际执行形态与统计桶；当前明确形态优先于旧 DAG 元数据 | 7 项针对性测试及 Control Plane 全量测试通过 |
| 5. 扩展授权与版本治理 | 持久化 workspace/identity/version/digest/scopes grant、调用前校验及撤销；Plugin 导入/回滚；Skill 摘要绑定及历史启用重新授权；MCP 显式批准 | Plugin 治理 7/7、Skill 20/20、MCP/前端针对性测试及模块回归通过 |
| 6. 模块文档与 CI | 8 模块维护说明、依赖图及过期检查、独立 CI jobs、提交差异质量门禁；Gateway 安装其真实集成夹具所需 Control Plane 依赖 | 工具测试 15/15，全仓 check 通过；远端 CI 未运行 |

## 源码交付

交付分支：`codex/six-followups-20260918`。

- `c5e5538`：汇总维护源码及本轮优化，建立独立交付基线。
- `febe9e8`：完成 Gateway 集成夹具内部签名认证修正。
- `ff328a8`：修正生产出网模式的操作提示，明确引导至已实现的 firewall 模式；策略测试 9/9 通过。
- 干净检出：`C:\project\my-mate\tmp\six-followups-clean`。

原工作区保留原分支 `codex/long-task-release-candidate-20260812` 及原暂存区。用户 Provider、Session、工作文件和系统安全设置没有作为测试夹具修改。源码选择排除本地运行数据、依赖、构建输出和 Python 缓存。父提交中的历史 seed 及证据保留原版本，没有从当前运行目录采集数据。历史评审和原型只是参考材料，不是本轮验收证明。

记录：[Git 基线](../../../output/claude-optimization-20260918/six-followups/git-milestone.json)。

## 验证结果

全仓 `npm run check` 通过。首次 `npm test` 在 Gateway 两条跨服务测试发现 401：夹具未明确共享内部 HMAC secret。修复保持签名认证开启，随后重跑 Gateway 全套及原命令尚未到达的 CLI、Mobile、Studio 测试。下表为分段完整验收，不能把首次失败日志称为一次全绿的 `npm test`。

| 测试范围 | 结果 |
| --- | --- |
| 仓库工具 | 15 通过 |
| Shared Types | 11 通过 |
| Runtime Worker | 56 通过，1 个 opt-in 真实 Provider 测试跳过 |
| Control Plane | 213 个文件无失败；1455 通过，1 个 opt-in Anthropic evaluator 测试跳过 |
| API Gateway | 修复后 53/53 通过 |
| CLI | 19/19 通过 |
| Mobile | 65/65 通过 |
| Studio | 483/483 通过 |
| Desktop 静态/单元检查 | 87/87 通过；不代表原生 UI E2E |

日志目录：`output/claude-optimization-20260918/six-followups/`。`root-check-final.log` 是全仓检查；`root-test-final.log` 保留首次全量结果；`gateway-final.log`、`cli-final.log`、`mobile-final.log`、`studio-final.log` 为修复和后续结果。本轮没有执行真实 Provider 计费测试。

干净 Windows 检出从 8 份锁文件重新安装依赖，没有复制原 `node_modules`。
最初缓存缺失及 TLS 证书链导致安装失败，随后仅为测试命令配置
`NODE_EXTRA_CA_CERTS`，使用 Windows 已信任的 Norton 公共根证书；保留 TLS
验证，未变更系统信任或 Norton 设置。标准 Electron installer 也成功生成了
`apps/desktop/node_modules/electron/dist/electron.exe`。
`clean-install.log`、`clean-electron-rebuild.log` 记录安装；
`clean-check-escalated.log`、`clean-test-tooling-escalated.log`、
`clean-gateway-test-escalated.log` 分别记录全仓 check、15/15 工具测试、53/53
Gateway 测试通过。最初 sandbox 的子进程 `EPERM` 保留在单独失败日志中，
重跑没有放宽产品认证或测试断言。检出 `ff328a8` 的 Git 状态为空。

从干净提交 `febe9e8b9f88c5f82eb9328dd6f03111e4683f49` 构建独立镜像 `my-mate-runtime-worker:0.1.0-six-followups.febe9e8`。构建从锁文件安装并编译 Shared Types 和 Runtime Worker。镜像 manifest digest：`sha256:f1e0b35983df51094c9eb2cdbc0068737229203aae9d872ce29e954c5b2dcecd`。

`clean-worker-firewall-smoke.log` 与 `clean-worker-provisioner-smoke.log` 证明允许目标可达、非允许端口拒绝、Node/子进程/BusyBox 路径有效、DNS 和 IPv6 拒绝有可达基线、Worker 无权修改规则、Manager WebSocket 实际连接，以及容器和网络资源被清理。

## 原生 Electron 尚未闭环

已尝试源 Electron 启动、当前源资源同步后的隔离包、独立驱动、同进程 CDP、无驱动生命周期探测及原生窗口枚举。此前原开发路径的可执行文件创建被拒绝；干净检出的标准 Electron 安装现已成功。但旧隔离包与全新源码 Electron 均出现 Studio/CDP 初始 200 后无响应。不启用 CDP 驱动也能复现。隐藏启动时原生窗口枚举未返回目标；增加 `MY_MATE_LIFECYCLE_VISIBLE=1`（正常 `windowsHide:false`）后，`@oai/sky` 已返回真实 My Mate Studio 窗口。随后读取/激活窗口返回 `Computer Use app approval timed out`，未取得可交互状态；服务端探测仍超时。窗口隐藏与服务无响应不能混为一个原因，现有证据不足以将无响应归因于产品、运行环境或安全软件。

会话切换继续执行、真实点击恢复、最终 DAG 节点结束等交互流程，仍需在能够持续操作原生窗口的环境中完成。未用浏览器页面、HTTP 200 或单元测试替代。20180–20183、20280–20283 及 20380–20383 隔离测试进程及监听的清理记录见阻塞证据。只读诊断确认 Electron 和 Explorer 同属 Windows Session 1；Electron 线程处于等待状态，但没有足够证据识别发起方或根因。

证据和复跑命令：[Electron 验收阻塞记录](../../../output/claude-optimization-20260918/electron-native-e2e-blocker-workpack2.json)。

## 实现边界

- Firewall 约束固定 IP 和端口，不验证 HTTP 域名身份；DNS 改变需新建 lease。
- 扩展 grant 不是任意 JavaScript 的进程内沙箱；远程服务未变更可见身份时，其实现变化无法由本地摘要识别。
- Plugin 本地版本治理不包含远程市场、签名分发服务或自动安装依赖。
- 执行分类统计按 Session 汇总，不完整重建混合多轮执行事件。
- GitHub 登录当前不可用，未推送，也未宣称远端 CI 通过。
- 安装日志报告了现有依赖告警；额外 `npm audit --json` 被自动审批拒绝，因为它会向 registry 发送私有依赖图。本地缓存没有可用 advisory 明细，未确认 critical 告警的包名或影响范围，未执行自动依赖升级。这六项的验收不能替代依赖安全审计。

协议说明：[执行分类](../../architecture/execution-classification.md)、[扩展授权](../../architecture/extension-authorization.md)、[模块维护](../../architecture/module-maintenance.md)。
