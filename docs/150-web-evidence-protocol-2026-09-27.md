# 网页证据协议：设计

日期：2026-09-27。承接 [docs/146](./146-uiux-review-desktop-studio-2026-09-24.md) 的 U-27 / U-28 / U-29，以及 [doc 147](./147-harness-fix-versus-evidence-plan-2026-09-24.md) 里 D9 “引用 / 产物判定”缺口。本文是交给实现方的设计，不表示已经实现。

## 0. 结论

网页检索本身已经是 Agent loop 里的工具，模型自己决定搜几次、开不开页面。缺的是**证据协议**：搜到和读到的东西没有登记成一等“来源”，子 Agent 交给汇总和主 Agent 的只有自由文本，最终回答里的数字和来源没有绑定，界面上也没法核对。

本设计借鉴 OpenAI Web Search 公开的行为和输出协议（`web_search_call` 记录 + 带 `url_citation` 的回答）。只复刻它的 Agent loop、证据协议和 UI 行为，不假设 Codex 内部的搜索服务、排序或缓存实现。搜索质量本身由 provider 层负责（U-29 的免密钥引擎链，以后付费引擎以插件方式接入），不在本文范围。

## 1. 现状

已经有、要复用的：

| 能力 | 位置 | 说明 |
|---|---|---|
| 检索工具在 loop 里 | [bundled-plugins.ts](../services/control-plane/src/bundled-plugins.ts)、[web-capabilities.ts](../services/control-plane/src/web-capabilities.ts) | `web.core` 插件注册 `web_search` / `web_fetch`；模型决定调用次数 |
| 每次调用完整落盘 | [conversation-action-store.ts](../services/control-plane/src/conversation-action-store.ts) | Action 保存查询、provider、attempts、结果网址 / 标题 / 摘要、抓取正文、`fetched_at`、`evidence_kind`、`truncated` |
| 大结果按 digest 分页回读 | `tool_result_read`（[conversation-tools.ts](../services/control-plane/src/conversation-tools.ts)） | locator = action_id + digest |
| 节点结果引用 Action | `AgentResultRecord.evidence_refs`（[types.ts](../services/control-plane/src/types.ts)），由 `nodeEvidenceRefs` 填（[agent-dag-runner.ts](../services/control-plane/src/agent-dag-runner.ts)） | 只到 action_id，不带网址 / 标题；门控节点已用 `agent-dag-gate:<id>` 前缀 |
| 不可变依赖交接 | `dependencyResultBundle` / `agent_dependency_result_read` | 结果绑定 + `result_digest`，下游按 pin 读上游 |
| 节点证据视图 | `GET /api/agent-dags/:dagId/nodes/:nodeId/evidence`（[agent-dag-evidence-view.ts](../services/control-plane/src/agent-dag-evidence-view.ts)），Studio “Inspect evidence” | 看得到 Action 和消息，但没有来源一级的视图 |
| 网页证据是否可用 | `usableWebEvidence`（agent-dag-runner.ts） | 区分正文、登录 / 验证页、空内容、只有搜索摘要 |
| 事件日志 | `appendConversationEvent`（[conversation-event-store.ts](../services/control-plane/src/conversation-event-store.ts)）、DAG 事件 | 每个 Session / DAG 一条有序事件流 |

缺口（都在最近的复盘里出现过）：

- **G1 来源不是一等对象。** 没有来源 id；同一网址多次抓取无法去重、无法被引用；“只看过摘要”和“读过正文”混在一起。
- **G2 交接靠自由文本。** 汇总节点和主 Agent 汇总（`synthesizeAgentDagOutcome`，[app.ts](../services/control-plane/src/app.ts)）拿到的是最长 8000 字的 `summary`，网址混在正文里（vvz53j 的汇总只能从正文里抄网址）。
- **G3 结论和来源不绑定。** 最终回答里的数字追不到具体来源，编造的网址也没有办法拒绝。
- **G4 界面不能核对。** 没有可点击的结构化引用和来源面板，任务结束后无法逐条复核。
- **G5 检索过程只能从 Action 列表拼。** 没有“一轮检索”的概念，也没有面向 UI 的检索事件。

## 2. 原则

1. **服务端登记，模型只引用。** 来源由 Control Plane 在工具完成时登记，模型只能引用已登记来源的标签，不能自己造来源。
2. **复用现有记录，不重复存正文。** 来源记录只存身份和摘要级元数据，正文仍在 Action 结果里，通过 action_id + digest 回读。
3. **引用可验证。** 每个引用都能解析到本任务（主 Session 及其子 Agent Session）登记过的来源；解析不了的在服务端标出来。
4. **渐进收紧。** 先登记、再交接、再解析引用，最后才让完成契约强制引用。每一步都能单独合并。
5. **与 provider 无关。** 来源记录只关心结果，不关心来自 360、Bing 还是以后的插件引擎。

## 3. 数据模型

### 3.1 WebSource

| 字段 | 说明 |
|---|---|
| `source_id` | `wsrc_` + 随机 id |
| `label` | 任务内短标签 `S1`、`S2`…，按登记顺序在**根任务**范围内分配（子 Agent 登记的来源也用根任务的计数器），回答里用它引用 |
| `workspace_id`、`root_session_id` | 根任务 = 用户看到的 Task；子 Agent 的来源归到其 DAG 所属 Session |
| `session_id`、`agent_dag_id`、`node_id`、`agent_run_id`、`execution_generation` | 由谁、在哪一步、第几次执行时拿到的 |
| `action_id`、`result_locator` | 指回 Action；正文按现有 `tool_result_read` 回读 |
| `kind` | `search_result`（只有标题 / 摘要）、`page`（读过正文）、`document`（PDF / XLSX 抽取）、`browser_snapshot` |
| `url`、`canonical_url` | canonical：去掉跟踪参数、fragment，host 小写 |
| `title`、`snippet` | 截断保存；**不可信内容**，展示时转义，写进提示词时标为数据 |
| `provider`、`query`、`rank` | 仅 `search_result` |
| `retrieved_at`、`http_status`、`content_type`、`evidence_kind`、`truncated` | 来自 Action 结果 |
| `content_digest`、`content_bytes` | 对抽取后的正文（或标题 + 摘要）做 sha256 |
| `usability` | `usable`、`login_or_challenge`、`empty`、`snippet_only`，复用 `usableWebEvidence` 的判定，拆成单页判定函数 |
| `created_at` | |

去重：同一根任务内 `(canonical_url, content_digest)` 相同就复用同一条来源和标签；内容变了就登记新来源（同 canonical_url、新标签），旧的保留，便于复核“当时看到的是什么”。

### 3.2 引用（Citation）

保存在 assistant 消息的 `content.citations`，以及汇总消息里：

```json
{
  "citations": [
    { "label": "S3", "source_id": "wsrc_…", "url": "https://…", "title": "…", "start": 120, "end": 124 }
  ],
  "citation_check": {
    "cited": 5,
    "unknown_labels": ["S9"],
    "unregistered_urls": ["https://…"],
    "usable_sources_available": 12
  }
}
```

`start` / `end` 是标签在回答文本中的字符位置，UI 据此把标签渲染成链接。

### 3.3 存储

新增 `web-source-store.ts`，按 conversation-action-store 的方式使用现有存储后端（file-json / relational primary 两种模式都要能跑）。需要的查询：按根任务列出、按 action_id 找、按 `(root, canonical_url, content_digest)` 去重、分配标签（每个根任务一个计数器，原子递增）。如果要加关系表，按 [doc 142](./142-durable-conversation-inbox-2026-09-23.md) 的做法追加新迁移，不改旧迁移。

## 4. 登记与事件

**登记点只有一个**：`executeConversationTool` 在工具成功完成、`completeConversationAction` 之后（conversation-tools.ts 的成功返回路径），对 `web_search`、`web_fetch`、`browser_snapshot` 调用 `registerWebSources(action)`。

- `web_search`：只有 `search_status = "results"` 时，逐条结果登记为 `search_result`。离题、没有结果、不可用时不登记，只发事件。
- `web_fetch`：登记为 `page` 或 `document`，`usability` 用单页判定；登录页、验证页也登记，但标成不可用，以便复核。
- 返回给模型的工具结果里加上标签：搜索结果每条带 `source_label`，抓取结果带 `source_label` 和 `source_id`。模型在回答里写 `[S3]`。
- 登记失败不能让工具调用失败（fail-open），但要发 `web.source_registration_failed` 事件。

事件（写入对应 Session 的 conversation 事件流；子 Agent 的事件写在它自己的 Session 里）：

| 你列的事件 | 事件类型 | payload 要点 |
|---|---|---|
| search_started | `web.search_started` | action_id、query、限定域名 |
| search_result_received | `web.search_completed` | provider、attempts、search_status、result_count |
| page_opened | `web.page_opened` | url、http_status、evidence_kind、truncated、usability |
| page_find_completed | `web.page_find_completed` | 见第 7 节，后续阶段 |
| source_registered | `web.source_registered` | source_id、label、kind、url、usability |
| search_round_completed | `web.round_completed` | 一次 Provider 轮次里的 web Action 数、新增来源数；在 provider loop 追加完 tool results 后发 |
| final_answer_with_citations | `conversation.citations_resolved` | message_id、citation_check |

DAG 节点完成时再追加一条 DAG 事件 `node.sources.captured`（该节点可用来源的 id 列表），节点证据视图据此显示来源。

## 5. 交接：子 Agent → 汇总 → 主 Agent

1. **节点结果带来源。** `saveAgentResult` 时，把该节点执行 Session（`nodeExecutionSessionIds`）里登记的可用来源以 `web-source:<source_id>` 追加到 `evidence_refs`，沿用 `agent-dag-gate:` 这种前缀约定，不新增字段。
2. **依赖包带来源表。** `dependencyResultBundle` 的每个依赖附 `sources: [{label, source_id, kind, url, title, retrieved_at, usability}]`，每个依赖最多 30 条；超出的通过 `agent_dependency_result_read` 分页读取。`result_digest` 要把来源列表算进去，保证下游绑定的是同一组证据。
3. **汇总提示给来源表。** 汇总节点和主 Agent 汇总（`synthesizeAgentDagOutcome`）的提示里单独给一张来源表（标签、标题、网址、类型、是否读过正文），要求只用表内标签引用，不得引用表外网址。来源表作为数据块给出，注明来自不可信网页。
4. **主 Agent 能查子 Agent 的来源。** `dag_status` 返回每个节点的来源数（可用 / 不可用）；新增只读工具 `web_sources_list`（T0，参数：可选 node_id、usability），返回根任务范围内的来源。

## 6. 回答中的引用

- **解析。** 每个 assistant 最终回答（直接对话、子 Agent 结果、汇总）在 provider loop 结束后解析 `[S#]` 标记（兼容全角 `［S3］`），对照根任务的来源生成 `citations` 和 `citation_check`，并检出回答里没登记过的网址。
- **第一阶段只标记不拦截。** 结果写入消息，发 `conversation.citations_resolved`，UI 可见。
- **第二阶段收紧完成契约。** 对需要网页证据的任务（复用 `requiresTaskWebEvidence` 的判定，它在工作区正在做的 `agent-task-web-contract.ts` 里）：
  - 有可用来源、回答却一个有效引用都没有：要求修复一次，仍然没有就判为 incomplete；
  - 引用了不存在的标签：同样修复一次，再判 incomplete；
  - 引用了 `snippet_only` 来源来支撑具体数字：给出警告。只凭搜索摘要支撑数字这种情况，先当警告，不拦截。
- **汇总也按同样规则检查**，失败时沿用 U-28 的草稿显示。

## 7. Studio

- 回答里的 `[S#]` 渲染成可点击的角标，悬停显示标题、域名和获取时间；点击打开网址。未知标签显示为警告样式。
- **来源面板**（任务级）：按节点 / Agent 分组，标出 `page` / `document` 与 `snippet_only`，标出不可用原因，可按可用性筛选；每条可以展开看摘录（通过来源详情 API）和 `content_digest`。
- 节点证据视图（Inspect evidence）加“来源”页签。
- 实现放独立模块（例如 `web-source-model.js`）和独立 CSS 文件；app.js 预算已接近上限，只加挂载点。

## 8. API

- `GET /api/sessions/:sessionId/web-sources?node_id=&usability=`：根任务范围内的来源列表。
- `GET /api/web-sources/:sourceId`：来源详情，附一段有长度上限的正文摘录（从 Action 结果读取，按 digest 校验）。
- 消息 `content.citations` / `citation_check` 写进 shared-types 和 OpenAPI；同步路由清单基线。

## 9. 后续工具能力（最后一步）

- **页内查找**：`web_fetch` 增加可选 `find`（关键词或短语），在已抓取正文里返回命中段落和位置，不重新请求网页；发 `web.page_find_completed`。
- **检索约束**：`web_search` 增加 `allowed_domains` / `blocked_domains`（对 provider 支持的用 `site:`，其余结果后过滤），以及时间范围提示。
- **预算**：离题 / 不可用的搜索是否计入检索额度，放到这一步再议（涉及 `webTurnState`）。

## 10. 分阶段与验收

| 阶段 | 内容 | 验收 |
|---|---|---|
| P1 登记 | 3、4 节：store、登记点、标签、事件、工具结果带标签 | 搜索 / 抓取后来源按根任务登记、去重、标签连续；子 Agent 的来源进入根任务；重启后来源和计数器仍在；file-json / relational 两种模式都通过 |
| P2 交接 | 第 5 节 | 依赖包和汇总提示里有来源表；`evidence_refs` 含 `web-source:`；重试（新 execution_generation）不重复计入同一内容；`dag_status` 返回来源数 |
| P3 引用与界面 | 6 节第一阶段 + 7、8 节 | 回答里的标签被解析；未知标签和未登记网址被标出；Studio 角标可点击，来源面板可筛选；API 与 OpenAPI 同步 |
| P4 收紧与工具 | 6 节第二阶段 + 第 9 节 | 研究型任务无引用或引用未知标签时先修复、再判 incomplete；页内查找、域名限定可用 |

端到端验收场景（全部用 `setWebRequestForTests` 模拟网络，不依赖真实搜索引擎）：

1. 四城并行调研（仿 vkmdo4）：4 个子 Agent 各自搜索、抓取；汇总提示里出现 4 组来源；最终回答的每个数字旁有可解析的标签。
2. 登录页 / 验证页：登记为不可用，不进入汇总来源表，面板里可见原因。
3. 模型编造 `[S99]` 和一个没抓过的网址：`citation_check` 标出；P4 后先修复、再判 incomplete。
4. Control Plane 在子 Agent 执行中重启：恢复后来源和标签不重复、不丢失。
5. 同一网页被两个子 Agent 抓到、内容相同：复用同一标签。

## 11. 衔接与风险

- 要改的文件（conversation-tools、agent-dag-runner、app.ts 汇总部分、types、OpenAPI、Studio app.js）都在当前工作区的未提交改动里，**等这批改动提交后再开始**。
- 复用 9e2905d 的 `usableWebEvidence`：拆出单页判定函数给登记用，节点完成判定继续用原函数，两者判定口径一致。
- 标题、摘要、正文都是不可信内容：UI 转义；写进提示词时放在明确标注的数据块里；永远不当作指令。
- 来源记录不存正文，保留期跟随 Action；删除 Session 时一并删除。
- 体积：每个依赖最多 30 条来源进提示词；app.js / app.ts 注意预算上限。

## 12. 给实现方的约定

- 基于包含 U-29（`claude/web-search-fix-20260927`）的分支开始，按 P1 → P4 顺序，每个阶段单独提交、单独可回退。
- 每个阶段都要跑：Control Plane 全套（`node test/run-all.mjs`）和 `tsc`，Studio `node scripts/check.mjs` 与测试，`check-quality-gate`、两项 OpenAPI 检查、文档链接检查。`web-research-extraction` 里的 PDF 用例在当前环境本来就失败，和本工作无关。
- 不改已有迁移；新表追加新迁移。新增 app.ts 导出前先确认是否必要。
- 每个阶段在 docs/146 追加一条记录，写明做了什么、验收怎么做、结果如何。
