# My Mate SQLite 关系化业务模型迁移方案

日期：2026-08-17\
状态：Proposal / 仅方案，不包含代码变更\
范围：Control Plane 持久化业务模型、迁移、回滚、验证和运维；不改变现有产品语义、API 契约或 Agent/DAG 状态机。

## 1. 结论

My Mate 当前已经把大量 JSON record 放进 SQLite，但还没有完成“业务模型关系化”。当前 SQLite 的核心结构仍是：

```text
json_records(path, parent_path, name, json_text)
logical_dirs(path, parent_path, name)
```

这解决了单文件持久化、事务、WAL 和部分扫描性能问题，但 Session、Message、Agent、DAG、Run、Memory 等业务关系仍藏在 `json_text` 中，数据库无法直接提供外键、唯一约束、增量查询、关系索引和跨实体事务不变量。

目标不是把所有文件塞进数据库，而是建立以下边界：

- SQLite 管理结构化业务事实、事件、状态、关系、索引和版本。
- 文件系统管理 Workspace 文件、Artifact blob、截图、日志、浏览器 profile、临时文件和可重新生成的导出物。
- Secret 只以加密 envelope 或操作系统凭据引用进入数据库，禁止明文落库。
- 当前 `json_records` 在迁移期作为兼容源和回滚镜像，最终退出活跃业务读写。

建议采用七阶段迁移，预计需要多个独立可审查批次。不要一次性重写全部 store，也不要让 JSON 模型和关系模型长期并列成为两个真相源。

## 2. 当前状态与事实基线

### 2.1 已经完成的能力

- fresh install 默认 SQLite。
- Desktop 可将 file-json 备份、迁移、校验到 SQLite。
- schema-v2 migration 支持 source/backup/target digest、失败恢复和 rollback。
- SQLite 使用 WAL、`synchronous=FULL` 和批量事务。
- 查询指标、cursor、derived index rebuild、capacity/compaction 已存在。
- 当前业务 store 已统一经过 `JsonStorageBackend` seam，具备替换入口。

### 2.2 尚未完成的关系化能力

- 业务字段仍主要存放在 `json_text`。
- 数据库外键不能保护 Session -> Message、DAG -> Node、Run -> Attempt 等关系。
- 多数查询仍沿用目录枚举、读取整条 JSON、应用层过滤和排序。
- append-only event 的 sequence/idempotency 约束没有统一下沉到数据库。
- 部分派生索引仍需应用层 rebuild 文件或 JSON record。
- file-json 和 `json_records` compatibility 仍是正式代码路径。
- 已安装 Desktop 数据可能仍持有 schema-v1 migration manifest，需要单独升级保护。

### 2.3 2026-08-17 本机样本

此数据只用于设计基线，不作为固定容量假设：

- Desktop SQLite：2,442 条 `json_records`，`PRAGMA integrity_check=ok`。
- 高容量类别包括 mission materializer events、session messages、conversation actions、audit events、Agent binding snapshots 和 Memory reviews。
- 仓库开发数据根仍有 63 个物理 JSON，尚未生成 migration manifest，因此仍会选择 file-json。
- Desktop 已完成旧 schema-v1 迁移，但 schema-v1 没有 schema-v2 的完整自动 rollback 保证。

## 3. 设计原则

### 3.1 单一事实源

任何时刻，每个业务领域只能有一个权威读源：

- Backfill 阶段：`json_records` 是权威源。
- Shadow 阶段：`json_records` 仍是权威源，关系表只做校验。
- Relational primary 阶段：关系表是权威源，兼容 JSON 只做事务内镜像。
- Relational only 阶段：停止兼容 JSON 写入，旧数据只读归档。

不能通过“关系表读取失败就静默读 JSON”掩盖关系化缺陷。失败必须暴露 domain、migration phase、watermark 和 remediation。

### 3.2 不改变业务语义

迁移必须原样保留：

- 所有业务 ID。
- sequence、attempt、version 和 idempotency key。
- 时间戳字符串及其时区语义。
- terminal 状态和错误码。
- source、provenance、digest 和审计链。
- Session、Workflow Run、AgentDag、AgentRun 的现有归属关系。

API DTO 可以继续保持现状，由 repository 在数据库行和 TypeScript record 之间映射。

### 3.3 约束优先于 ORM

不建议为此次迁移引入大型 ORM。当前项目是 local-first、Node `DatabaseSync`、单 Control Plane writer，最重要的是：

- 可审计 SQL migration。
- 明确 repository 边界。
- 稳定 prepared statement。
- 外键、唯一约束和事务不变量。
- 可测的 SQL query plan。

可以封装轻量 row mapper 和 statement registry，但不应生成隐藏 SQL 或隐式 lazy load。

### 3.4 规范化核心字段，保留受控 JSON 扩展

应关系化：

- ID、scope、owner、status、kind、version。
- 外键和稳定业务引用。
- sequence、attempt、priority、lease/fence。
- created/updated/started/finished/expired 时间。
- provider、model、token、cost、错误和终态。
- 常用筛选、排序和聚合字段。

可以保留为 JSON：

- 低频、provider-specific metadata。
- Tool arguments/results 的受限结构。
- 不参与约束或查询的兼容扩展。
- 事件 payload 中尚未稳定的细节。

每个 `*_json` 字段必须有大小限制、schema version 和解析失败策略，不能重新退化为“整条业务记录一个 JSON”。

### 3.5 append-only 与 projection 分离

- Event、audit、evidence、attempt history 是不可变事实。
- Session summary、Workflow Run summary、DAG grid、Task Activity 是派生投影。
- 投影必须能由 canonical rows/event rows 重建。
- projection 损坏不能反向污染 canonical 状态。

## 4. 目标持久化架构

```mermaid
flowchart LR
    API["API / Runtime / Studio"] --> Repo["Domain repositories"]
    Repo --> Tx["SQLite transaction coordinator"]
    Tx --> Canonical["Canonical relational tables"]
    Tx --> Events["Append-only event tables"]
    Canonical --> Projection["Rebuildable projections / FTS"]
    Events --> Projection
    Tx --> Compat["Temporary json_records mirror"]
    Repo --> Blob["Filesystem blob and workspace store"]
    Canonical --> Outbox["Durable jobs / outbox"]
    Outbox --> Worker["Runtime and artifact workers"]
```

### 4.1 数据库连接策略

建议保持单 Control Plane writer，并配置：

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA trusted_schema = OFF;
```

继续保留 data-directory lease。SQLite WAL 不能替代当前跨进程 ownership fence；在支持多 Control Plane writer 前，不得移除该 lease。

### 4.2 通用系统表

| 表 | 用途 |
| --- | --- |
| `schema_migrations` | SQL migration id、checksum、applied_at、duration、app version |
| `data_migration_runs` | 领域 backfill/cutover/rollback 运行状态和 digest |
| `data_migration_items` | 单实体迁移结果、source digest、target digest、失败原因 |
| `domain_cutovers` | 每个领域的当前 phase、watermark、primary source |
| `projection_checkpoints` | projection/FTS/materializer 已消费到的 sequence |
| `storage_health_samples` | integrity、foreign key、capacity、WAL、migration 状态 |
| `compatibility_usage` | 旧 reader/writer 的调用次数和最后使用时间 |

`PRAGMA user_version` 只能作为快速版本提示；真实 migration history 必须在 `schema_migrations` 中记录 checksum，防止同一版本 SQL 漂移。

### 4.3 通用列规范

建议约定：

- ID：`TEXT PRIMARY KEY`，保留现有 ID，不在迁移时重编。
- 时间：保留规范化 UTC ISO-8601 `TEXT`，避免迁移改变精度；高频排序可增加生成/物化 epoch 列。
- Boolean：`INTEGER NOT NULL CHECK(value IN (0,1))`。
- 乐观并发：可变 aggregate 使用 `row_version INTEGER NOT NULL`。
- 软删除：只有确有恢复/审计要求的实体使用 `deleted_at`；不要所有表统一软删除。
- JSON：命名为 `metadata_json`、`payload_json` 等，并附 `*_schema_version`。
- Digest：统一 lowercase SHA-256 hex，数据库加长度约束。
- 多租户：所有 workspace-scoped 表必须有 `workspace_id`，并将它放进主要 UNIQUE/index。

## 5. 领域模型与建议表

本节给出目标逻辑表，不要求一个批次一次建完。最终 DDL 应按实际 TypeScript record 再做字段级审查。

### 5.1 Workspace、Identity 与 Binding

| 主表 | 关键关系和约束 |
| --- | --- |
| `workspaces` | `workspace_id` 唯一；状态和版本 |
| `workspace_members` | `(workspace_id, principal_id)` 唯一；FK workspace |
| `local_projects` | workspace owner、root identity，不保存任意文件内容 |
| `workspace_bindings` | Session/Task/Project binding；活动 binding 唯一 |
| `task_workspaces` | `session_id` 唯一；project/workspace FK |
| `workspace_services` | workspace/binding/service 唯一；生命周期状态 |

本领域应先统一 `workspace_id` 的存在性，停止在 repository 中使用缺失 workspace 时的隐式 `default` 写回；历史兼容只能在 migration mapper 中处理。

### 5.2 Provider、Agent、Skill 与 Registry

| 主表 | 子表/关系 |
| --- | --- |
| `provider_definitions` | provider 能力和协议 |
| `provider_connections` | workspace/provider、默认 model、验证状态 |
| `provider_secret_envelopes` | connection FK、ciphertext、key version；禁止明文 |
| `model_deployments` | connection/provider/model 路由 |
| `agent_definitions` | workspace、published version、状态 |
| `agent_versions` | `(agent_id, version)` 唯一、immutable definition snapshot |
| `agent_binding_snapshots` | Session/Run/Node 使用的冻结 Agent+Connection 版本 |
| `agent_teams`、`agent_team_members` | 团队和成员关系 |
| `skills`、`skill_versions` | Skill canonical identity/version |
| `agent_skill_allowlist`、`agent_skill_denylist` | Agent version 的单向收窄权限 |
| `skill_invocations` | Session/AgentRun/Tool call FK 和结果 |
| `agent_capability_plans` | Proposal/Run 的冻结能力计划 |

Agent version 和 binding snapshot 必须 immutable。编辑已发布 Agent 产生新 version，不能覆盖历史 Run 所引用的记录。

### 5.3 Conversation 与 Session

| 主表 | 关键关系和索引 |
| --- | --- |
| `sessions` | workspace、parent/root session、状态、execution preference |
| `session_messages` | `(session_id, sequence)` 唯一；role、content、provider usage |
| `session_message_parts` | 可选：text/tool_call/tool_result/attachment 分段 |
| `session_attachments` | metadata、digest、外部 blob path，不保存大 blob |
| `session_interventions` | pause/resume/stop/recover 操作 |
| `conversation_actions` | `(session_id, idempotency_key)` 条件唯一；digest、终态 |
| `conversation_events` | `(session_id, sequence)` 唯一，append-only |
| `conversation_turn_leases` | `(session_id, lease generation)`，fence token 唯一 |
| `task_checkpoints` | Session/turn/action evidence 和恢复状态 |
| `notifications` | principal/session、read state |
| `session_bulk_operations` | 批量操作及 item 状态 |

推荐索引：

- `session_messages(session_id, sequence DESC)`。
- `session_messages(session_id, created_at DESC, message_id DESC)`。
- `conversation_actions(session_id, status, created_at DESC)`。
- `conversation_actions(session_id, arguments_digest)`。
- `conversation_events(session_id, sequence)`。
- `sessions(workspace_id, updated_at DESC, session_id DESC)`。
- `sessions(parent_session_id)`、`sessions(root_session_id)`。

消息内容可能很大，但仍可放 SQLite TEXT；附件、生成文件和模型原始二进制响应不进入消息表。

### 5.4 Workflow、DAG 与 Proposal

| 主表 | 子表/关系 |
| --- | --- |
| `workflow_runs` | 对现有 AgentDag/Run 的产品级只读归属，不建立第二状态机 |
| `agent_dags` | workspace/session、status、revision、terminal fields |
| `agent_dag_nodes` | `(dag_id, node_id)` 唯一；Agent binding snapshot FK |
| `agent_dag_edges` | `(dag_id, from_node_id, to_node_id, edge_kind)` 唯一 |
| `agent_dag_events` | `(dag_id, sequence)` 唯一，append-only |
| `agent_dag_leases` | dag/node、generation、owner、expiry、fence |
| `agent_dag_gates` | node/run、gate type、decision、resolved_by |
| `agent_dag_evidence` | node/attempt、kind、digest、artifact FK |
| `dag_proposals` | session、revision、review state |
| `dag_proposal_nodes`、`dag_proposal_edges` | Proposal 的结构化内容 |
| `dag_patches` | target revision、apply state、idempotency key |
| `dag_state_edits` | review/apply history |

数据库必须保护：

- Edge 的两端属于同一 DAG。
- 同一 DAG node 同时只有一个有效执行 lease。
- terminal DAG 不得保留 active lease 或 dispatchable retry。
- Proposal confirm 只能针对当前 revision。
- Node 的 Agent binding snapshot 在开始执行后不可换成另一个版本。

SQLite 普通 FK 无法表达全部跨行状态不变量。建议事务 repository 在提交前执行 invariant query，并在提交后由审计任务重复验证；不要用大量复杂 trigger 隐藏业务状态机。

### 5.5 AgentRun 与 Runtime Execution

| 主表 | 关键关系 |
| --- | --- |
| `agent_runs` | session/workflow/node/schedule/parent run FK、attempt、终态 |
| `agent_run_events` | `(agent_run_id, sequence)` 唯一，append-only |
| `node_runs` | run plan node 的执行 aggregate |
| `runtime_jobs` | node run、dispatch sequence、worker、provider request |
| `runtime_workers` | worker inventory/heartbeat/capacity |
| `worker_leases` | worker/job、generation、expiry/fence |
| `worker_evidence` | job、usage、output/error evidence |
| `runtime_event_cursors` | job/source sequence 去重和迟到事件 fence |
| `runtime_human_gates` | run/node/job 与人工决定 |
| `runtime_compensations` | 副作用补偿状态 |
| `execution_replays` | replay idempotency 和结果 |
| `node_handoffs` | parent/child node 与 handoff digest |

关键 UNIQUE：

- `(workflow_run_id, node_run_id, attempt)`。
- `(run_id, node_id, dispatch_sequence)`。
- `(job_id, source_kind, source_event_id)`。
- 活跃 worker lease 的 partial unique index。
- 外部副作用 idempotency key 的 partial unique index。

Run、NodeRun、RuntimeJob、AgentRun 的终态必须在一个明确 transaction coordinator 内落库，避免当前多 record 写入中断后产生交叉不一致。

### 5.6 Workspace Change Set、Artifact 与 Preview

| 主表 | 文件系统边界 |
| --- | --- |
| `artifacts` | metadata、owner、mime、digest、size、状态 |
| `artifact_versions` | immutable digest/version；blob 在文件系统 |
| `workspace_change_sets` | session/run/node、review/apply 状态 |
| `workspace_change_set_files` | relative path、origin、before/after digest、operation |
| `workspace_apply_attempts` | approval、fence、result、error |
| `browser_previews` | URL/port/process/owner/state；截图不入库 |
| `conversation_coding_workspaces` | workspace grant 和生命周期 |

禁止把任意绝对路径当成业务身份。数据库保存 canonical project-relative path；宿主绝对路径由 Workspace binding 在运行时解析并再次做 containment 校验。

### 5.7 Memory

| 主表 | 子表/关系 |
| --- | --- |
| `memories` | canonical identity、scope、kind、status、current version |
| `memory_versions` | immutable content、confidence、importance、sensitivity |
| `memory_sources` | message/action/provider/source digest |
| `memory_candidates` | operation、target、risk、review state |
| `memory_reviews` | reviewer、decision、rationale、model evidence |
| `memory_access_events` | query/turn、memory version、rank 和用途 |
| `memory_feedback` | access/version、helpful/correct/obsolete |
| `memory_snapshots`、`memory_snapshot_items` | Session stable core snapshot |
| `memory_turn_contexts`、`memory_turn_context_items` | dynamic recall overlay |
| `memory_overlays` | manual overlay/version |
| `memory_conflicts` | conflicting version/candidate 和 resolution |
| `memory_collections`、`memory_collection_items` | 用户组织视图 |
| `memory_shares` | scope/grantee/capability |
| `memory_external_sources`、`memory_external_bindings` | 外部 Provider 映射 |
| `memory_sync_runs`、`memory_sync_items` | durable sync/reconciliation |

Memory 内容的关系化重点不是拆词，而是确保事实级 version、source、review 和 recall evidence 可连接。Embedding 向量是否进入 SQLite 需要单独决策：

- 小规模可存压缩 BLOB，并以 fingerprint/version 管理。
- 大规模或维度变化频繁时保留可重建的外部 cache。
- private/sensitive Memory 默认不进入明文 FTS 或 embedding cache。

### 5.8 Governance、Audit、Evaluation 与 Schedule

建议表：

- `approvals`、`approval_decisions`。
- `human_inputs`。
- `governance_policies`、`governance_policy_versions`、`governance_changes`。
- `audit_events`，含 workspace sequence、previous hash 和 event hash。
- `supervision_alerts`、`autopilot_controllers`。
- `evaluations`、`evaluation_snapshots`、`scorecards`、`replay_plans`、`replays`。
- `user_schedules`、`user_schedule_runs`。
- `mission_materializer_events`、`mission_materializer_checkpoints`、`mission_materializer_projections`。
- `compatibility_telemetry`。

Audit event 必须 append-only，并由 `(workspace_id, sequence)` 唯一约束保护链顺序。Retention/purge 不允许破坏现有 hash chain；如需归档，使用带 segment root hash 的冷段。

## 6. 明确保留在文件系统的数据

以下内容不应因为“SQLite 化”而迁入关系表：

- Workspace 源代码和用户项目文件。
- Artifact blob、PPTX、PDF、DOCX、XLSX、图片、音视频和压缩包。
- Browser profile、Chromium cache、download staging。
- Runtime worker scratch、container overlay 和临时目录。
- 日志、crash dump、E2E screenshot/evidence bundle。
- migration 独立备份和可离线恢复导出。
- Provider/Workspace 的 OS-specific grant 文件，除非后续有明确统一身份设计。

数据库只保存 metadata、digest、size、owner、生命周期和受 containment 保护的相对位置。

## 7. Repository 与事务边界

### 7.1 建议模块结构

```text
services/control-plane/src/db/
  sqlite-database.ts
  transaction.ts
  statement-registry.ts
  row-mappers.ts
  health.ts
  migrations/
    0001-system.sql
    0002-workspace-registry.sql
    0003-conversation.sql
    0004-workflow-runtime.sql
    0005-memory.sql
    ...

services/control-plane/src/repositories/
  workspace-repository.ts
  registry-repository.ts
  conversation-repository.ts
  workflow-repository.ts
  runtime-repository.ts
  memory-repository.ts
  artifact-repository.ts
  governance-repository.ts

services/control-plane/src/data-migrations/
  migration-runner.ts
  json-record-reader.ts
  domain-backfills/
  parity-checks/
  rollback.ts
```

初期保持现有 store 的 export 函数签名，由 store 委托 repository，避免 API、Runtime、Studio 与数据库迁移同时改动。

### 7.2 必须统一的事务

以下操作不能继续拆成互不协调的 record 写：

- 用户消息 + turn lease + checkpoint + conversation event。
- Proposal confirm + DAG materialization + binding snapshots。
- Node claim + lease/fence + AgentRun/RuntimeJob attempt。
- Tool action terminal + evidence + checkpoint progress。
- Workspace Change Set approval + apply attempt + terminal state。
- Memory candidate review + canonical version + lifecycle event。
- Schedule claim + schedule run + AgentRun。
- Run terminal + active lease/retry cleanup + terminal event。

事务不能包含实际 Provider HTTP、Docker、文件 apply 或浏览器副作用。正确模式是：

1. 事务写入 intent/outbox 和 fence。
2. 提交后执行外部副作用。
3. 新事务以 idempotency key 写入 evidence/result。
4. 未知结果进入可恢复/人工判断状态，不能自动假定成功或失败。

## 8. 两级迁移策略

### 8.1 第一级：file-json -> SQLite KV

所有活跃数据根必须先通过现有 schema-v2 迁移进入 `json_records`：

- 独立 backup。
- source/backup/target aggregate digest。
- round-trip verification。
- crash-safe manifest。
- rollback 验证。

schema-v1 已完成安装必须先创建可验证的完整快照，再升级为新的关系化迁移输入；不能伪造 schema-v2 rollback 状态。

### 8.2 第二级：SQLite KV -> 关系表

每个领域依次经历：

1. `schema_ready`：建表、索引、FK，未接业务流。
2. `backfilled`：从 `json_records` 写入关系表，记录 item digest。
3. `shadow_compare`：正式读仍来自 JSON；关系查询并行比对但不返回给用户。
4. `relational_primary`：正式读来自关系表；同一 SQLite transaction 内镜像旧 JSON。
5. `relational_only`：停止 JSON mirror，保留只读兼容 reader。
6. `compatibility_removed`：观察窗为零后删除该领域旧 reader/writer。

`domain_cutovers` 必须持久记录 phase 和 watermark，不能只靠环境变量。应用启动时如果代码版本、schema version 和 cutover phase 不兼容，应 fail closed。

## 9. 生产迁移与原子切换

建议对真实 Desktop 数据使用 clone-and-swap，而不是直接在唯一数据库上执行长迁移：

1. 停止 Control Plane，确认 data-directory lease 已释放。
2. checkpoint WAL，确保主 DB 与 WAL 一致。
3. 使用 SQLite backup API 或 `VACUUM INTO` 创建 `control-plane.next.sqlite3`。
4. 在 next DB 上执行 schema migration 和 domain backfill。
5. 执行 digest、row count、FK、invariant、sample semantic parity。
6. 保存 migration report 和原 DB backup。
7. 原子 rename：current -> backup，next -> current。
8. 启动 Control Plane，health 必须显示 relational schema/cutover 状态。
9. 首个观察窗只允许自动回滚到完整原 DB，不执行逆向猜测式数据转换。

Windows rename 必须沿用显式绝对路径、containment 检查和 bounded retry。切换前后不得递归删除数据根。

## 10. 分阶段实施顺序

### Phase 0：契约冻结与完整盘点

交付物：

- 自动生成的 directory/store/type/API 查询清单。
- 每个 record 的 owner、ID、scope、状态机、写入口、查询和 retention。
- canonical / event / projection / cache / blob 分类。
- 当前真实数据的 row count、size、读写频率和 P95。
- 必须保留的状态机不变量清单。

门禁：任何无法判断权威来源或删除语义的 record 不进入建表阶段。

### Phase 1：数据库内核与迁移框架

交付物：

- `schema_migrations`、`data_migration_runs/items`、`domain_cutovers`。
- transaction coordinator 和 repository 基础设施。
- clone-and-swap、backup、integrity/FK check、rollback CLI。
- schema-v1 安装升级策略。
- health 和 Studio diagnostics 展示。

门禁：故障注入覆盖 migration 中断、磁盘满、WAL 遗留、checksum 不匹配和 Windows rename 失败。

### Phase 2：Session Message 与 append-only 热事件

首批迁移：

- `sessions`。
- `session_messages`。
- `conversation_events`。
- `conversation_actions`。
- `agent_run_events`。
- `agent_dag_events`。
- `audit_events`。
- materializer events/checkpoints。

理由：容量最大、查询最频繁、关系相对稳定，能最早证明关系索引和 cursor 收益。

门禁：1M token / 500 messages / 1,000 events fixture 下，列表和 detail 无全表 JSON decode；sequence parity 100%。

### Phase 3：Workflow 与 Runtime aggregate

迁移：AgentDag、nodes、edges、leases、gates、evidence、Proposal、Patch、AgentRun、RuntimeJob、Worker、Checkpoint、Compensation、Replay。

门禁：完整通过“并行调研 -> 三 Reviewer -> 最终报告”长任务；重启、超时、迟到 Provider 响应、重复点击和人工 Gate 不产生交叉终态。

### Phase 4：Workspace、Registry、Agent 与 Provider

迁移 Workspace、Member、Binding、Project、Agent Definition/Version、Binding Snapshot、Skill、Provider Connection、Model Deployment、Capability Plan。

门禁：历史 AgentRun 始终解析到原冻结版本；Provider connection migration 不改变已完成 Run 证据。

### Phase 5：Memory 关系化

迁移 canonical/version/source/candidate/review/access/snapshot/context/feedback/external sync。

门禁：事实来源、审核、版本、召回使用和删除/过期链路可 SQL 追踪；Private Memory 不泄漏到 FTS、日志或未加密列。

### Phase 6：Artifact、Evaluation、Schedule 与剩余领域

迁移 metadata 和状态，blob 保留文件系统。补齐 Governance、Approval、Schedule、Evaluation、Notification、Preview 等低容量领域。

门禁：全量 `json_records` 分类完成，不存在“未知 path 前缀”。

### Phase 7：切换和 Compatibility 删除

条件：

- 所有领域 `relational_primary` 至少经过一个发布观察窗。
- compatibility read/write telemetry 为零。
- rollback drill 和 export/import 已通过。
- 所有支持的旧版本输入都有明确升级或拒绝策略。

动作：

- 停止业务 `json_records` mirror。
- 将旧 JSON/KV 导出为只读 migration archive。
- 移除目录枚举型 store 实现。
- file-json 仅保留离线 import/export 工具，不再作为运行时 backend。
- 后续观察窗通过后再考虑删除 `json_records` 表；不要与第一次 relational cutover 同批删除。

## 11. Shadow parity 与校验

每个领域需定义 canonical serializer。比较时必须忽略无语义差异，例如对象 key 顺序，但不得忽略：

- 缺失与 `null` 的业务差异。
- timestamp 精度。
- array 顺序。
- version/sequence。
- metadata 中影响行为的字段。

每次 shadow compare 记录：

- domain 和 entity ID。
- JSON source digest。
- relational reconstructed digest。
- mismatch field paths。
- reader code version。
- first/last seen 和次数。

Mismatch 不允许静默回退；健康页显示 degraded，并阻止该领域进入 relational primary。

## 12. 索引、FTS 与查询设计

### 12.1 Cursor

禁止 `OFFSET` 用于大型事件/消息列表。统一使用：

- 稳定 sequence；或
- `(occurred_at, id)` 复合 cursor。

Cursor 必须 opaque、版本化，并绑定 query scope/filter，防止把一个 Workspace 的 cursor 用到另一个 Workspace。

### 12.2 FTS5

可用于：

- 非敏感 Session message search。
- 已批准且非 private 的 Memory search。
- Artifact metadata/text extraction search。

要求：

- FTS 是可重建 projection，不是 canonical source。
- 中文检索继续使用现有 CJK n-gram/预处理策略，不能假设默认 tokenizer 足够。
- delete/retention 与 canonical record 同步。
- 敏感内容有明确 exclusion policy。

### 12.3 Query plan 门禁

高频 query 必须保存 `EXPLAIN QUERY PLAN` 基线，禁止出现未批准的大表 full scan：

- Session list/detail/messages。
- Workflow list/detail/events/attempts/outputs。
- Task Activity。
- DAG frontier/ready nodes。
- AgentRun lookup。
- pending approval/human gate。
- automatic Memory recall。

## 13. 安全与隐私

- `provider_secret_envelopes` 和 private Memory 只保存 AES-GCM ciphertext、nonce、tag、key version 和 AAD identity。
- SQLite backup 与迁移副本视为敏感数据，权限不低于主 DB。
- 导出默认排除 secret；包含 secret 必须显式授权并再次加密。
- SQL 日志禁止输出 message content、tool arguments、secret ciphertext 和完整路径。
- 使用参数化 statement；禁止字符串拼接 WHERE/ORDER BY。
- `PRAGMA foreign_keys=ON` 必须对每条连接生效并有启动自检。
- 数据 purge 同时覆盖 canonical、FTS、embedding cache、snapshot、backup retention 和 external binding；不能只删主表一行。

## 14. 回滚策略

### 14.1 Shadow 阶段

直接关闭 shadow，关系表可删除重建；JSON 仍是权威源。

### 14.2 Relational primary + JSON mirror 阶段

同一 SQLite transaction 写两边，因此可切回 JSON reader。切回前必须校验 mirror watermark 等于 relational commit watermark。

### 14.3 Relational only 阶段

只能通过完整 DB backup 或正式 reverse exporter 回滚，禁止临时把部分行拼回 JSON 后继续运行。

### 14.4 Compatibility removed 后

旧版本应用不得打开新 DB 并写入。启动时检查 schema/app compatibility，不兼容时 fail closed 并提示使用对应版本恢复。

## 15. 测试矩阵

### 15.1 Schema

- 每个 migration 从空库和所有受支持旧版本升级。
- migration checksum 漂移拒绝启动。
- `integrity_check`、`foreign_key_check`。
- UNIQUE、FK、partial index 和 row version 冲突。

### 15.2 Data migration

- file-json -> SQLite KV -> relational 完整链路。
- schema-v1 Desktop 数据升级。
- schema-v2 complete/failed/rolled_back 输入。
- 重复运行幂等。
- prepared、backfill 中途、swap 前后崩溃恢复。
- corrupt JSON、orphan FK、重复 sequence、非法 timestamp 的 quarantine 策略。
- source/target count 和 digest。

### 15.3 Domain regression

- Session message/tool round。
- Direct、Delegated、DAG Auto 三种执行路线。
- Proposal review/confirm/start。
- lease fence、timeout、retry、late result。
- Human Gate、Change Set review/apply。
- Provider fallback、budget pause/resume。
- Memory capture/review/recall/purge。
- Schedule、notification、browser preview 和 artifact metadata。

### 15.4 Desktop E2E

- fresh install。
- 现有 schema-v1 用户数据升级。
- 大数据迁移进度与取消/失败提示。
- backup、rollback、重启。
- 长任务执行期间不得迁移；必须先安全停止或等待明确边界。
- packaged Electron 使用进程内 `node:sqlite`。

### 15.5 性能

至少覆盖：

- 1M 累计 token。
- 500+ Session messages。
- 1,000+ AgentRun/Workflow events。
- 100+ DAG nodes/edges。
- 10,000+ audit/materializer events。
- Memory 1,000/10,000 records 两档。

记录 cold/warm p50/p95、rows scanned、JSON bytes decoded、WAL size、DB size、migration duration 和 peak memory。

## 16. 发布门禁

只有同时满足以下条件，才能宣称“业务模型已完全切换到 SQLite”：

1. 所有 canonical 业务领域都有关系表和 repository。
2. `domain_cutovers` 全部为 `relational_only` 或 `compatibility_removed`。
3. 活跃业务路径的 `json_records` write telemetry 为零。
4. file-json runtime backend 不再由 Desktop/Control Plane 正常启动路径选择。
5. `foreign_key_check`、`integrity_check`、domain invariant 全部通过。
6. 全量 source/target digest 和业务数量对账通过。
7. API/Studio/Desktop/CLI 回归通过。
8. 真实长任务、重启恢复和 Human Gate E2E 通过。
9. backup/restore/rollback drill 通过。
10. 新 DB 经过至少一个发布观察窗，无 compatibility fallback。
11. SQLite 相关改动已拆分、审查、提交并形成干净 release candidate。

## 17. 不建议的做法

- 一次性修改所有 store 和所有 DTO。
- 用 ORM 自动 migration 代替版本化 SQL。
- 把整个原 JSON 原封不动放进每张新表的单个 payload 列。
- 同时让 file-json 和关系表长期承担正式写入。
- 关系表读取失败时静默 fallback。
- 在 migration 中生成新的业务 ID 或重写 timestamp。
- 把大 Artifact/blob、Workspace 文件和日志放进 SQLite。
- 为了满足 FK 删除历史审计、source 或 evidence。
- 把 projection 当成新的 canonical 状态机。
- 在服务运行并持有执行 lease 时直接做不可逆 schema cutover。

## 18. 建议的可审查提交拆分

1. `db-core`: connection、PRAGMA、schema migration、health、backup/restore。
2. `migration-framework`: run/item/cutover、digest、shadow parity。
3. `conversation-schema`: Session/Message/Conversation Event repositories。
4. `event-schema`: AgentRun/DAG/Audit/Materializer append-only events。
5. `workflow-schema`: DAG/Node/Edge/Lease/Gate/Proposal。
6. `runtime-schema`: AgentRun/RuntimeJob/Worker/Evidence/Checkpoint。
7. `registry-schema`: Workspace/Agent/Skill/Provider/Binding。
8. `memory-schema`: canonical/version/source/review/recall。
9. `remaining-domains`: Artifact metadata/Governance/Evaluation/Schedule。
10. `desktop-cutover`: clone-and-swap、schema-v1 upgrade、UX/health。
11. `compatibility-removal`: 停 JSON mirror、旧 reader telemetry、archive/export。
12. `release-candidate`: 全量检查、Desktop E2E、真实长任务和 rollback drill。

巨石文件如 `app.ts`、`types.ts`、`agent-runtime-store.ts`、`memory-store.ts` 和 Desktop supervisor 应各自保持单 Agent/单批次所有权，避免并行冲突。Schema migration 文件一旦进入发布分支只能追加，不能原地重写。

## 19. 决策点

开始实现前需要明确以下产品/运维选择：

1. file-json 是否在最终版本完全退出 runtime，仅保留 import/export；本方案建议是。
2. 是否允许升级期间短暂关闭 Control Plane；本方案建议允许，以换取 clone-and-swap 的确定性。
3. 旧 schema-v1 用户数据保留多少天完整 DB backup。
4. Session message 全文搜索是否默认开启，以及 private conversation 的 FTS 策略。
5. Memory embedding 存 SQLite BLOB 还是保持可重建 cache。
6. Audit/event 冷归档保留在同一 DB、独立 SQLite segment，还是加密文件 segment。
7. 何时把 `json_records` 表从“只读 archive”真正物理删除。

建议默认决策：

- file-json 退出活跃 runtime。
- 升级使用短维护窗口和 clone-and-swap。
- 原 DB backup 至少保留两个发布周期，并受容量上限治理。
- 敏感内容默认不进入 FTS/embedding。
- `json_records` 至少保留一个完整发布观察窗，不与首次关系化切换同时删除。

## 20. 下一步

如果该方案通过评审，下一步不是直接写 DDL，而是执行 Phase 0：生成完整持久化 inventory，并从 Session/Message/Event 三类高频、结构稳定的数据开始写字段级 schema RFC。首个实现批次只应交付数据库内核、migration metadata 和一个只读 shadow repository，不改变用户可见行为。
