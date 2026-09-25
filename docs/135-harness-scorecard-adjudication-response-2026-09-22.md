# Harness 评分复核与后续优化

日期：2026-09-22  
对象：[Fable 原始裁决包](./134-harness-scorecard-adjudication-packet-2026-09-22.md)  
范围：当前 Windows 工作树的源码、针对性测试及官方文档复核。未修改产品代码。

## 1. 裁决

Fable 对工程收敛、长任务上下文质量和执行边界一致性的担忧合理；用文件名/关键词计数推导能力缺失、用模块数量推导满分的方法不合理。原始三方总分与排名应撤回。

My Mate 有真实的容器隔离、网络包过滤、上下文压缩和输出缩减实现，但不能因此宣称所有执行路径同等受控、压缩无损或已经达到生产验收标准。本轮还复现了输出缩减的硬边界缺陷。

## 2. 逐项更正

### A. “firewall_allowlist 只是枚举，没有包过滤”：错误

完整源码调用链为：

- `services/runtime-worker/egress-enforcer.sh:8`：IPv4 OUTPUT 默认 DROP，拒绝 Docker DNS，按固定 IP/端口允许 TCP；同文件也设置 IPv6 OUTPUT DROP。
- `services/runtime-worker/egress-enforcer-check.sh:4`：检查默认策略、DNS 拒绝和目标规则。
- `services/runtime-worker/Dockerfile:58`：安装 iptables，复制启动和检查脚本。
- `services/control-plane/src/node-provisioner.ts:707`：firewall 模式启动 keeper；`:731` 设置实际 enforcer entrypoint；`:740` 等规则确认后再启动 Worker；`:771` 加入 keeper 的网络命名空间。
- `node-provisioner.ts:761`：Worker 使用 cap-drop ALL、no-new-privileges、非特权用户配置、只读根文件系统及受限 tmpfs。

原报告漏查 `.sh`，又漏掉 `node-provisioner.ts`，不能据此判“无 OS 级约束”。Docker 的 namespace、能力裁剪和只读挂载也是 OS 强制边界，不要求一定自研 bwrap/Landlock。

**仍需优化：执行入口一致性。** `skill-script-runner.ts:79`、`conversation-coding-workspace.ts:1116`、`artifact-worker-runner.ts:252` 与 Worker 的 Docker 参数和网络模式不同。Skill/command 的 public 模式使用 bridge，没有复用 Worker 的固定目标防火墙。这不自动证明越权，但必须明确各入口的授权语义，防止 UI 的“受限网络”承诺超出实际执行范围。`proxy_allowlist` 当前拒绝启动的行为合理。

**本轮运行边界：** `docker info` 无法连接 `dockerDesktopLinuxEngine`，所以确认的是代码及确定性测试，未重跑真实防火墙或逃逸 E2E。不能将“实现存在”写成“本机当前运行验收通过”。

### B. “上下文工程 1 分、没有 compaction”：错误

- `context-engine.ts:143`：按优先级和 token 预算组装上下文；`:189`：Session 级压缩锁。
- `conversation-provider.ts:1153`：调用 Provider 生成持久工作摘要；`:1257`：跨轮阈值触发、模型回退、压缩指标与失败处理。
- `conversation-provider.ts:1976`：工具结果缩减；`:2184`：本轮工具输出进入下一次 Provider 请求前即处理。
- `conversation-provider.ts:2285`：轮内压力压缩、重复结果缩减、近期尾部保留、恢复快照。
- `conversation-provider.ts:4023` / `:4707`：两条 Provider loop 调用；`:4205` / `:4866`：工具结果接入点。
- `agent-dependency-result-reader.ts:36`：DAG 上游结果已有受授权、版本绑定及 digest 约束的分页回读。

缺少独立 `compaction/` 目录不代表缺少能力。这里应评估边界与质量，而不是重建一个压缩框架。

### C. “无超大输出治理”：过重，但抓到了真实短板

已有缩减和 DAG 专用分页回读，但通用工具结果的缩减仍存在以下复现：

| 输入 | 当前输出 | 实际问题 |
|---|---|---|
| `{ok:true, message:'x'.repeat(100000)}`，100,024 bytes | 100,094 bytes，`compacted:true` | `message` 等保留字段未再次限长，缩减结果没有硬上限，甚至增大 |
| 300 条结构化 `results`，含中间关键事实 | 仅 `compacted / original_size_bytes / keys / results_count` | 关键事实从模型可见结果消失，缩减对象没有通用完整结果定位符/回读指引 |

这是模型可见信息丢失，不等同于所有持久化原始记录已删除；普通路径在 `conversation-tools.ts:3455` 完成 action 后才返回结果。应优先复用 action/result 存储和已有 DAG 分页契约，补足通用回读，而非另建平行存储体系。

复现命令（仓库根目录，实际执行过）：

```powershell
@'
import { compactToolResultContent } from './services/control-plane/src/conversation-provider.ts';
const input = {ok:true, message:'x'.repeat(100000)};
const output = compactToolResultContent(input);
console.log(Buffer.byteLength(JSON.stringify(input)), Buffer.byteLength(JSON.stringify(output)), output.compacted);
console.log(compactToolResultContent({results:Array.from({length:300}, (_,i)=>({id:i,fact:i===150?'CRITICAL_MIDDLE_FACT':'normal'}))}));
'@ | node --experimental-sqlite --import ./services/control-plane/node_modules/tsx/dist/loader.mjs --input-type=module -
```

### D. “分类法收敛未做”：错误；“执行边界未收敛”：证据不充分

`execution-classification.ts:13` 起已有集中映射，`orchestration-policy.ts:33` 和 `execution-effectiveness.ts:38` 在使用。编排决策、实际执行形态和报表桶是不同语义，不需要强制变成同一个 enum。

`control-plane-in-process | runtime-worker` 表示执行位置，Codex 的 read-only/workspace-write 表示权限，两者不能按枚举项数量对比。保留两种执行位置也不能单独证明 loop 有重复缺陷。真正的要求是取消、预算、工具授权、恢复及终态协议在各路径上一致，并对高风险任务强制选择合适边界。

### E. Codex 和 DeepSeek Harness 的事实与比较口径

本轮实际获取的官方页面：

- [Codex Open Source](https://learn.chatgpt.com/docs/open-source)：明确列出 Codex CLI 的公开源码 `openai/codex`。原文“CLI 闭源，无法读实现”错误。
- [Codex CLI](https://learn.chatgpt.com/docs/codex/cli)：明确列出 `codex resume`。不能因导航没找到 resume 就按恢复能力不足评分。

仅比较 CLI 的原生预览 UI 时，应该将桌面体验另列或标记不适用；不能用 My Mate Desktop 的预览给 Harness 核心加分，再用 Codex CLI 没有同形 UI 扣分。本轮没有完成 Codex 全源码或 Hermes 复核，不给它们新的总分。

本地 DeepSeek Harness HEAD 为 `47f943859b`（2026-08-13），不能不加版本说明就代表其最新生产能力：

- `packages/sandbox/sandbox-local/src/index.ts:3` 声明 Windows 使用 ACL restricted-token runner。
- `packages/sandbox/sandbox-windows-acl/README.md:9` 中 AppContainer 出现于被否决方案的解释，不能按关键词次数推断“已采用 AppContainer”。
- 同 README `:77` 明确写受限的是写入，读取、网络和进程可见性不受此机制约束。原报告对其三平台隔离满分的证据不充分。
- `packages/spill/spill-policy/README.md:13`：未配置 maxInlineBytes 时策略不启用；`:45` / `:58`：存储失败或 locator notice 无法装入预算时保留原输出。该设计有优点，也有边界，不能只读包名便判完备。

DSH 的模块化、可替换能力边界和 spill 协议值得参考；它们不等于无需测试即可打 5 分。

### F. 其他应保留或撤回的判断

- **保留：** 工作树大量未提交（本轮开始计数 880，HEAD 仍为 363a6c6）；三个大文件的维护负担；relational-only 目前限 conversation（`relational-cutover.ts:713`）；真实 Provider 与生产恢复证据尚需收敛。
- **纠正：** file-generation 并非没有测试：`test/conversation-workspace-deliverable.test.ts:8` 直接导入相关函数。本轮该文件已运行通过。
- **纠正：** `docs/` 没有对应记录的主张不成立，已有 `docs/reviews/2026-09-19/conversation-files-fix.md` 与 `dag-file-delivery-permissions.md`。
- **纠正：** 无 shell/terminal 命名模块不等于无命令执行，`runConversationWorkspaceCommand()` 和 `runSkillScript()` 已存在；交互式 PTY/LSP 是另一层需求。
- **撤回满分：** 28 个 Memory 文件不能证明召回质量；产物闭环不能证明最终安装包、所有文件类型和失败场景完备。两项都需要业务验收。
- **UI 待运行时复验：** 本轮未操作 Electron。既不认定 docs/130 四项仍未修，也不宣布全部完成。节点全部成功而交付失败时，应保留真实节点成功事实并单独解释交付失败，不应为了颜色一致伪造失败节点。
- **许可证：** 未确认项目是否需要公开分发前，不将缺开源许可证作为内部产品质量扣分项。
- **算术：** 原表总分计算本身正确，但 24 − 23.8 = 0.2，其余六项净贡献应为 +0.2，不是原文的 +1.4。

## 3. 暂定评分：说明范围，不制造新排名

为便于对照保留原权重；以下仅为源码与本轮有限验证支持的工程判断，不是标准化 benchmark，0.5 分不代表测量精度。原尺子的“多后端=5”也应改为关键场景有可复跑验收证据，避免奖励不必要的抽象。

| 维度 | 权重 | Fable | 本轮暂定 | 原因 |
|---|---:|---:|---:|---|
| 隔离与权限 | 20 | 2 | 3.5 | Docker/防火墙真实接线；不同执行入口策略一致性及运行验收不足 |
| 上下文工程 | 15 | 1 | 3 | 跨轮/轮内压缩已接入；硬限长和通用完整结果回读有具体缺口 |
| 执行与编排 | 15 | 4 | 4 | 既有 DAG 协议优势成立；不以此证明规划质量和生产恢复完备 |
| 工具与扩展 | 12 | 3 | 3.5 | MCP/Skill/Plugin 和命令执行已有；是否需要 LSP/通用 hooks 取决于场景 |
| 持久化与恢复 | 12 | 3.5 | 3.5 | 既有恢复机制保留；迁移退出和同版本进程重启验收仍未收口 |
| 工程健康度 | 10 | 2.5 | 2.5 | 宿主检查通过，但提交基线及大文件维护问题真实 |
| Memory | 8 | 5 | 3.5 | 治理链路较完整；缺召回质量与业务使用效果的充分证据 |
| 产物交付 | 8 | 5 | 4 | 功能闭环明确；最终安装包/异常状态矩阵仍需验证 |
| 合计 | 100 | 59.6 | **68.8** | 约 69 分的内部工程判断，不可与未经重新校准的竞品总分排名 |

原权重适合重视不受信任代码的场景，但安全关键项应单独做通过/不通过门禁，不能被 Memory 分数抵消。针对长任务与多 Agent，可用权重 15/15/20/10/15/10/8/7（同表维度顺序），相同原始分得到 **69.2**；换权重没有改变优先级。

“补隔离与上下文即可与 DSH 同档”不成立：两项不是从无到有，DSH 满分证据不足，而且规划质量、发布可复现性、跨进程副作用恢复和真实 Provider 故障仍须独立验证。

## 4. 推荐落地顺序与验收条件

| 顺序 | 任务 | 最小实现方向 | 验收条件 |
|---|---|---|---|
| 1 / P0 | 修复通用工具输出治理 | 在现有 compactor 加最终序列化硬限；复用 action/result 保存完整内容，返回带范围授权和版本摘要的回读引用；覆盖流式/非流式入口 | 100KB message、1MB 嵌套 JSON、多语言、超长 keys/路径均满足输出上限；中间事实可分页找回；跨会话读取拒绝；重启后同一引用可回读 |
| 2 / P0 | 收口执行入口权限契约 | 对 Worker、workspace command、Skill、Artifact 列实际执行矩阵，复用已有 Docker 安全策略；public 与 allowlist 明确区分；不可用时 fail closed | 每条入口的子进程网络、越界写入、只读路径、资源限制均有实测；UI/API 如实表达实际边界，不静默转本地或 bridge |
| 3 / P0 | 可复现发布与真实生产 E2E | 整理当前变更成审阅批次，在干净版本构建安装包；恢复 Docker 后运行既有 firewall/provisioner 和 restart smoke；补真实 Provider+Electron 主链 | commit、构建、安装包与证据同源；控制面/Worker 重启后不重跑完成节点、不重复副作用；最终文件可预览保存 |
| 4 / P1 | 长任务压缩质量和规划 evaluator | 复用现有 evaluator 和快照；使用真实任务题库验证约束保留、Agent 角色/拓扑、上游事实与交付结果 | 多轮压缩、汇总和恢复后关键约束/引用不丢；结构化成功不能掩盖事实或交付缺失 |
| 5 / P1 | 历史 DAG 和存储兼容退出 | 复用 repair dry-run、迁移与 observation 门禁；先列影响再迁移 | 历史 completed/awaiting_acceptance 可解释修复；备份恢复通过；有消费者观测再删除兼容字段 |
| 6 / P1 | Memory 质量与桌面状态验收 | 标注召回数据集；在最终安装包检查 Running/Waiting/Blocked/Failed/Completed、文件和恢复操作 | precision/recall 与误召回可回归；全界面状态源一致，交付失败不冒充执行失败；窄窗/高缩放可用 |

第 1、2 项实现期间即可整理提交和发布证据，不必等全部功能完成后再做工程收敛。暂不增加全平台原生 sandbox、多套 Memory 存储、LSP、远端 Plugin 市场或大规模 monolith 重写；有明确用户场景后再立项。

## 5. 本轮验证记录

- `npm run check`：Windows 宿主 exit 0，包含各包类型/语法检查及 Desktop 90/90 测试。
- Control Plane 4 个针对性测试文件：context-engine、conversation-provider、runtime-worker-network-policy、conversation-workspace-deliverable，共 **73/73 通过**。
- 手动最小复现：100KB message 缩减后仍超大；结构化 results 丢失模型可见中间事实，两项均确认。
- 日志：`output/scorecard-adjudication-20260922/check.log`、`focused-tests.log`。
- 未运行全量 `npm test`；不能把 73 项等同于全仓测试通过。未跑真实 Provider、真实防火墙和 Electron E2E；Docker 引擎当前不可达。
- 保留 Fable 原文并添加纠正入口；本轮仅变更评审文档，没有修复上述产品代码缺陷。
