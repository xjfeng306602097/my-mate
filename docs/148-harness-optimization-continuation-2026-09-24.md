# Harness 优化续跑记录

日期：2026-09-24。承接 doc 147 的四阶段执行顺序。

## 已修复并验证

- Windows guarded write：`FILE_RENAME_INFO` 缓冲区保留 UTF-16 终止 WCHAR，消除随机文件名后缀和批量重命名失败。工作区写入、100 文件 Change Set、真实 junction 竞争等 37 项通过。
- 路径、分页、容器和入口协调器：定向回归 72 项通过；评审探针确认父目录替换未越界写、应用 `--rm` 参数保留、转义页可读、分页按 v2 byte offset 连续。
- Desktop resilience runner：Node 22 测试命令补上 `--experimental-sqlite`。无 UI 矩阵五个场景全部通过。
- Workflow 权限：Human Gate、End、Reducer 等非 Agent 节点不再继承 orchestrator 工具和 Workspace 写权限。原 production-incident E2E 的只读权限断言已通过；DAG/Reviewer 回归 17 项及 Control Plane 类型检查通过。
- Desktop Workflow E2E：Registry 和 Session API 改走 Desktop Gateway，不再绕过 trusted identity。
- Desktop conversation E2E：已选中目标模型时不重复打开 picker；输入节点重渲染后重新聚焦当前节点。

## 已补验的现有能力

- DAG 取消传播、保留子 DAG 策略、外部取消 heartbeat、权限继承：7/7。
- DAG 真实进程重启：file-json、SQLite、relational-primary 及 terminal crash window：7/7。
- Runtime Worker 子进程恢复 smoke：通过，事件序列恢复到 completed。
- Planner、交付质量、Memory 隔离/召回定向评测：17/17。它们是确定性本地语料和夹具，不等于真实模型质量基准。
- Studio syntax/interaction：503/503，layout-only runtime graph fixtures 通过。

## 本次续跑结果（2026-09-24，隔离 Desktop profile）

整体状态：部分通过，仍不能宣布全部验收完成。以下真实失败和范围限制保留，不以跳过、夹具或文字计划替代成功证据。

| 原阻塞 | 本次结果 | 证据 |
|---|---|---|
| Docker 引擎未启动 | 已恢复 Docker Engine 29.8.0；真实容器、超时/取消清理、Worker/防火墙测试通过 | `output/harness-continuation-20260924/docker-container-lifecycle-smoke.json`、`artifact-worker-smoke.log`、`runtime-worker-smoke.log`、`firewall-keeper.log`、`firewall-provisioner.log` |
| Workflow Agent Work selector | 已修复过期 selector、父运行关联、活动面板滚动/展开状态；真实模型 11 节点完成，Reviewer accepted，最终汇总完成契约 satisfied | `output/harness-continuation-20260924/workflow-verified/incident-evidence.json` |
| Conversation 物理发送未进入 Provider | 隔离 Electron profile 完整通过；2 次夹具 Provider 请求，断连、刷新、服务重启、自动恢复、并发防重复和终态检查通过 | `output/desktop-conversation-resilience-e2e/2026-09-24T03-45-22-093Z/evidence.json` |
| Live Provider 全 skipped | Codex 实际执行通过：26 条 native evidence，2 次工具调用/结果，关联正确，有 usage；其余未配置 lane 仍 skipped | `output/harness-continuation-20260924/live-codex.json` |
| 自主拆解/Memory/Office/隔离 | Office 内容保真通过；真实 Memory 小样本已测；自主执行和凭据边界仍有明确失败 | 见下文 |

### 恢复与修复范围

- Docker 原因为 Windows 上旧 `sailor-ingest.sock` / `docker-secrets-engine/engine.sock` 不可访问。停止失败启动的 Docker 进程，保留并改名两组运行目录后重建。未恢复出厂、未删除镜像/卷。备份在 `C:/Users/shaw3/AppData/Local/Docker/run-backup-20260924-harness`、`run-backup-harness-0344` 及同级 `docker-secrets-engine-backup-*`。引擎保持运行。
- Desktop 验收使用 `tmp/harness-continuation-20260924/profile` / `runtime` / `workspace`，服务端口 20472–20474，CDP 20475，禁用 GPU。它证明隔离 profile 可以完成流程，不足以确定旧 profile 物理点击失败的唯一原因。
- Workflow 使用真实 `deepseek-v4.1-flash`，场景为合成事故、只读推理，未执行生产操作。既有 Provider 凭据仅在内存中转移到隔离 profile 的加密存储，没有输出明文。
- Combine/Join 原先创建运行时漏设 `parent_agent_run_id`；现在与 Agent 节点共用父运行解析。汇总运行属于根运行的子运行，不能仅凭 `node_run_id=null` 就当成第二个根。
- Human Gate 审批回执原先未进入下游依赖结果。现在下游可获得持久化 `gate_id`、状态、响应及 gate 引用；已有历史回执同样可读。字段读取说明明确禁止把整个结果的 digest 当作字段 digest，未放松摘要校验。
- Workflow 的原运行曾因回执缺失停在 remediation；修复后通过产品 retry/run 入口继续并完成。最终 UI 验收是恢复后的完整终态及父子导航检查，不是一次未中断的全新全流程运行。失败历史保存在 `workflow/`、`workflow-final/`、`workflow-completed/` 等目录。
- Workflow 活动栏现在保存滚动位置，展开状态复用现有 `taskGuideGroupsExpanded`，按 Session 隔离。测试点击活动面板里的实际节点，避免选中折叠消息里的隐藏按钮。
- Live runner 使用正确的单项测试文件及 Node SQLite 开关；exit 0 但缺结构化 native/tool/usage 证据现在判失败。流式文本按原片段拼接，避免插入换行破坏标记。先前“直接 `--require-configured` 全 skipped 仍 exit 0”的记录不准确：当时 npm 嵌套转发丢失了参数；直接调用脚本已验证 exit 1。
- Skill 的 public 网络权限拒绝移到临时目录分配之前，避免拒绝路径留下新建临时工作区。

### 自主规划：真实提案生成通过，执行未通过

- `autonomy.json`：首次仅文字计划，无真实提案；追加请求仍失败。定位到否定词跨句匹配，把“不需要脚本。请……dag_propose”判为拒绝编排，移除了规划工具。
- 修复 `orchestration-policy.ts`：否定范围不跨中英文句子/分句；显式识别 `dag_propose`。保留真正“不要 DAG”的行为。
- `autonomy-fixed.json`：真实模型生成动态计划，又被“自行决定……依赖关系”误判为用户指定的未解析依赖。修复 `dag-intent-topology.ts`，不把“依赖关系”这一名词当作“某节点依赖某节点”指令。
- `autonomy-final.json`：相同业务数据、未预设节点或拓扑，真实模型自主生成 6 节点可审批提案（建模、两条计算分支、汇总、Reviewer、人工确认）。经产品确认/运行入口执行后只完成首节点；后续节点被跳过，DAG 未完成。
- 明确反例：模型把 `model`、`feasible_matrix`、`ranking` 等数据字段作为 `from_port`，而执行器将其解释为控制流 outcome。首节点没有输出对应 outcome，依赖判定不满足。提案验收尚未拦截这种不可执行设计。Reviewer 输出契约也出现 enum 结构误用，未到达该节点，不能宣称修复或验证。
- 独立枚举 oracle 已保存全部 16 个组合：最优为 A+B+D，成本 95、人力 7、净收益 205。最终 DAG 没有交付可与 oracle 比对的结果，不能凭首节点推导或提案文本标为成功。

### 真实 Memory 小样本审计

`services/control-plane/scripts/real-memory-audit.ts` 只读原 SQLite 的 5 条持久 Memory，复制到新审计目录后调用真实检索器。9 条查询（5 条正例、4 条无答案），标签由本次助手阅读来源后编写，**不是独立标注基准**。

- Recall@3：1.0；按实际返回条目计算的 precision：0.8333；无答案误召回：0/4；含冷启动 p95：257.77 ms。
- 跨用户无泄漏、副本版本更新可见、删除后不再召回：通过。
- 来源内容包含临时任务叙述、自我介绍、截断搜索片段；真实 Memory 内容质量不能仅凭检索指标宣称合格。仍缺独立、代表性、足量语料及语义标签。
- 证据：`output/harness-continuation-20260924/real-memory-audit.json`。原 Memory 未修改。

### Word / Excel 内容验收

通过产品真实 Artifact Worker 从既有 Session `sess_20260906T140614903Z_000_qjgj76` 的原始工具参数恢复生成《二十四节气蔬菜表》，没有修改原 Session。

- Excel 全部 24 行、5 列与源数据精确回读一致；Word 包含全部源单元格内容。
- 产品容器 LibreOffice/Poppler 渲染：Excel 1 页、Word 7 页；PDF 文本覆盖所有单元格、无空白页。8 张页面图片均人工视觉检查，无缺字、重叠或裁切。Word 跨页较多、版面稀疏，不宣称精美排版。
- 这证明文件级内容保真，不证明原饮食建议的医学正确性，也不等于新的真实模型自主创作验收。
- 证据及文件：`output/artifact-recovery/sess_20260906T140614903Z_000_qjgj76/2026-09-24T03-53-49-860Z/`。
- XLSX SHA256：`df5f0118a0e19f7d80c85f052e87e66304f2186760c155fe3a7f1d0daa6e7561`；DOCX：`c2fd1d08e445e3972d606f25c3b3ff40860f2e2f29ae9f33ec572dfb6f3704e5`。

### 网络与凭据边界

- `execution-entry-isolation-smoke.ts` 真实 Docker 8 项通过：可达网络正基线；Command/Skill/Artifact 的 network-none 拒绝出站且无宿主凭据 canary；Command/Skill/Service 的 production public 未授权拒绝；Service 在显式标注 development unrestricted 的实际容器内无宿主 canary，容器清理完成。
- Firewall keeper 12 项通过，覆盖子进程、指定端口、带可达正基线的 DNS/IPv6 拒绝、iptables 篡改及清理；provisioner 证明 Worker 实际进入对应 namespace 并可访问 Manager。
- Command/Skill/Service 尚无受限 public allowlist 实现；当前生产默认拒绝，显式放宽才走 unrestricted。不能把默认拒绝描述为完整的 public 网络能力。
- **凭据验收失败**：真实 Codex harness 启动本地 mock app-server 后，可以读取无关宿主环境 canary（仅布尔结果，未读取真实密钥）。`credential-boundary.json` 明确 `passed:false`。
- `runtime-worker/src/harness/codex-appserver.ts` 及 `claude-agent-sdk.ts` 仍合并 `process.env`；`control-plane/src/node-provisioner.ts` 仍将 managed Provider key 写入 env-file 注入容器。尚无只绑定本次运行的短期 Provider 代理 token、过期/撤销闭环。普通 Command 的环境白名单不能消除这一反例。

### 当前代码验证

- Control Plane 类型检查通过；Studio 全量 syntax/interaction 检查及 layout fixtures 通过（最终计数见 `studio-check.log`）。
- 规划路由/拓扑回归 31/31；Human Gate 回执、Combine/Join 父关联、Reviewer 回归 3/3；Live evidence 门禁 7/7。
- UI 新增滚动恢复和展开状态回归，详情见 `rail-regression.log`。
- 一次扩展 DAG 测试及一次定向测试因失败断言输出长时间不返回而中止；修正 gate evidence 引用后定向 3/3 在 3 秒内完成。未把中止的测试计为通过，也未宣称全量 Control Plane 回归通过。

## 证据位置

- 后端 resilience：`output/desktop-resilience-matrix/2026-09-24T02-55-09-699Z/report.json`
- Workflow UI：`output/desktop-workflow-production-e2e/incident-evidence.json`
- Conversation UI：`output/desktop-conversation-resilience-e2e/latest.json`
- 对抗探针：`output/harness-rescore-20260924/probe-results.json`

新增证据集中在 `output/harness-continuation-20260924/`。仍未关闭的验收项是自主计划可执行性/最终内容、独立 Memory 质量基准、受限 public 全入口能力以及短期 Provider 凭据隔离；不据此上调综合评分。
