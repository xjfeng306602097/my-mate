# 代码评审与修复分派清单

生成日期:2026-08-09
评审基准:**当前工作区状态**(含 307 项未提交改动:139 个改动文件 +25,514/-5,653 行,168 个未跟踪文件)
分支:`codex/data-03-registry-governance`
覆盖范围:长任务、DAG workflow、Provider 层、Proposal 生成、UI/UX 交互,外加评审中顺带发现的安全与工程化问题。

## 这份文档怎么用

每条问题给出:ID、严重级、文件与锚点符号、证据、为什么错、修法、验证方式、可否独立交付。

交给任何自动化修复之前,必须先读这三条前提:

1. **行号会漂移。** 工作区有 2.5 万行未提交改动,文中行号是评审时刻的快照。定位一律用**锚点符号名**(函数名 / 常量名)grep,不要直接跳行号。凡是行号与符号不匹配的,以符号为准。

2. **有四条是从代码控制流推导出来的,没有实际复现**:`DAG-1`、`DAG-2`、`LT-11`、`INF-3`。这四条**必须先写一个定向失败测试确认现象**,再动手改。跳过这一步的典型结果是:修了一个不存在的问题,同时破坏了一个存在的行为。

3. **不要在这些文件上做顺手重构。** 见文末「必须保留的设计」。这个代码库里有若干处比多数生产项目更细致的实现,自动化修复很容易把它们当成冗余或"不一致"清理掉。

## 一句话结论

这不是骨架,是一个规模真实的系统:control-plane 约 9.6 万行、180 个测试文件、CI 有验证流水线、342 项跟踪条目已勾选对 4 项未勾选。问题不在缺功能,而在三个**系统性主题**上,以及若干处授权模型与真实性声明的漏洞。

---

# 三个系统性主题

单条 bug 可以逐个修,这三条如果不当成主题处理,修完还会以新形态长回来。

## 主题一:失败看起来像成功

五个子系统各自有一条「失败被洗成成功」的路径,互相独立发现:

| 子系统 | 表现 | 条目 |
| --- | --- | --- |
| Provider | 流中途 `error` 帧被丢弃,截断回答报成 `stop` → `satisfied` | `PRV-1` |
| DAG | 成环图被持久化成 `running`,不报错,1Hz 无限重入 | `DAG-1` |
| Proposal | 零意图信号产出被打上 `validation.passed: true` | `PRP-2` |
| 长任务 | 合成 fixture 的输出被文档写成「实测结果」 | `LT-真实性` |
| 长任务 | 失败的幂等键永久返回缓存的 `ok: false`,静默停滞 | `LT-7` |

这是整份评审里最该优先的一类。它的代价不是某个功能坏了,而是**你无法信任自己的验收证据** —— 而这个项目的文档体系高度依赖「证据链」这个概念(`docs/verification-evidence-index.json`、Evidence Protocol V2、live-endurance-evidence)。

值得明确肯定:`live-endurance-evidence.ts:113-128` 明确拒绝让 `estimated_capacity_tokens` 变成 `reported_acceptance: passed`,synthetic 模式被正确归类为 `not_applicable`。**代码比文档诚实。** 问题在文档措辞和汇总表格,不在这段守卫。

## 主题二:中文处理在两个独立子系统里各错一次

对一个中文产品,这比任何单点 bug 都更影响基本能力。

- `ZH-1`:planner 的 `\p{L}` 把整句无空格中文吃成**一个** token,导致默认 planner 对中文意图在**零信号**上打分。
- `ZH-2`:`estimateTokens` 每个非 ASCII 码点计 4 单位(即每汉字 1 token),高估约 40-60%,导致健康请求被**提前**压缩、丢弃可用上下文。

两处独立、互不知情、各错一次。修的时候要一起修,否则会出现「分词对了但预算算错」的错配。

## 主题三:手维护的清单正在漂移

同一种债,五处形态:

- 五张厂商表散在四个文件(`PRV-9`)
- 工具校验手写阶梯 vs 已声明 JSON Schema,两套真相(`PRV-10`)
- `apps/studio/scripts/check.mjs` 逐个 `spawnSync` 枚举测试 —— **已漏 4 个测试文件**(`INF-4`)
- `apps/desktop` 的 `check` 手列 `node --check` 目标 —— **已漏 3 个源文件,含凭据与认证模块**(`INF-4`)
- `EXPLICIT_AGENT_ROLES` 12 条手维护正则,只覆盖软件交付角色(`PRP-9`)

这类问题的正确修法都是「改成 glob / 单一真相 / 声明式」,而不是「补上漏掉的那几条」。补条目只会重置漂移计时器。

---

# 分派总表

分派原则不是难度,是 **(a) 文件冲突边界** 和 **(b) 是否需要跨模块判断**。两个 AI 并行时真正的约束是同一个文件被同时改 —— 而 `app.ts`(23,882 行)和 `apps/studio/src/app.js`(25,466 行)是几乎所有高危项的共同宿主。

## 冲突热点(必须串行,不可并行)

| 文件 | 涉及条目 | 说明 |
| --- | --- | --- |
| `services/control-plane/src/app.ts` | `INF-1` `PRP-3` `PRP-4` `LT-1` `LT-2` `LT-3` `LT-4` `LT-5` `LT-9` `LT-10` | **10 条**。必须排队,一次只能一个 agent 持有 |
| `services/control-plane/src/conversation-provider.ts` | `PRV-1` `PRV-3` `PRV-5` `PRV-8` `ZH-2` `LT-6` `LT-11` | **7 条**。同上 |
| `services/control-plane/src/agent-dag-runner.ts` | `DAG-3` `DAG-4` `DAG-5` `DAG-6` | 4 条 |
| `apps/studio/src/app.js` | `UX-3` `UX-5` `UX-6` `UX-7` `UX-8` `UX-11` | 6 条 |

建议:**按文件而不是按模块分配 agent**。给一个 agent 一个文件的完整所有权,让它一次处理该文件上的全部条目,比按模块切更少冲突、更少重复读文件。

## 批次划分

### 批次 0 — 先做,阻塞其他所有批次

| ID | 条目 | 文件 | 为什么先做 |
| --- | --- | --- | --- |
| `INF-1` | 内网暴露三连 | `api-gateway/src/server.ts`, `control-plane/src/server.ts`, `app.ts` 中间件链 | 唯一有外部攻击面的组合 |
| `INF-4` | 验证脚本改 glob | `apps/studio/scripts/check.mjs`, `apps/desktop/package.json` | **修完才能信任后续所有批次的 CI 结果**。当前有 4 个测试根本没跑 |

`INF-4` 必须在批次 0:如果验证脚本本身漏跑测试,后面每一批的「测试通过」都不可信。

### 批次 1 — 独立可并行(无文件冲突)

这一批彼此不碰同一个文件,可以同时派给不同 agent:

| ID | 条目 | 主文件 | 独立性 |
| --- | --- | --- | --- |
| `ZH-1` | planner 中文分词 | `planner/rule-based.ts` | 完全独立 |
| `PRP-2` | 零信号静默产出垃圾计划 | `planner/rule-based.ts` | 与 `ZH-1` **同文件,需串行** |
| `PRP-5` | 域名 cue 裸子串误命中 | `planner/local-semantic.ts` | 完全独立 |
| `PRV-2` `PRV-3` | `Retry-After` 被截断 + 无 jitter | `provider-fetch.ts` | 完全独立,两条同文件一起改 |
| `LT-7` | 失败幂等键永久污染 | `conversation-coding-workspace.ts` | 完全独立,**一行改动,收益极高** |
| `DAG-2` | 无 fence 写入锁死记录 | `agent-orchestration-store.ts` | 完全独立 |
| `DAG-1` | 运行时环检测 | `agent-orchestration-store.ts` | 与 `DAG-2` **同文件,需串行** |
| `UX-1` | Electron 同意对话框自我批准 | `apps/desktop/electron/main.cjs` | 完全独立 |
| `UX-2` | 特权页面无 CSP | `apps/desktop/electron/main.cjs` | 与 `UX-1` **同文件,需串行** |

### 批次 2 — 需要串行,集中在两个巨石文件

`app.ts` 队列(按此顺序):`LT-1` → `LT-3` → `PRP-3` → `PRP-4` → `LT-2` → `LT-10` → `LT-9` → `LT-5`

`conversation-provider.ts` 队列(按此顺序):`PRV-1` → `PRV-4` → `PRV-5` → `ZH-2` → `PRV-8` → `LT-6`

### 批次 3 — 结构性,建议人工主导

`INF-5`(拆 `app.ts`)、`DAG-7`(拆 runner)、`UX-5`(拆 `app.js`)、`PRV-9`(统一厂商描述符)、`PRV-10`(Ajv 替换手写阶梯)。这些不适合交给自动化独立完成 —— 它们需要架构判断,且会与批次 1、2 的所有改动冲突。

## 建议的分工

| 分给 | 适合什么 | 具体条目 |
| --- | --- | --- |
| **GPT(或任意并行 agent)** | 边界清晰、单文件、有明确验收标准、不需要跨模块权衡 | `INF-4`、`ZH-1`、`PRP-5`、`PRV-2`、`PRV-3`、`LT-7`、`UX-2`、`UX-6`、`UX-11`、`PRP-11`、`PRV-11`、`PRV-12` |
| **需要先复现再改(任一方,但必须先写失败测试)** | 推导得出、未复现 | `DAG-1`、`DAG-2`、`LT-11`、`INF-3` |
| **建议留给能读全上下文的一方** | 跨模块语义、授权模型、需要判断「意图是什么」 | `INF-1`、`UX-1`、`PRP-2`、`PRP-3`、`PRP-4`、`PRV-1`、`PRV-4`、`LT-1`、`LT-2`、`LT-3` |
| **人工主导** | 架构级 | `INF-5`、`DAG-7`、`UX-5`、`PRV-9`、`PRV-10`、文档归档 |

`PRP-2`、`PRV-1`、`LT-1` 这三条我特别建议不要外包:它们的修法涉及「什么算失败」这个语义判断,改错的方向是让系统更沉默而不是更响 —— 而这正是主题一的病根。

---

# 安全与基础设施(INF)

## INF-1 · P0 · 内网暴露三连

**锚点**:`api-gateway/src/server.ts` 的 `runtime.server.listen`、`control-plane/src/server.ts` 的 `runtime.server.listen`、`api-gateway/src/config.ts` 的 `readConfig`、`api-gateway/src/identity.ts` 的 `resolveRequestIdentity` / `developmentIdentity`、`app.ts` 中间件链里的 `req.path.startsWith("/internal/")`

三个独立缺陷叠成一条远程未授权文件系统写入路径:

1. **两个服务监听所有网卡。** `api-gateway/src/server.ts:17` 和 `control-plane/src/server.ts:131` 都是 `listen(port)`,不带 bind 地址。对照 `apps/studio/server.mjs:205` 是正确的 `listen(PORT, "127.0.0.1")` —— 团队知道该怎么做,这两个服务漏了。

2. **默认回退到 owner 身份。** `config.ts` 的 `readConfig` 在无环境变量时给出 `identities: []` 且 `apiKey: ""`,于是 `identity.ts:53-55` 的 `identities.length > 0 ? find(...) : developmentIdentity` 走到硬编码的 `developmentIdentity` —— `principal_id: "dev-user"`、`role: "owner"`、`workspace_id: "default"`。

3. **`/api/internal/*` 绕过全部中间件。** `app.ts:3759, 3773, 3823, 3834` 每一环都在 `req.path.startsWith("/internal/")` 短路 —— 认证、权限、审计三层全跳过。而 `POST /api/internal/desktop/workspace-change-sets/:changeSetId/apply`(`app.ts:23241`)执行真实文件系统改动。

**为什么错**:默认配置下,同网段任意主机可以 owner 身份调用全部 API;`/internal/` 连这层身份检查都不过。这是唯一一条不需要任何前置条件的外部攻击面。

**修法**:
- 两个 `listen` 加 `"127.0.0.1"`,并提供显式环境变量(如 `MY_MATE_BIND_HOST`)才允许放开 —— 不要静默默认对外。
- `/internal/` 加内部密钥校验。`MY_MATE_INTERNAL_AUTH_SECRET` 已经存在于 `config.ts` 且 `encodeSignedIdentity` 已实现 HMAC 签名,复用它,不要新造机制。
- 无凭据时的 `developmentIdentity` 回退,建议要求显式 `MY_MATE_ALLOW_DEV_IDENTITY=1` 才生效,否则 401。

**验证**:从另一台主机 `curl` 两个端口应连接失败;不带内部密钥 `POST /api/internal/...` 应 401;不设 `MY_MATE_ALLOW_DEV_IDENTITY` 时无 Bearer 请求应 401。

**注意**:这条会改变现有的非本机访问方式。如果你的桌面应用依赖跨主机访问控制面,先确认部署预期 —— 这是唯一一条我建议改前跟你确认的。

## INF-2 · P1 · 主密钥与密文同目录

**锚点**:`provider-secret-store.ts` 的 `localMasterKey` / `masterKey` / `PROVIDER_SECRETS_DIR`

加密算法本身正确:AES-256-GCM + per-connection AAD(`additionalData` 拼 `my-mate:provider:{ws}:{conn}`),`0o600` 权限,`wx` 标志避免覆盖。问题是 `localMasterKey()` 把随机主密钥写进 `PROVIDER_SECRETS_DIR` —— 和它保护的密文**同一个目录**。

**为什么错**:不设 `MY_MATE_PROVIDER_SECRET_KEY` 时,静态加密防不住任何能读该目录的人。文档里「encrypted managed keys」的说法比实际强度高。

**修法**:桌面端应走 Electron `safeStorage`(项目已在 `studio-credential-vault.cjs` 用了这个模式);服务端应要求显式提供 `MY_MATE_PROVIDER_SECRET_KEY`,并在回退到同目录主密钥时**打印明确告警**,而不是静默降级。

**顺带**:`decodeConfiguredKey` 对任意长度输入做 `sha256` 兜底(`:33`),意味着一个 3 字符的弱密钥也能被接受成 32 字节 key。建议加最小长度校验。

## INF-3 · P1 · 事务 journal 恢复可用旧快照覆盖新数据(**需先复现**)

**锚点**:`storage-backend.ts` 的 `recoverTransactions` / `restoreSnapshots` / `FileJsonStorageBackend` 构造函数

构造函数调 `recoverTransactions()`,对任何 `status: "prepared"` 的 journal 无条件 `restoreSnapshots`,用事务前快照覆盖当前文件内容。journal 上没有 owner 或 staleness 标记。

**为什么错**:进程 A 崩在 commit 中途,进程 B 之后成功重写了那些记录,下一次 `FileJsonStorageBackend` 构造就把 B 的写入回滚到 A 的旧快照。`FileJsonStorageBackend` 在模块加载时构造(`:810`),且每次 `setJsonStorageBackend(null)` 都会重构 —— 配合测试脚本里的 `overrideDataDir`,这个窗口是真实存在的。

另外 `commitOperations`(`:212-215`)逐文件写入且无 fsync,崩在两次 `writeJsonDirect` 之间会留下撕裂的多记录提交,只有 journal 能修;而错误路径(`:220`)在 restore **之后**删 journal,所以 restore 中途再崩会同时丢掉两者。

**先复现**:构造一个 `prepared` journal,用另一个 backend 实例写入更新值,再重建 backend,断言更新值**没有**被回滚。

**修法**:journal 打上 `instance_epoch` + PID,restore 前校验 owner 活性(`process.kill(pid, 0)` 的模式项目里已有,见 `conversation-turn-lease-store.ts`);restore 前比对快照记录版本与当前版本。

## INF-4 · P1 · 验证脚本手工枚举,已在漂移(**批次 0 必做**)

**锚点**:`apps/studio/scripts/check.mjs` 的逐个 `spawnSync`;`apps/desktop/package.json` 的 `check` 脚本

`check.mjs` 为每个测试文件写一个独立 `spawnSync` 块。实测**已有 4 个测试文件从未执行**:

```
notification-task-navigation-ui.test.mjs
task-status-next-action-ui.test.mjs
workflow-editor-defaults.test.mjs
workspace-snapshot-model.test.mjs
```

`apps/desktop` 的 `check` glob 了测试(12 个都跑,这部分是对的),但手列 `node --check` 目标,**漏了 3 个源文件**:

```
src/capability-approval-presentation.cjs
src/studio-credential-vault.cjs      ← 凭据模块
src/studio-request-auth.cjs          ← 认证模块
```

**为什么错**:CI 的 `npm run verification` 只跑 `check` + `test`,而 `check` 是这两个脚本。漏跑的测试让「CI 绿」失去意义 —— 而漏掉语法检查的恰好是凭据和认证模块。

**修法**:两处都改成 glob 目录。`apps/studio/scripts/check.mjs` 用 `readdirSync` 收集 `test/*.test.mjs` 后统一跑;`apps/desktop` 的 `node --check` 改成遍历 `src/*.cjs` 和 `electron/*.cjs`。**不要只补上漏掉的那几条** —— 那只会重置漂移计时器。

**验证**:新建一个必然失败的临时测试文件,确认 `check` 会失败;删除后确认恢复。

## INF-5 · P1 · god file 是主要结构债

| 文件 | 行数 | 备注 |
| --- | --- | --- |
| `apps/studio/src/app.js` | 25,466 | 单个 `state` 对象约 40 个顶层分支,~60 个模块级可变全局,548 处 `render()` 调用点 |
| `services/control-plane/src/app.ts` | 23,882 | 303 个路由注册,113 个顶层函数 |
| `apps/studio/src/styles.css` | 20,700 | |
| `packages/shared-types/src/generated/control-plane.ts` | 13,957 | 生成物,不算债 |
| `services/control-plane/src/agent-dag-runner.ts` | 3,447 | `run()` 330 行,`executeNode` ~900 行 |
| `services/control-plane/src/conversation-provider.ts` | 2,991 | 两个近乎重复的 300 行函数体,各维护约 25 个平行可变计数器 |

对照 `apps/cli`:一命令一文件,最大 296 行,结构干净。**团队会拆,这是积累的债不是能力问题。**

值得单独指出:本文档里几乎所有授权不一致 —— 客户端可信的 `approval_required`、模板绕过能力门禁、未认证的 `confirmed_by`、`/internal/` 暴露 —— **全部藏在 `app.ts` 里**。这不是巧合。同理 `docs/98` 记录的「partial render 后 topbar DAG 入口消失」是因为性能优化和正确性要求活在两个不同函数里。

**修法**:不建议一次性大拆。建议按「路由族」增量抽取 `app.ts`(先抽 `/internal/`、planner、proposal 三族,正好覆盖本文档最高危的几条);`app.js` 按已有的 `*-model.js` 模式继续外移。

## INF-6 · P2 · 同一个实时推送问题两种解法

会话路径用真正的 pub/sub(`conversation-event-store.ts:536` 的 `subscribeConversationEvents` 监听器注册表),agent-run / DAG 事件路径却每 250ms 轮询磁盘 JSON(`app.ts:17049` 的 `setInterval(writeAvailableEvents, 250)`),每客户端每秒 4 次磁盘查询。

SSE 本身的正确性没问题:Last-Event-ID 续传、15 秒心跳、`req.on("close")` 清理都对。问题是好的模式已经存在却没推广。

叠加的轮询成本:DAG supervisor 每秒 `listDags()` 全量读 + JSON.parse 每个 workspace 的每个 DAG 文档(`server.ts:169`),`recoverInterruptedAgentDags` 同样,`markInterruptedCheckpointsForRecovery` 启动时全量扫所有 workspace 的所有 checkpoint。都是 O(历史全量),无归档。当前规模无感,增长曲线线性。

**修法**:把 `subscribeConversationEvents` 的模式镜像到 agent-run / DAG 事件存储。注意它是**进程内**注册表,这与下面 `INF-7` 的单进程架构一致,不是缺陷。

## INF-7 · 信息 · 单进程单写者是有意选择,应写进文档

`data-directory-lease.ts:64` 的 `acquireDataDirectoryLease` 用 `mkdir` 原子锁 + owner 元数据(含 PID)强制单写者。这与进程内 pub/sub、本地 JSON/SQLite 存储、`INSTANCE_EPOCH` 模块级 UUID 是自洽的 local-first 设计。

**不是疏漏,但封顶了水平扩展。** 建议在架构文档里明说,而不是让读者从代码推断。相关约束:`storage-backend.ts:10, 27` 的 `retryWaitBuffer` + `Atomics.wait` 会**阻塞整个事件循环**最多 155ms(竞争 rename 时),SQLite 后端默认每次操作 `spawnSync` 一个 Python 解释器 —— 存储层完全同步阻塞。

## INF-8 · P2 · 文档与定位漂移

- **README 定位与实际重心不符**:开篇「mobile-first agent control platform」,但 mobile 是 6 个屏幕、总量不到 1,500 行,Studio 是 25,466 行。实际重心是桌面/Studio。
- **108 篇文档 / 29,574 行**,接近 control-plane 代码量的三分之一。README 自己承认早期编号文档「不是当前运行时契约」—— 这说明文档集需要一次**归档**,而不是继续追加。
- `docs/15` 对默认路由给出三个互相矛盾的答案(`:161-180`、`:182-190`、`:369`),其左栏 IA 已被 `docs/97:22-25` 取代但无过期横幅;`docs/15` 把 Execution Cockpit 标为 Done,而 `docs/98` 对同一批界面评「候选完成」并附「入口深、信息重复、协议数据泄漏」。
- `docs/55:52` 说「三次」恢复上限、`docs/70:122` 说「默认最多 3 次」、`docs/70:138` 说「最多 8 次」;代码是 8(`task-checkpoint-store.ts:24` 的 `DEFAULT_MAX_RESUME_ATTEMPTS`)。**同一份文档隔 16 行自相矛盾。**
- `docs/71-dag-long-task-closeout.md` 的命名暗示了代码里并不存在的 DAG↔长任务耦合(`long_task` 在 runner 里出现 0 次)。

## INF-9 · P2 · 工作区卫生

- **307 项未提交改动**(139 改动文件 +25,514/-5,653,168 未跟踪),其中包含新源文件和新测试文件。评审「这个项目」实际上是在评审一个大规模在途变更。
- `.gitignore` 用**逐目录枚举**覆盖 `services/control-plane/data/*`,新增的数据子目录默认不被忽略。实测已泄漏:`data/agent-dag-evidence/`、`data/browser-previews/`,以及 `data/templates/` 和 `data/skills/` 下的运行时 JSON。**不是密钥**(`provider-secrets/` 已覆盖),但迟早会被误提交。改成 `services/control-plane/data/` 整目录忽略 + 白名单必要的种子文件。
- 根目录有 7 个 `tmp-*.log`。

---

# UI/UX 与桌面外壳(UX)

前端架构:纯 vanilla JS,无构建步骤。一个 `state` 对象(`app.js:560-955`)+ 约 60 个模块级可变全局(`:957-1016`),约 220 个 `render*` 函数,单个 `render()` 通过 `innerHTML` 整体替换 `#root`(`:22572`)。后来加了作用域化的 `renderTaskWorkspaceSurface()`(`:22382`)作为热路径。事件处理全委托、模块作用域一次性绑定(`:23498-25447`)—— 这部分**做对了**,意味着重渲染不泄漏监听器。

每个打开的任务同时维持:conversation WebSocket(`:7147`)+ session SSE(`:7750`)+ agent-event SSE(`:20297`)+ DAG `setTimeout` 轮询(`:8255`),四条通道各有自己的重连、错误和刷新逻辑。

## UX-1 · P0 · Electron 同意对话框由它本该约束的渲染进程自己渲染并作答

**锚点**:`apps/desktop/electron/main.cjs` 的 `showStudioMessageBox`、`my-mate:dialog:respond` 处理器、`assertTrustedSender`、`STUDIO_ORIGIN`

`main.cjs:145-197`:当主窗口位于 Studio origin 时,`showStudioMessageBox` **不打开原生模态框**,而是 IPC 发进渲染进程(`:195`),再从 `my-mate:dialog:respond`(`:973-983`)接收答案 —— 只校验 sender origin,**从不校验是否有人真的点了**。

Studio origin 内任意脚本可以枚举待处理的 `requestId` 并自我批准。这道门控制着:MCP 进程 spawn(`main.cjs:1043` → 任意 `command`/`args`,`:662-663`)、workspace change-set 写入、以及每一个 T3 破坏性操作。

叠加放大:
- `STUDIO_ORIGIN` 是一个**未认证的 loopback 端口**(`main.cjs:28-29`),却是全部 43 个 IPC 通道的**唯一**凭据(`assertTrustedSender`,`:390-395`)。
- `ServiceSupervisor.startOne` 在裸 `response.ok` 上就接管任何已在监听的服务(`apps/desktop/src/service-supervisor.cjs:171-181`)。control-plane 有 token 认证的健康探测(`:111-112`),**studio 和 gateway 没有**(`:114-129`)。先抢占 `127.0.0.1:6374` 的本地进程,会拿到 attach 上来的 preload bridge。

**为什么错**:整个产品的前提是「用户批准 agent 能对自己机器做什么」。当前的批准层提供的是 **UI 上的安心感,不是被强制的边界**。这是全文档我建议第一优先的一条(与 `INF-1` 并列)。

**修法**:所有进程 spawn / 文件系统写入 / T3 批准改用原生 `dialog.showMessageBox`;或者用一个独立的 `file://` 窗口配自己的 preload。停止接管非托管服务,三个服务统一要求 token 探测。

**验证**:在 Studio devtools 里尝试直接 `postMessage` 一个 `my-mate:dialog:respond` 应无效;spawn MCP 时应弹出原生框。

## UX-2 · P0 · 持有 preload bridge 的唯一页面没有 CSP

**锚点**:`apps/studio/index.html`、`apps/studio/server.mjs` 的响应头、`main.cjs` 的 `configureSessionSecurity`

`index.html` 无 CSP meta,`server.mjs:177, 183` 只发 `content-type`,桌面端也没有 `onHeadersReceived`。对比:`startup.html:5-8` 锁得很严,preview server 也设了 CSP(`workspace-preview.cjs:37-53`)—— **唯独最特权的那个页面没有**。而它通过 `innerHTML` 渲染 agent 产出的 markdown 和 Mermaid(`app.js:1931, 2013, 6829`)。

DOMPurify 和 `escapeHtml` 目前是正确的(见文末「必须保留」),但配合 `UX-1` 就没有第二道防线。

**修法**:在 `configureSessionSecurity`(`main.cjs:1419-1432`)里通过 `onHeadersReceived` 注入 CSP,这样 studio server 无法削弱它。

## UX-3 · P0 · 对话记录被静默截断到 40 条,且无法访问历史

**锚点**:`app.js` 的 `getVisibleOrchestratorMessages`(结尾 `.slice(-40)`)、`:20410` 的计数显示

`getVisibleOrchestratorMessages` 以 `.slice(-40)` 结尾(`:19042`),而头部计数显示的是**截断后**的长度(`:20410`)—— UI 主动误报对话实际有多长。同时客户端保留了 500 条(`workspace-snapshot-model.js:63-77`),服务端每次 replay 分页 1000 条且有真实的 gap 信号。

全库 grep 加载更早消息的入口:只有活动时间轴开关(`:20070`)和 workboard 分页器(`:20963`)。**长任务上,倒数第 41 条消息就是没了。**

**为什么错**:`.slice(-40)` 实际上**就是**当前的性能策略(见 `UX-9`)。对一个主打长任务的产品,这是功能缺失而非性能取舍。

**修法**:基于内存里已有的 500 条 + 已存在的 replay 分页,加一个「加载更早」控件;计数显示真实总数。

## UX-4 · P0 · 取消操作无法在 socket 断开后生效

**锚点**:`app.js:7221-7255` 的 Stop 流程、`conversation-websocket.ts:408-445` 的 AbortController、`conversation-turn-lease-store.ts` 的 TTL

Stop 按钮和流程本身写得好,映射到服务端 `AbortController`(`conversation-websocket.ts:408-445`)。但那个 controller **只存在于持有轮次的那个进程的内存 map 里**,而且**没有任何 HTTP 取消路由** —— 现有 cancel 端点全是 DAG/run 作用域的(`app.ts:17396`、`app.ts:23053`)。

轮次持有一个**持久的 30 分钟租约**(`conversation-turn-lease-store.ts:29` 的 `DEFAULT_CONVERSATION_TURN_LEASE_TTL_MS`),阻塞该 session 后续所有轮次。socket 一断,或用户重连到另一个实例,任务就卡死并持续烧 token,**用户没有任何可达的停止手段**。

**修法**:加 `POST /api/sessions/:id/conversation/interrupt`,本地 abort 或往租约里写 cancel 标志,由轮次循环检查。注意这条与 `DAG-5`(DAG 的 cancel 也是进程内的)是同一个形状的问题,可以一起设计。

## UX-5 · P1 · 全量重渲染破坏焦点

**锚点**:`app.js:22479` 的 `render()`、`:22569` 的滚动保留、`finishStudioDialog`、`:13320-13346` 的焦点陷阱

`render()` 从 **548 处**调用点整体替换 `#root`,包括 toast 推送、Escape 处理器,以及 DAG 轮询 tick(`:8269` 每次轮询调裸 `render()`)。滚动位置有显式保留(`:22569`),**焦点没有**。全库没有任何保存 opener 的变量,所以关闭模态框(`finishStudioDialog`,`:1115-1131`)会把焦点丢到 `<body>`。

焦点**陷阱**实现得是对的(`:13320-13346`),这让缺失的焦点**恢复**更显眼。

**修法**:在现有滚动保留旁边加上焦点元素的捕获/恢复;DAG 轮询改用作用域渲染器 `renderTaskWorkspaceSurface`。

## UX-6 · P1 · 流式输出对屏幕阅读器完全静默

**锚点**:`app.js:19244` 的流目标节点、`:6829, 6858-6873` 的 40ms 刷新

`:19244` 的流目标节点及其所有祖先都没有 `aria-live`,而它的 `innerHTML` 每 40ms 被替换一次。只有旁边的 phase 行是 live 的。屏幕阅读器用户听到「Working on the request」然后是整个回答期间的**沉默**。

把 40ms 的流排除在 live region 之外是**正确判断**;缺的是**完成时的播报**。

同时:163 个 `<input>` / 64 个 `<select>` / 61 个 `<textarea>`,对应**恰好 1 个** `<label for>` 和少数几个 `aria-label`;纯 placeholder 字段见 `:4783-4784, 5082, 15058, 16229, 16440`。全库 `aria-invalid` / `aria-errormessage` **为 0**,所以 `:18317` 的校验列表播报了问题但不标记哪个字段错。

**修法**:回答结束时往一个 `aria-live="polite"` 区域写一次完成播报;补 label 关联;校验失败时设 `aria-invalid`。这几条都是局部、便宜的改动。

**优先级异议**:`docs/98:111` 把无障碍列为 P2 且六份设计文档里没有任何 WCAG 目标。但一个 agent 产品的主要输出面对屏幕阅读器不可闻,这是正确性问题而非打磨项。

## UX-7 · P1 · 两处 source-of-truth 冲突

`state.planner.activeProposal`(21 处引用)和 `detail.dag_proposal` 都描述待定计划,靠 `getActiveProposalTrace`(`:1777-1799`)的回退链临时调和。

实时流与持久消息列表另由一个重试循环调和,8 次后放弃(`scheduleConversationWorkspaceRefresh`,`:6704-6737`),代码注释明说替代方案是「闪一下空 feed」。**这是一个真实的顺序问题在视图层被抹平的形状。**

## UX-8 · P1 · 快照 diff 每个事件两次全量 `JSON.stringify`

`getWorkspaceRenderSignature`(`:7256-7311`)序列化约 35 个键,含全部消息、artifacts、runtime graph、trace、scorecards、change sets;`applyWorkspaceSnapshot` 在前后各调一次(`:7316, 7436`)。每个 SSE `workspace.updated` 付两次整任务序列化。

`docs/43` 测量了任务**切换**延迟,但明确从未插桩长任务路径(`docs/98:156`)。

## UX-9 · P1 · 无虚拟化,团队自己知道

`docs/43:120` 把虚拟化列为待办,条件是「Task、evidence、message 或 runtime-node 数量超出当前有界 UI 假设时」。**有界性被当成了虚拟化的替代品** —— `UX-3` 就是这个替代品在实践中的样子:`.slice(-40)` 就是性能策略。

## UX-10 · P1 · WebSocket 升级不校验 session 属于调用者的 workspace

**锚点**:`conversation-websocket.ts:205-219`

认证了 principal、检查了 `mission.edit`,但**从不在该上下文里解析 `sessionId`**。事件体不泄漏(`conversation-event-store.ts:320` 过滤是对的),但 `conversation.connected` 会重算并**写回** cursor(`:294-303`),用 0 覆盖别人 session 的 `last_sequence`。

另外:服务端无 ping/pong、无 `maxPayload`(`:183`),无 `bufferedAmount` 背压(`:178-180`),且 runtime/listener 拆除在常见路径上不触发 —— 轮次完成后再关标签页(`:717-723`)会按 session 泄漏一个监听器直到进程结束。

## UX-11 · P1 · 中文字符串硬编码进 `lang="en"` 的应用

`index.html:2` 声明英文。而 `conversation-timeline-model.js:33-72` 有一份**完整的 `zh`/`en` 双语消息目录**,却被硬编码的 locale 参数击败:`conversationTimelineCopy(locale = "zh")`(`:74`),以及 `app.js:19127` 传字面量 `"zh"`。结果 `:19134` 在同一个 `<details>` 里渲染出「Request / Response」紧挨着「错误」。另有一处游离的 `仅显示最近 40 条`(`:21253`)紧邻英文兄弟节点 —— 恰好就是 `UX-3` 那条截断提示。

**修法**:目录已经存在且完整,只需把 locale 变成真参数并从一处统一决定。这是本文档里性价比最高的几条之一。

## UX-12 · P2 · 其他

- **窗口状态不持久化**:`main.cjs:1435-1439` 每次启动硬编码 1480×960,超出 1366×768 笔记本屏幕。
- **启动失败退出应用**(`main.cjs:1555-1563`),而 `startup.js:56` 承诺窗口会保持打开;日志只能从那个从未加载成功的 origin 读取。
- **图编辑纯指针操作**:`setAuthoringNodePosition`(`:14782`)只能从 `pointermove`(`:25031`)到达。无方向键微调、无键盘平移、无键盘建边。`role="button"` 被放在 SVG `<path>` 上(`:17716`)。任务重新挂父级只有 drop 处理器(`:25146`)。
- **对比度**:`#98a2b3`(约 2.6:1)在 27 处用作正文色,部分在 9-10px(`styles.css:9113, 20299, 20690`);37 处声明 `font-size: 9px`。`prefers-reduced-motion` 覆盖反而不错(5 个块,11 个 keyframes 全覆盖)。
- **`server.mjs:174-181`** 对任意不存在路径返回 200 + `index.html`,拼错的资源 URL 看起来像加载成功。

---

# 长任务(LT)

**先说架构判断**:没有独立的长任务引擎。长任务是一个 `SessionRecord` 加一串 `TaskCheckpointRecord`,由**一个递归函数**驱动。`LongTaskRuntime` 不是状态机,而是每个轮次边界从 session messages **重算出来的投影**。核心流程挤在 `app.ts:6940-8667` 一个约 1,700 行的 `runSessionConversationTurn` 里。

状态机本身是强制的(`packages/shared-types/src/domain-lifecycle.ts:284-301`),每次写入都校验转换(`task-checkpoint-store.ts:69-73, 214`)。

**持久化**:默认本地 JSON 文件,可选 SQLite(仍是单个本地文件 + `path → json_text` KV 表)。**全树没有 Postgres**。确实扛重启 —— `markInterruptedCheckpointsForRecovery`(`:397-423`)在启动时把孤儿 `in_progress` 改写成 `resumable`,由 `server.ts:138` 调用;文件写入原子(temp + rename,Windows 重试);有真正的 prepare/commit journal。但 `data-directory-lease.ts:64-116` 用 PID 独占 `DATA_DIR`,**同一份数据不能跑两个控制面**。

## LT-1 · P0 · `POST /api/sessions/:id/messages` 跑完整 provider 轮次却不加轮次租约

**锚点**:`app.ts:19362` 路由 → `:19437` `beginTaskCheckpoint` → `:19732` `buildModelBackedSessionConversationReply` → `:6893` `generateProviderConversationReply`。对照 `streamSessionConversationTurn`(`:8675`)是**拿租约的**。

在 19361-19960 区间 grep `turnLease` 零结果。整套 fencing 设计在普通 HTTP 路径上被绕过。

**为什么错**:两个并发 POST 都调 `beginTaskCheckpoint`,各自 supersede 对方的 checkpoint(`task-checkpoint-store.ts:320-327`),然后各自从过期的内存副本写 `long_task_runtime`。更糟:一个持有效租约的 WebSocket 轮次和一个 HTTP POST 可以**同时对同一个沙箱执行工具调用**。`path_claims` 冲突检测(`:305-318`)只在 `actorKey` 不同时触发,而这两个轮次共享同一个 —— 检测不到。失败方有时被 `assertLifecycleTransition` 抛出,但结果是 500 而不是干净的 409。

**修法**:HTTP 路由体包上 `acquireConversationTurnLease` / `releaseConversationTurnLease`,冲突返回 409 `conversation_turn_in_progress`;或更彻底,让该路由委托给 `streamSessionConversationTurn`。

**验证**:并发两个 POST 到同一 session,断言第二个得到 409 而非 500,且只有一个 checkpoint 被创建。

## LT-2 · P0 · 自动续跑是 JS 栈递归,不是循环

**锚点**:`app.ts:8617-8624`,`runSessionConversationTurn` 递归调用自己

每层保留一个完整栈帧,局部变量含 `streamedText`、整个 `listSessionMessages` 数组、`providerEvidence`、`requestHistory`、`actionIds`,以及闭包捕获的工具执行器。`max_resume_attempts = 8` + `max_tool_rounds = 32` + 8 个 continuation 轮 → 单个 HTTP/WS 请求可以把一条 async 帧链持有数小时,**每层嵌套的全部状态都活着无法 GC**。

**为什么错**:递归本身**不检查深度**,守卫读的是那份被递归调用就地 mutate 的记录。一旦有路径以 `resumeFrom: null` 重入(例如 `LT-1` 的并发导致 checkpoint 被 supersede,`app.ts:7042` 算出 null),`resume_attempts` 归零,界就丢了。这很可能就是 `docs/84:78-81` 自己承认的「短程堆斜率为正」的来源。

另外整条链绑在一个内存 `turnLease` 对象和一个进程上,链中途杀进程,最后一次 checkpoint 写入之上的全部丢失。

**修法**:改成 `while` 循环,用一个**权威的本地计数器**,每轮从 checkpoint 显式重载状态;或更彻底,入队一个持久 resume job 后直接返回。

## LT-3 · P0 · 预算只在昂贵操作**之后**检查

**锚点**:`buildLongTaskRuntimeState`(`app.ts:3655-3726`)在 `:8381` 被调用 —— `streamProviderConversationReply` 返回**之后**;`exhausted` 在 `:8456` 被消费

`long_task_runtime` 在 `conversation-provider.ts` 里出现 **0 次**,所以 `:2345` 那个 `while (true)` 完全不感知挂钟时间、累计 token 或轮次数。

**为什么错**:`max_wall_time_ms`(默认 2h)和 `max_total_tokens`(默认 4M)拦不住任何东西。单轮可以烧 32 工具轮 × 524k 输入 ≈ 1,600 万 token,最后才发现自己 exhausted。挂钟预算好歹有 30 分钟单轮超时兜底(`CONVERSATION_TIMEOUT_MS`),**token 预算没有任何兜底**。任务在 t=1h59m 还能启动一个新轮次再跑 30 分钟。

**修法**:`beginTaskCheckpoint` 里在持久化 `in_progress` 前先查 `exhausted`;同时把一个**单调 deadline** 和剩余 token 配额传进 `streamProviderConversationReply`,在 `:2346` 循环体顶部检查,超限时以 `incomplete` 契约 break。

**这条改动小、直接影响生产成本,性价比最高。**

## LT-4 · P0 · 挂钟时间驱动预算;NTP 校正或休眠唤醒会误判

**锚点**:`app.ts:3664` `Date.parse(startedAt)`、`:3692` `Date.now() - startedMs`、`:3698` 比较;`task-checkpoint-store.ts:102` 同模式;租约到期同为挂钟(`conversation-turn-lease-store.ts:89-91, 200`)

全路径无 `performance.now()` / `hrtime`。时钟向后调 → `elapsedMs` 负 → `Math.max(0, ...)` → **预算静默重置**,失控任务白拿两小时。向前跳 → 健康任务瞬间耗尽掉进 `waiting_human`。租约更糟:向前跳使活跃租约过期,另一轮次拿到租约,原轮次下次 `assertTurnLease()` 在工具循环中途抛异常 —— **而副作用已经落盘**。

**为什么对你们尤其要紧**:主要宿主是 Electron 桌面应用,笔记本挂起/恢复是**日常**而非异常。

**附带的排序缺陷**:排序用 ISO 字符串比较而非序号。`listTaskCheckpoints` 按 `right.updated_at.localeCompare(left.updated_at)`(`:139-141`),`markInterruptedCheckpointsForRecovery` 同样(`:404`)。同毫秒内两次转换按 `checkpoint_id`(随机 UUID)tie-break,**可能选错 latest**。记录里已有单调的 `version` 字段(`:216`)没被用于排序。

**修法**:进程内预算用 `process.hrtime.bigint()`;持久化时在 ISO 时间戳旁存一个单调锚定的 duration;租约比较 `heartbeat_at` 增量而非绝对 `expires_at`;排序改 `(version, updated_at)`。

## LT-5 · P1 · 每个轮次边界重读并重解析**全部** session 消息

**锚点**:`app.ts:3665` 的 `listSessionMessages(session.session_id)` → `session-message-store.ts:62-79`(列目录后 `readJson` **每个**文件,无上限,全量排序);`getTaskCheckpointSessionAggregate` 同样(`task-checkpoint-store.ts:167`)

调用点:`:8381, 7566, 7827, 7898, 19605, 19686, 19825`。

**为什么错**:长任务上是 O(消息数) 磁盘读 × 每轮 = **O(n²)**,在热路径上,纯粹为了累加本可增量维护的 token 计数器。分页 helper `listRecentSessionMessages` **已经存在于 `:81` 却没被用**。SQLite 后端下更糟:每次 `readJson` 是一次 `spawnSync` Python 解释器(`storage-backend.ts:757-768`),**每条消息每轮一次进程 fork**。

**修法**:把累计计数器存到 checkpoint 上增量累加,全量扫描只作为修复路径。

## LT-6 · P1 · token 记账双计后又部分反计

**锚点**:`conversation-provider.ts:2365` 无条件每轮 `estimatedInputTokens += estimatedPressure`;`:2423` 仅在 provider 上报 `input_tokens > 0` 时减掉**当轮**估算;`:2539` 最终 `input_tokens = reportedInputTokens + estimatedInputTokens`

**为什么错**:上下文是累积的,所以第 N 轮的估算**已经包含**第 1..N-1 轮的内容。混合上报的 provider 下,`estimatedInputTokens` 累加每个未上报轮次的**完整上下文**,10 轮的轮次可以报出真实输入的数倍。这个数喂给 `cumulative_total_tokens` → `max_total_tokens` 预算检查,所以**预算会提前且不可预测地触发**。

上报值是权威的、估算值是另一个单位,**相加得到的数两者都不是**。`input_token_accounting: "mixed"` 标记(`:2543-2545`)记录了问题而没解决它。

另外 `:2382` 在压缩后把 `lastReportedInputTokens` 置 null,丢弃了下一轮阈值检查所需的压力信号。

**修法**:per-round 的估算/上报成对追踪、一次性对账,**永不相加**;缺失上报时标记 `unavailable` 而非替换为估算。

## LT-7 · P1 · 失败的幂等键永久污染重试(**一行改动,收益极高**)

**锚点**:`conversation-coding-workspace.ts:391` 在回滚时 push `status: "failed"` 的账本项;`:288-289` 对**任何**先前项返回 `{...prior.result, idempotent_replay: true}`,**不区分状态**

**为什么错**:一次瞬时失败(磁盘满、哈希不匹配、锁竞争)**永久烧掉那个键**:之后每次用同一键重试都直接返回缓存的 `ok: false` 而不尝试任何工作。而 resume prompt **明确指示模型复用键**(`task-checkpoint-store.ts:427-428`),所以这是**预期路径**。结果是静默永久停滞,耗尽全部 8 次 resume 尝试。

**修法**:只在 `status === "succeeded"` 时短路;failed 项应替换并重试。

**这条是整份文档里投入产出比最好的一条。**

## LT-8 · P1 · 每次 checkpoint 转换重写整条记录;账本与 claims 无界增长

**锚点**:`saveCheckpoint`(`:60-78`)读取校验 + 全量 `writeJson`;`operation_ledger` push 于 `conversation-coding-workspace.ts:382, 391, 778, 788`;`path_claims` 赋值于 `:371` 且每批 `structuredClone`(`:319`)

`transitions` 封顶 50(`:264`)—— **这个做对了**。但 `operation_ledger` 和 `path_claims` **完全没有上限**。每条账本项内嵌完整 `result`,命令类最多 `MAX_COMMAND_OUTPUT_BYTES` = 4MB stdout/stderr(`:37, 777`)。

**为什么错**:50 次命令调用 → `current.json` 可达 200MB,而**后续每一次操作都要完整读回并完整重写** —— 二次 I/O 加二次峰值内存。幂等查找还是数组线性 `.find()`(`:288`)。

配合 `LT-5` 的消息全量重读,这两条**决定 8 小时任务是否可行**,都是二次复杂度。

**修法**:账本封顶 + 溢出摘要;大 stdout 存旁文件只留指针;幂等键用 `Record` 索引而非扫数组;考虑改成 append-only 账本文件而非整体重写。

## LT-9 · P1 · 续跑就地 mutate checkpoint,销毁 per-attempt 证据

**锚点**:`task-checkpoint-store.ts:297-317` `saveCheckpoint({...previous, status: "in_progress", resume_attempts: previous.resume_attempts + 1})` 写**同一个** `checkpointPath`;`resume_from_checkpoint_id` 在 `:341` 创建时置 null 且**从不被填充**

`docs/70:21` 把 `TurnAttempt` 描述为一等对象,实际 8 次尝试**共享一条记录**。`provider_state` 每次整体覆盖(`:231-249`),attempt N-1 的 `action_ids`、压缩次数、完成契约全丢。`transitions` 满 50 后最早的历史 —— 包括原始 `server_restart` 标记 —— 静默滚掉。

**修法**:每次 resume 写一条**新** checkpoint,用 `resume_from_checkpoint_id` 串链,`getLatestTaskCheckpoint` 沿链走。这同时修好 `long_task_runtime` 聚合 —— 它现在跨 checkpoint 求和(`:179-188`)但每 session 只见得到一条。

## LT-10 · P1 · checkpoint 转换与 session 写入不原子

**锚点**:`app.ts:8399-8583` 写 checkpoint,`:8591` 单独 `saveSession(session)`;`runJsonStorageTransaction` **存在于 `storage-backend.ts:820-823` 却没在这里用**

崩在两者之间会留下 `checkpoint.status = "completed"` 而 `session.status` 仍是 working,或 `waiting_human` 而无 `pending_decision`。重启时 `markInterrupted…` 只修 `in_progress`,**这个状态不自愈**。同样的分裂存在于 `:8632-8645` 和 `:23352-23362`。

**修法**:把 checkpoint 转换 + session 保存包进 `runJsonStorageTransaction`。

## LT-11 · P1 · 循环内压缩中途存 session,与轮次末写入竞争(**需先复现**)

**锚点**:`compactProviderRequestHistory` 在 `conversation-provider.ts:1502` 对 `app.ts:7951` 传入的内存对象调 `saveSession`;`app.ts:8591` 之后用更早读取构建的同一对象再存;`saveSession`(`session-store.ts:42-57`)是整记录读-改-写,**无 version/CAS**

轮次进行中被其他路径写入 session 的内容 —— 审批流、`:23362` 的 change-set apply、schedule runner —— 会被静默回滚。

**先复现**:轮次进行中从另一路径改 session metadata,断言该改动在轮次结束后仍存在。

**修法**:给 `SessionRecord` 加乐观并发 version,或把轮次中途写入收窄成 metadata patch。

## LT-12 · P2 · 租约心跳与取消的安全性

- `app.ts:8697-8704` 按 TTL/3 续约(30 分钟 TTL → **10 分钟**心跳)。丢租约的检测窗口最长 10 分钟,期间另一个 owner 可获取租约,**两个轮次同时改同一沙箱**。
- `renewConversationTurnLease`(`conversation-turn-lease-store.ts:216-227`)是非原子的读-然后-`writeLease`,两进程可同时读到同一租约并都写。
- `heartbeat.unref()`(`:8704`)意味着定时器不保持事件循环 —— 关机时心跳停了而轮次可能仍在飞行,租约静默过期,另一进程可以对一个活着的轮次起重复轮次。
- 硬杀进程会阻塞该 session 整整 30 分钟,除非恰好命中 PID 回收(`:115-120`,仅同主机)。
- abort 是协作式的:`AbortSignal.any` 能传到 fetch,但已在执行的 `workspace_run_command`(最长 900 秒)**打不断**。

**修法**:心跳提到 TTL/5 或更快;降低默认 TTL 靠续约而非长 TTL 覆盖 900 秒命令预算。

## LT-13 · P2 · 恢复启动无并发上限、无租约预检

**锚点**:`app.ts:9318-9440` 对每个恢复的 checkpoint `for` 循环 `await` 完整 `streamSessionConversationTurn`;由 `server.ts:138` fire-and-forget 在 `listen` 回调**内部**调用

50 个中断 session → 启动时顺序发起 50 个最长 30 分钟的完整 provider 轮次,全在进程真正能服务之前。循环层无 `runtimeMemoryMonitor` 准入检查(`:6956` 的检查是 per-turn,那时轮次已经进去了)。租约争用被标成 `failed` 而非 deferred。

另外 `markInterruptedCheckpointsForRecovery`(`:400-403`)遍历所有 workspace × 所有 session × `readJson` 每个 checkpoint,且**用裸 `storage.readJson` 绕过 `normalizeCheckpoint`**(对比 `:137`)。旧记录缺 `long_task_runtime` 时,`app.ts:9322` 读 `checkpoint.long_task_runtime?.exhausted` 得 `undefined`,**把已耗尽的任务当可续跑**。它还只取排序后的 `[0]`,同 session 其他孤儿 `in_progress` **永久搁死**。

## LT-真实性 · P1 · 合成 vs 真实,必须点名

| 声明 | 实际 |
| --- | --- |
| `long-task:stress` | **模型侧 100% 假**。`long-task-stress.ts:155-201` 是手写 8 步 `if (providerRounds === N)` 脚本,打 `https://long-task-stress.invalid`(`:44`)。`docs/70:184-200` 把它的数字("Provider rounds 8、累计 token 17,720、1408 ms")当**实测结果**呈现。它是控制流集成测试,不是压测。 |
| 「模拟 Control Plane 中断」 | `:172` 的注释,实际是同进程内 `createApp()` 调用两次(`:203`),**从不重启进程**。 |
| 百万 token 标题数字 | `docs/70:216` 的「1,489,210 token 保守下界」来自本地 ASCII 估算器(`estimateTokens`),**是估算不是计量**。文档说了,但标题措辞诱导误读。 |
| `conversation-2m-dag-smoke.ts` live 模式 | **混合**。根 2M 对话**永远**是确定性 fixture;只有序列化 body 命中六个硬编码 prompt 子串之一(`:355-368`)才走真 provider。**prompt 改一个字,"live" 测试就静默变成合成,且不报错。** |
| `MY_MATE_MILLION_TOKEN_MODE=synthetic` | 关掉 Docker 探测、镜像检查、工具轮门禁、token 门禁**和整个 soak 循环**(`million-token-game-live.ts:81-97, 492-498, 535-538`)。几乎不验证耐久性声明。 |
| Luna 阶梯 1.49M/2.4M(`docs/84:66-71`) | **provider 上报的,可信**。但 `docs/84:78-81` 自己承认 2M 那次约 8 分钟,**不证明多小时稳定性**。 |
| `cost_status` / `cumulative_costs` | 硬编码 `"unavailable"` 和 `{}`(`app.ts:3721-3722`)。**成本追踪不存在。** |

**必须保留的守卫**:`live-endurance-evidence.ts:113-128, 136-177` 强制 synthetic 模式下 `overall_status: "not_applicable"` 且 `measurement_kind: "synthetic_simulation_tokens"`,并拒绝让估算值变成 `reported_acceptance: passed`。这是被自己看板坑过的工程师才会写的东西,**不要动它**。

**修法**:改文档措辞和汇总表格,不是改代码。`docs/70:184-200` 那张表标注为确定性 fixture 输出;修正 `docs/70:122` 的「3 次」为 8。

## LT-14 · P2 · `normalizeCheckpoint` 会抬高被刻意收紧的预算

`:106` 的 `Math.max(record.max_resume_attempts || 0, 8)` —— 每次读取都把低于 8 的存储值**抬到 8**,所以 per-task 刻意收紧的预算被静默覆盖。

---

# DAG workflow 引擎(DAG)

**先说结论:比预期成熟得多。** 真正实现了的:join 语义(`all`/`any`/`quorum`,legacy 依赖路径 `:1103-1105` 和显式边路径 `:457-461` **两条都有**)、条件边(真实端口匹配、优先级排序、条件求值、有文档的 outcome 解析链 `:333`,还有一道刻意的守卫防止被拒的 reviewer 通过模型自撰的 `outcome: success` 逃逸 `:325`)、重试(指数退避封顶 300s、错误码分类、从持久 AgentRun 计数 `:2411-2456`)、有界循环(`repeat_until`/`review_loop` + 迭代/token/成本/运行时上限 + 无进展和重复工具调用熔断 `:1287-1298`)。

**崩溃恢复是最强的部分**:O_EXCL 租约获取 + 单调 fencing token(`agent-dag-lease-store.ts:107, 51-71`)、心跳在失租时 abort(`:1714-1717`)、清扫器把 `running`/`accepted` 节点回退成 `queued` 并标 `execution_origin: "replay"` 同时跳过活跃租约的 DAG(`agent-orchestration-store.ts:884-917`)。最坏卡住窗口约 lease TTL + 一个 tick(~31s)。

状态机是强制的而非自由形式:每次节点转换都对上一次持久记录校验(`:340-346`),终态真终态,逃离终态需要显式 `{recovery: true}` opt-in。

**问题集中在图校验,不在功能缺失。**

## DAG-1 · P0 · 运行时写路径无环检测,会 1Hz 活锁(**需先复现**)

**锚点**:三色 DFS 环检测只存在于 `orchestration-protocol.ts:899-910`(抛 `dag_definition_cycle`,`:903`);`saveAgentDag` 的边校验在 `agent-orchestration-store.ts:376`;`addAgentDagTask` 在 `:458`

那个 DFS 的**四个调用点全是 definition/proposal compile 路径**(`app.ts:13947`、`app.ts:21564`、`conversation-tools.ts:1908`,以及 `orchestration-protocol.ts:657/949` 内部)。`saveAgentDag` 和 `addAgentDagTask` **从不到达它**。

`saveAgentDag` 只校验边的唯一性、悬空端点和自环:
```ts
if (!nodeIds.has(edge.from_node_id) || !nodeIds.has(edge.to_node_id) || edge.from_node_id === edge.to_node_id)
```
`A→B→A` 能通过。`addAgentDagTask:458` 只检查依赖引用的节点存在,而 `depends_on` 之后会被 fanout(`agent-dag-runner.ts:1510`)和 state edit 自由重写。

**为什么错**:成环后没有节点满足 `dependenciesSatisfied`(`:1099`),`ready` 为空,没有可跳过、没有等重试,循环命中 `:1815` 的 `break`,落入 `:1969` 的 `allTerminal` 为 false 分支,**被持久化成 `status: "running"`**,并在 `finally` 里释放租约。supervisor 每秒重新派发(`server.ts:169`),重新获取租约,再次 break。**这是对一个永久不可满足的图的 1Hz 无限重执行,不报任何错。**

**额外两点**(第二轮验证时确认):
- 那个 DFS **只走 `depends_on` 从不走 `edges`**,所以即使在 compile 路径上,纯边表达的环也检测不到。
- `visit`(`:902-909`)是**无界递归**,节点数由模型/外部提供。顺手改成显式栈很便宜。
- 唯一顺带的结构检查是 `forkAgentDag` 的 Kahn 式循环无法推进时抛 `agent_dag_fork_dependency_invalid`(`agent-dag-state-edit-store.ts:296-300`)—— 也就是说,**fork 一个 DAG 时能抓到环,运行它时抓不到**。
- 值得注意:防环的指导是作为 prompt 字符串交给模型的(`conversation-provider.ts:447`:"Keep the graph acyclic"),这不是不变量。

**先复现**:通过 `saveAgentDag` 写一个两节点 `depends_on` 环,派发它,观察是否被持久化成 `running` 并被 supervisor 反复重入。

**修法**:把 `normalizeDagDefinition` 用的同一个三色 DFS 放进 `saveAgentDag`,**同时遍历 `depends_on` 和 `edges`**(现有函数可直接复用,只需加边遍历);`:1815` 的 break 要区分"无活可干"和"有活但不可达",后者以 `agent_dag_deadlock` 失败而非持久化成 `running`。

## DAG-2 · P0 · 无 fence 的写入可覆盖活跃 runner,并永久锁死记录(**需先复现**)

**锚点**:`agent-orchestration-store.ts:319` 的 `if (options.fence) { ... assertAgentDagLeaseFence ... } else if (previousRaw?.lease_fencing_token) { ... }`

fencing 是 **opt-in** 的 —— 只在调用方传 `options.fence` 时校验。runner 总是传(`agent-dag-runner.ts:1583-1584`),但**其余全部变更器都不传**:`pauseAgentDag`、`resumeAgentDag`、`cancelAgentDagInternal:828`、`retryAgentDag`、`recoverInterruptedAgentDags:913`、`applyAgentDagStateEdit`、`forkAgentDag`。

**为什么错**:HTTP 触发的 cancel/retry/state-edit 在 runner 正处于 `Promise.all` 中途时读-改-写,整文档 last-write-wins。`else` 分支保留了 token,所以写入不能**降低** fence —— 但它**完全覆盖节点状态**。

比普通丢失更新更糟的是 `:355` 那个跨记录不变量:
```ts
if (task.status !== node.status) throw ... { code: "agent_dag_task_status_mismatch" }
```
一旦被过期写入弄脱同步,**此后对该 DAG 的每一次 `saveAgentDag` 都抛异常**。记录变成**永久不可写** —— 而恢复路径本身也走 `saveAgentDag`,正常 API 救不回来。

**先复现**:在 `Promise.all` 中途 cancel 一个 DAG,检查下一次 `saveAgentDag` 是否抛 `agent_dag_task_status_mismatch`。

**修法**:对 `running` 状态的 DAG **强制要求 fence**,缺失就 409;非 runner 变更器要么获取租约,要么排队成 intent 让 runner 在循环边界应用 —— 代码里 `applyResolvedHumanGates` 已经是这个形状,复用它。

## DAG-3 · P1 · Fanout 重写 `depends_on` 但从不克隆 `edges`,静默禁用显式路由

**锚点**:`agent-dag-runner.ts:1510`
```ts
candidate.depends_on = [...new Set(candidate.depends_on.flatMap((d) => d === root.node_id ? materializedNodeIds : [d]))];
```
它**从不碰 `dag.edges`** —— grep 确认 3,447 行 runner 里没有任何 `edges.push` 或 `.edges =`。

而路由资格由 `explicitRouteState` 判定,要求边推导的源集合与 `depends_on` **精确相等**:
```ts
// :444
if (sourceIds.length !== dependencies.size || sourceIds.some((s) => !dependencies.has(s))) {
  return { explicit: false, satisfied: false, resolved: false };
}
```

**为什么错**:fanout 把 `depends_on` 从 1 项展开成 N 项而 `edges` 仍是 1 项,这个检查必然失败,节点**静默退回 legacy `depends_on` 语义** —— 放弃条件边、端口和优先级,**整个下游子图**。无告警、无事件。文档承认这是刻意的(`docs/76:54`「动态 Fanout 新增的隐式依赖继续使用旧依赖语义」),但**运行时完全不可见**,意味着条件路由和 fanout 在实践上互斥。

**相关**:`AgentDagFanoutConfig` 是一个 **runner 内部接口**(`:1311-1317`),从无类型的 `node.metadata.workflow_config.loop` 读取(`:1320-1335`),`concurrency` 默认 1 —— 所以 map/foreach 默认是顺序的,且没有 schema 层契约。**fanout 是最不完整的原语。**

**修法**:在 `materializeAgentDagFanout` 里连带物化 edges。在那之前,至少在 `:444` 不匹配触发时发一个 `route.degraded` 事件,让静默语义降级变得可观测。

## DAG-4 · P1 · 并发节点 mutate 同一个共享 `dag` 对象

**锚点**:`run()` 在 `:1696` 持有单个 `dag` 对象,`:1866` 把**同一引用**传给每个并发节点:`await Promise.all(batch.map((node) => this.executeNode(dag, node, controller.signal)))`

每个 `executeNode` mutate 共享字段 —— `dag.state` 经 `assignAtPath:2625`、`dag.state_revision += 1`(`:2628`)、`dag.budget_usage.agent_runs += 1`(`:2648`)—— 并调 `this.saveDag(dag)`(22 个调用点)序列化**整份文档**。

**为什么错**:`runJsonStorageTransaction` 是同步 buffer-and-commit(`storage-backend.ts:173-186`),且在已处于事务内时显式降级为 passthrough(`:174`)。它**跨 `await` 不提供隔离**,所以保护不了并发 `executeNode` —— 事务在每个节点的边界提交,而兄弟节点还在飞行。两个近乎同时完成的节点各自从共享对象读到的值递增 `state_revision` 并各自写整份 DAG,第二次写入之所以包含第一次的改动,**仅因为它们 alias 同一个 JS 对象,而非任何并发控制**。

正确性依赖于"路径上永不深拷贝"—— 很脆,而 `state_revision` 已经因此不可靠。另注 `:1579` 和 `:1758` 的 `Object.assign(dag, persisted)` 是把新记录的字段**合并覆盖**到活跃共享对象上而非替换,`persisted` 里缺失的字段会保留陈旧值。

**修法**:收窄写入单元 —— 让 `executeNode` 返回其效果的描述,由单线程循环在 `Promise.all` resolve 后顺序应用并持久化。这让 `state_revision` 成为真正的单调计数器,并消除对 aliasing 的依赖。

## DAG-5 · P1 · `cancel()` 是进程内的

**锚点**:`:1650` 的 `this.controllers.get(input.dagId)?.abort(...)`;`controllers` 是 per-instance `Map`(`:1566`),`running`(`:1565`)和 `activeLeaseByDagId`(模块级,`:66`)同样

**为什么错**:可选链在本进程不是租约持有者时**静默 no-op**。DAG 记录经 `cancelAgentDagInternal:804` 翻成 `cancelled`,但真正的 owner 会继续执行,直到它下次在 `:1885` 重读持久状态 —— 而那**只发生在 `Promise.all` resolve 之后**,即每个飞行中节点都跑完。进行中的 LLM turn 和工具调用(含 `workspace_run_command`)会跑到完成。**取消是建议性的,延迟可达一个完整节点时长。** pause 同理(`:1666`)。

**修法**:在节点循环内轮询持久状态,或写一个 `cancel_requested` 标志由心跳(`:1710`,已按 TTL/3 运行)检查并转成本地 abort。后者同时修好跨进程情况。

**注意**:这条与 `UX-4`(对话轮次的取消同样是进程内的)是同一形状,建议一起设计。

## DAG-6 · P2 · DAG 级运行时预算不是 deadline,无法抢占

`max_runtime_seconds` 只在批次之间检查(`:1887`),对着 `budget_usage.runtime_seconds`,而后者在每个节点**完成后**才累加(`:3413`)。per-node 超时确实存在且有效(`:2665`,`setTimeout` → `nodeController.abort`),但用的是 `task.budget.max_runtime_seconds` —— 节点自己的上限,**从不是 DAG 的剩余时间**。剩 60s 的 DAG 会愉快地启动一个预算 3600s 的节点。没有 deadline 传播:DAG 和节点上都没有 `deadline_at`,也没有把有效超时推导成 `min(节点预算, DAG 剩余)`。

**修法**:启动时算出 DAG deadline,把 `min()` 传进 `:2665` 的 `setTimeout`。

## DAG-7 · P2 · `AgentDagRunner` 是 god object

3,447 行单类,`run()` 跨 `:1695-2026`(330 行),`executeNode` 跨 `:2542-3447`(约 900 行)。一个类同时拥有:调度、路由、条件求值、fanout 物化、重试/重做策略、human/workspace 门、循环预算、session 创建、prompt 构造(`:2788`)、输出解析、证据捕获、SSE 发射。`executeNode` 的控制节点分支(`:2581-2634`)是 `return runJsonStorageTransaction(() => {...})`,回调内还有一个 `return`,加上缩进异常的尾随 `});` —— 在一个 mutate 共享状态的块里,这是可读性隐患。

**超出美学的后果**:调度器**无法脱离 LLM turn handler 单测**。而 parity 测试(`runtime-agent-dag-parity.test.ts:36`)只比对两个**编译器**的静态拓扑 —— 节点 ID 集合、根、边元组 —— **从不实例化引擎**。所以没有任何测试隔离验证 ready 集合计算、join 求值,或 `DAG-1` 的空 frontier 路径。

**修法**:抽出一个纯函数 `computeFrontier(dag, routeEvents) → {ready, skipped, waiting}` 并直接测它。

## DAG-8 · P2 · resume 边界吞异常

`:1686` 和 `:2022` 都用 `void this.run(...).catch(() => {})`。resume 抛出的异常(`agent_dag_lease_fenced`、契约校验、`DAG-2` 的 `agent_dag_task_status_mismatch`)**无日志地消失**。supervisor 做得更好 —— 它走 `onError`(`agent-dag-supervisor.ts:72`)—— 但这两条路径绕过它。

**修法**:两处都走 `this.options.onError`。

## DAG-9 · 信息 · 看起来存在但实际不存在的能力

写进文档以免误用:

- **运行时环检测**(`DAG-1`)—— 只在 compile 路径存在。
- **补偿/回滚** —— 在 AgentDag 面**完全没有**。`RuntimeCompensationRecord` 属于正在退役的 legacy runtime,处理的是租约/worker 丢失,不是业务回滚。没有设计文档声称相反,所以这是范围决定而非缺陷 —— 但"补偿"在这里不是一项能力。
- **Subgraph** —— `subworkflow` 在 kind 联合里且被当作 agent work 处理(`:1118`),**没有子 DAG 引用和 I/O 映射**。只有 kind 名。嵌套是用 `parent_dag_id` 表达的。
- **DAG 级乐观并发** —— `revision` 只是事件幂等键,写入前**从不比较**。真正的 CAS 只存在于人工 state edit(`agent-dag-state-edit-store.ts:149-150, 205`,带 SHA-256 `before_digest`)。DAG 级安全**完全依赖租约**,而 `DAG-2` 表明租约可被绕过。

## DAG-10 · 信息 · 分层是干净的,两个引擎并存是有意迁移

**分层**:`proposal → compile → AgentDag` 是真正的接缝 —— `DagProposalRecord` 有完整类型族且只通过 `compiled_agent_dag_id` 引用 DAG,runner 几乎完全不感知 proposal(一处 grep 命中,`:2788` 的一个 prompt 字符串)。

**"long task" 根本不是 DAG 概念**:`LongTaskRuntimeState` 是生成的 OpenAPI schema 类型(`generated/control-plane.ts:8116`),只通过 `buildLongTaskRuntimeState(session, checkpoint)` 消费(`app.ts:3655` 及约 8 个调用点),session/checkpoint 作用域,**没有任何 DAG 参数**。`long_task` 在 runner 里出现 **0 次**。`docs/71-dag-long-task-closeout.md` 的命名暗示了代码里不存在的耦合。

**两个引擎**:`runtime/runtime-engine.ts` 是真实的第二个调度器,仍在 `app.ts:4464` 无条件构造并被 watchdog 扫描,但已被饿死 —— Run 创建返回 HTTP 410 除非 `MY_MATE_ENABLE_LEGACY_RUN_CREATION=1`(`app.ts:22258-22267`)。而 `desktop-runtime-guard.ts:3-6` 在该 flag 置位时**硬拒绝启动桌面控制面**,称其 "test-only"。`runtime-graph.ts` 不是引擎 —— 它是只读投影,过滤一个预先算好的 frontier(`:497-499`)且接受 legacy `RunPlanRecord` 类型,**渲染不了 AgentDag**。

这是**刻意迁移而非事故性重复**。但观察窗口仍开着,差异语义清单(join 边界、失败路由优先级)在 `docs/76:238` 仍列为未关闭的 P0。`orchestration-protocol.ts:892` 要求 `loop.concurrency !== 1` 才抛错 —— 受控循环在定义层被**契约性钉死**在 concurrency 1,不只是默认值。

---

# Provider 层(PRV)

## 先纠正一个判断

评审中途我 grep `conversation-provider.ts` 找 retry/backoff 无结果,倾向于"provider 调用可能完全没有重试"。**这是错的**。重试存在于独立文件 `provider-fetch.ts` 的 `providerFetchWithRetry`,默认 4 次尝试、指数退避。问题不是没有重试,而是重试的**行为方式有害**(`PRV-2`、`PRV-3`)。

## 两套 provider 栈:分工正当,建模重复

**分工是正当的**。`services/runtime-worker/src/provider-adapters/` 里**根本没有 HTTP 客户端** —— 全目录 grep `fetch(` 只有 `harness/claude-agent-sdk.ts:43, 64` 两处给子进程设 `ANTHROPIC_API_KEY`。`registry.ts:7-15` 返回的三个 session 类都继承 `BaseProviderSession`(`base-session.ts:17`),唯一职责是 `ingest(value: unknown) → HarnessEvidenceEvent[]`,把**子进程/ACP 事件流**归一化成证据。控制面那套是直连 HTTP 的对话客户端。**按关切划分是合理的。**

**不正当的是同一个厂商被建模两次且保真度不同,两边都不共享厂商描述符。** 具体见 `PRV-9`。

**另一个发现**:`services/control-plane/src` 和 `services/runtime-worker/src` 全树**没有任何 `luna` / `gpt-5.6-luna` 标识符**。它只存在于文档和场景命名里,**没有 luna 专属代码路径**。`docs/84` 应当被当作测试场景而非适配器来读。

## PRV-1 · P0 · 流中途的 provider `error` 事件被静默丢弃,截断回答报成干净的 `stop`

**锚点**:`conversation-provider.ts:2074-2124` 只处理 `message_start`、`content_block_start`/`delta`、`message_delta`;`:2209` 的 finish reason 强转;`completionContractForReply`(`:1656`,判定在 `:1743-1748`)

全文 grep `type === "error"`、`overloaded_error`、`message_stop` **零结果**。而 Anthropic 会在流中途发 `event: error`(过载、accept 后限流),OpenAI 兼容代理会发 `{"error": {...}}` 帧 —— **两者都作为无法识别的对象从 `readSseEvents` 穿过去**。然后流正常结束,`:2209` 把 `finishReason === "unknown"` 强转成 `"stop"`,完成契约看到无失败的终态 stop,返回 `status: "satisfied"`。

**为什么错**:一次飞行中的 provider 故障被洗成一次**成功但静默截断**的轮次。整套证据/完成契约机制,**恰好在它最该抓住的那一种情况下被击穿**。`providerFetchWithRetry` 也救不了 —— 响应头早就 200 了。

这是主题一在 Provider 层的表现,也是全文档我建议第二优先的一条(仅次于 `INF-1`/`UX-1` 的外部攻击面)。

**修法**:两个 SSE 处理器都要检测 `type === "error"` 或顶层 `error` 成员并抛出带错误码的异常;body 已产生 delta 后又得到 `unknown` finish reason,应判为 `incomplete` 而非 `stop`。

**验证**:构造一个先发若干 delta 再发 `event: error` 的假 SSE 流,断言轮次以 `incomplete`/失败结束而非 `satisfied`。

## PRV-2 · P0 · `Retry-After` 被 10 秒上限截断

**锚点**:`provider-fetch.ts:259-261` `await wait(Math.min(maxDelayMs, configuredDelay ?? exponentialDelay))`,`maxDelayMs` 默认 10_000(`:238`),`maxAttempts` 默认 4(`:236`)

provider 回 `Retry-After: 60`,客户端 10 秒后就重试,最多 4 次。

**为什么错**:这把"遵守限流"变成了"违反限流" —— 正是会升级成更长封禁的那个模式。`Retry-After` 是**服务端指令**,不该被客户端默认值盖掉。上限只应该约束**指数退避的兜底值**。

长任务专项独立发现了同一条(见 `LT` 的重试风暴描述),两边交叉印证。

**修法**:`Retry-After` 在远大得多的上限内被遵守(或作为不可重试的"稍后重试"带 deadline 上抛给调用方);`maxDelayMs` 只 clamp 指数兜底。

## PRV-3 · P0 · 退避无 jitter

**锚点**:`provider-fetch.ts:251` 和 `:260` 的 `baseDelayMs * (2 ** (attempt - 1))`,全文无随机化

所有撞上同一个 429/503 的并发轮次会在 250/500/1000ms **齐步重试**,对着一个已经降级的端点自我同步成 thundering herd。

**修法**:full jitter 或 equal jitter —— `random() * min(maxDelay, base * 2**n)`。

## PRV-4 · P1 · 上下文窗口是 per-connection 而非 per-model,默认 512K —— 这条让压缩机制彻底失效

**锚点**:`provider-connection-store.ts:33` `DEFAULT_PROVIDER_MAX_INPUT_TOKENS = 524_288`(上限 `1_048_576`,`:39`);connection 带 `models[]` 数组(`:54-60`)但**共享一个** `max_input_tokens`;`agent-runtime-store.ts:252` 把它当模型属性上报成 `context_window`;`agent-capability-resolver.ts:118-123` 据此门禁

**为什么错**:一个暴露 128K 模型的 kimi connection 和一个暴露 200K 模型的 Anthropic connection **都默认 512K**。所有派生预算都错:压缩阈值 = 524288 的 75% ≈ 393K(`conversation-provider.ts:829-831, 1445-1447`),所以对 128K 模型**压缩永远不会触发** —— 请求直接在 provider 侧硬失败成一个**不可重试的 400**。

另外 `normalizeTokenLimit`(`:43-52`)对非整数或越界值**静默回退到默认**而不是报错。

**修法**:引入 per-model 描述符 `{model, context_window, max_output}`,由 `resolveModel` 解析;connection 级值作为 override;非法输入拒绝而非静默默认。

**这条和 `PRV-5` 是一对:错误的尺寸模型让为它构建的压缩机制失效,从而让无界的工具结果路径变成承重结构。**

## PRV-5 · P1 · 工具结果在产生它的那一轮完全无界

**锚点**:`compactToolResultContent`(`:1311`)只在 >1024 估算 token 时启动,且只能从 `compactProviderRequestHistory`(`:1428`)进入,而后者在 `pressure < threshold` 时 `:1449` 早返回 null;单次 `workspace_read_text` 可返回 `MAX_TEXT_BYTES = 256 * 1024`(`conversation-tools.ts:669, 1000-1001`);每轮最多 16 个工具调用(`conversation-provider.ts:1935, 1986`)

**为什么错**:16 × 256KB 原样 append 进 `requestHistory`(`:2474`)并在下一轮整份发出。配合 `PRV-4` 那个 ~393K 的默认阈值,**没有任何东西会截断它**。这是现实中最可能的上下文爆炸路径,而且是**成本乘数** —— 同一份 payload 每轮都重发。

**修法**:在**摄入时**截断 —— 每个工具结果进入 `requestHistory` 前就限制其序列化尺寸,与聚合压力无关。

## PRV-6 · P1 · 一次 401/403 永久取消 connection 验证,并静默改道到别的厂商

**锚点**:`providerHttpFailure`(`:207-235`)在任何 401/403 上调 `recordProviderConnectionVerification(status: "failed")`(`:225-233`);`resolveConnection`(`:148-175`)之后拒绝它并在 `:172-174` 兜底到 `listProviderConnections("active").find(verified)` —— 按 `connection_id.localeCompare` 排序的第一个(`provider-connection-store.ts:163`)

**为什么错**:一次瞬时代理 401 或一把过期 key,作为**对话请求的副作用**把 connection 降级,然后把用户下一轮路由到一个字母序靠前的**任意** provider —— 成本、上下文窗口、行为全不同,**且用户看不到任何切换提示**。

更矛盾的是 `app.ts:8067` 把带已记录动作的 `HTTP 401` 归类为**瞬时可恢复**失败,和刚才那个把它变成永久的 store 变更**直接打架**。

**修法**:不要从对话路径 mutate 验证状态(或要求连续 N 次 401);最后兜底分支应**失败关闭**返回 `conversation_provider_unavailable`,而不是挑一个陌生 provider。

## PRV-7 · P1 · `assertSelectedModelUsed` 在全部工具副作用提交后才检查

**锚点**:`:2512` 调用它(工具循环退出后),检查本体在 `:188-197` 抛 `conversation_provider_model_mismatch`;而 `responseModel` 从第一个 `message_start` 就可得(`:2083`)

工作区写入、日程、DAG proposal **都已执行并落盘**,才因为第 1 轮就能检测到的路由不匹配失败整轮。成本和影响范围都白付。

**修法**:在第一个 `message_start` / 首个非流式响应上断言,进入工具循环**之前**。

## PRV-8 · P1 · token 记账估算与上报相加

**锚点**:`estimateTokens`(`:275-285`);`:2365` 每轮 `estimatedInputTokens += estimatedPressure`;`:2423` 仅在有上报时减掉当轮估算;`:2539` `input_tokens = reportedInputTokens + estimatedInputTokens`;`:2543-2545` 的 `input_token_accounting: "mixed"` 标记

**为什么错**:上报值是权威的、估算值是另一个单位,相加得到的数**两者都不是**。任何 provider 省略 usage 的轮次**永久污染总数** —— 而对 kimi 这是常态,因为 `include_usage` 在 `:2146` 被**故意抑制**。

**cache token 在这条路径上完全丢弃**(只读 `input_tokens`/`output_tokens`,`:2084, 2120`),而 runtime-worker 那条路径是捕获 `cache_read_tokens`/`cache_write_tokens`/`reasoning_tokens` 的(`provider-adapters/utils.ts:69-77`)—— 又一处同一关切两种保真度。

**对话路径完全不算成本**:`evaluation/pricing/estimator.ts` 只能从 evaluation 子树到达,且随附目录是**空的**(`evaluation/pricing/catalog.ts:20-24`,`catalog_version: "2026-07-10-empty"`,`entries: []`)。这印证了 `LT` 侧发现的 `cost_status` 硬编码 `"unavailable"`。

**修法**:上报与估算分字段保存、**永不相加**;捕获 cache/reasoning token;对所有 OpenAI 兼容端点请求 `include_usage`,缺失时标 `unavailable` 而非替换为估算。与 `LT-6` 是同一条,一起改。

## PRV-9 · P1 · 五张厂商表,加热路径分支

控制面热路径的厂商分支:
- `:2139-2141` `agent_runtime === "kimi"` 硬钳 `max_tokens` 到 8192,**覆盖 connection 配置的 `max_output_tokens`**
- `:2146` 对 kimi 抑制 `stream_options: include_usage`
- `:2154, 2265` `moonshotCompatible` 把厂商名穿进 schema 重写(`moonshotCompatibleSchema`,`:1572-1592`)

另有**四张独立厂商表**散在四个文件:
- `runtime-protocol.ts:223-235` —— 第二条独立 if/else 链,映射 connection 到环境变量(`MY_MATE_GLM_ANTHROPIC_BASE_URL`、`ANTHROPIC_BASE_URL`、`OPENAI_BASE_URL`、`KIMI_BASE_URL`)
- `provider-connection-store.ts:19-31` —— `CREDENTIAL_ENVS`、`DEFAULT_PROTOCOLS`
- `diagnostics/provider-probe.ts:96-160` —— 还硬编码了 `https://api.moonshot.cn` 默认值(`:145`)

**修法**:单一厂商描述符,两套栈共享。这条属批次 3,需要架构判断。

## PRV-10 · P1 · 工具参数校验是手写阶梯,追不上已声明的 schema

**锚点**:schema 声明为 JSON Schema 字面量(`conversation-tools.ts:167-640`,经 `getConversationToolDefinitions` `:652-657` 暴露)并发给两个厂商(`conversation-provider.ts:2065`、`:1599-1606`);校验是**无关的 200 行 if/else 链**(`conversation-tools.ts:1045-1253`),逐条**手工重新实现**每个 schema(例如 `dag_propose` 在 `:1210-1219` 把允许键列表重述成一个字符串数组)

只有第三方 capability 工具走真 schema 校验(`:1241-1250` → `getCapabilityRegistry().validateToolArguments`)。而 **Ajv 在本服务其他地方已经在用**(`validators.ts` / `validateProviderConnection`)。

**为什么错**:每个工具契约**两个真相来源**。模型被告知一套、被另一套评判;schema 里的 `maxLength`/`maxItems`/`enum` 约束服务端基本不强制。`:1104` 的错误文案("Schema keywords such as maxItems are not command arguments")本身就是这个漂移已经造成实际困惑的证据。

**修法**:用 Ajv 编译已声明的 `input_schema` 并据此校验;手写阶梯只保留 schema 表达不了的跨字段规则。

## PRV-11 · P1 · `llm_claude` planner 绕过整个 provider-connection 体系

**锚点**:`planner/llm-claude.ts:40-46` 直接 `new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })`;模型来自 `config.ts:413-414`(`MY_MATE_PLANNER_LLM_MODEL`,默认 `claude-haiku-4-5`)

第二条凭据和路由路径,忽略托管凭据、验证状态、workspace 作用域、`providerFetch` 的 Windows TLS 处理和 `providerFetchWithRetry`。**配置齐全的 workspace 也无法让 planner 用上。**

**修法**:planner 走与对话轮次相同的 connection 解析。

## PRV-12 · P1 · 死配置:`fallback_models` 与缺失的熔断器

`model_policy.fallback_models` 被规范化、持久化(`agent-runtime-store.ts:385, 530, 757`)、迁移时过滤(`provider-connection-lifecycle.ts:304`),**却从不在请求时读取** —— `resolveModel`(`conversation-provider.ts:177-186`)依次查选定模型、binding 快照、`default_model || models[0]`,**碰都不碰 `fallback_models`**。

熔断器确实存在,但**只给工具做了**(`capability-registry.ts:208-210, 561-569, 623-630`);provider 路径 grep `circuit` 零结果。

**为什么错**:死配置暗示了运行时并不具备的韧性。一个彻底挂掉的 provider 会被每次调用重试 4 次、每轮次重试、永远重试。

**修法**:要么在 `resolveModel`/`resolveConnection` 里真正实现 fallback,要么**删掉这个字段**;按连续传输/5xx 失败加 per-connection 熔断器。

## PRV-13 · P2 · 其他

- **`readSseEvents` 的 `JSON.parse` 无保护**(`:1248`)—— 代理返回的一个畸形 `data:` 帧会抛出整个轮次。纯注释 keepalive 是安全的(`:1242` 已过滤),但流中途的 HTML 错误页不是。改成跳过并计数。
- **planner LLM 超时不取消请求**:`planner/llm-claude.ts:237-253` 用 `setTimeout` 与 promise 竞速,**没有给 `client.messages.create` 传 `AbortSignal`**(`:322-331, 351-360`)。调用方走了之后请求仍在跑并计费。
- **planner LLM 数值配置无 NaN 守卫**:`config.ts:415-419` 的 `Number(process.env.MY_MATE_PLANNER_LLM_MAX_TOKENS || 1024)`,畸形值产出 `NaN` 并直接作为 `max_tokens` 发出(`llm-claude.ts:324`)。
- **`llm_claude.generateCandidatePlan` 永远抛异常**:`llm-claude.ts:678-682` 无条件抛,好让 registry 去 catch(`registry.ts:228-239`)。在一条必然路径上用异常做控制流;改成声明式能力标记(`supports: {candidatePlan: false}`)。
- **fallback 链跳过中间层**:`registry.ts:156-158` 总是回退到 `FALLBACK_PROVIDER_ID = "rule_based_v1"`(`provider.ts:38`),尽管 `llm_claude` 是**构建在 `local_semantic` 之上的**(`llm-claude.ts:663`)。失败的 `llm_claude` 因此降两级,丢掉本来正常工作的语义层。改成 per-provider 链。
- **模型可控文本未校验就进 workflow metadata**:`llm-claude.ts:536` 把 `tool.reasoning`(任意模型输出,无长度上限)存进 `draft_template.metadata`。按边 `label` 在 `:404-406` 的做法加上限。

## PRV-14 · 信息 · 提示注入评估:planner 反而是全项目最好的

**结构性遏制而非文本性遏制。** 不可信输入从 `buildUserPrompt`(`:170-180`,用户意图 + registry 模板行)和 `buildDagShapeUserPrompt`(`:107-144`,意图 + 节点 id/名)进入。遏制手段:`tool_choice: {type: "tool", name: ...}` **强制**工具调用(`:327, 356`),然后每个输出字段对服务端真相重新校验 —— 模板 id 对已发布集合(`:606-611`)、边对真实节点 id 并拒绝自环和 `node_end` 起源(`:380-418`)、无环性(`:420-445`)、到终点可达(`:447-470`)、评审门不可绕过(`:472-484`),最后 `validateRunRequestForTemplate`(`:539-549`)。

**被注入的意图无法凭空造模板、加节点或绕过人工评审门。**

唯一真实暴露:`options.orchestratorSystemPrompt` 被拼进 **system** prompt(`:94-103, 157-166`),经 agent metadata 从 `app.ts:2937` 到达。缓解措施是 `:101` 那句"上述图安全约束优先级更高" —— **一句指令,不是强制**,但上述结构性校验仍然限住了损害。建议明确标记为**管理员专属特权字段**。

**反差**:对话路径用的是弱得多的**文本防御** —— 附件包一层"当作数据不是指令"的前言(`:363`),memory/session-recall 类似(`:471-482`) —— 而它的不可信面**大得多**。这个强弱关系正好装反了。

---

# Proposal 生成(PRP)

**先说结论:生命周期是生产级的,智能和授权模型不是。**

状态机 `generate → review_ready → edit → confirm → compile → run`(含 supersede 和 reject)真实、持久、**服务端三个独立检查点强制**:`performSessionRun`(`app.ts:14654-14677`,409 `proposal_confirmation_required` / `proposal_not_compiled`)、`resolveAuthorizedAgentDag`(`app.ts:17069-17088`,覆盖 `/run` `/cancel` `/pause` `/resume` `/retry`,并反查裸 dag id 的归属 confirmed proposal)、`confirmSessionDagProposal` 自身。**不信任任何客户端标志。** legacy 绕过在 `app.ts:14814-14823` 是 env 门控的,客户端不可达。

confirm 时重校验很完整:staleness(`:21658-21676`)、planner-fallback 强制退回 `draft`(`:21687-21713`)、带历史的意图一致性重评(`:21720-21784`)、orchestrator 角色检查(`:21843-21849`)、编译期工具可用性(`orchestration-protocol.ts:1014-1021`)。assignment 编辑在非 `draft`/`review_ready` 上被正确拒绝(`:21555-21560`)。Route compare(`route-compare.ts:604+`)是真的结构化 diff。

**这是 human-in-the-loop 最难的部分,已经做完了。**

## PRP-1 · P0 · 默认 planner 完全无法切分中文(= `ZH-1`)

**锚点**:`planner/rule-based.ts:83` 的 `tokenize`:`value.toLowerCase().match(/[\p{L}\p{N}]+/gu)`;`scoreTemplate` 在 `:503` 按集合精确成员算 `matchedTerms`

`\p{L}` **匹配汉字**,所以整个无空格中文子句变成**一个** token。实测执行结果:

```
"help me refactor the auth module and add tests" → ["refactor","auth","module","add","tests"]
"帮我重构认证模块并补充测试"                    → ["帮我重构认证模块并补充测试"]
"重构认证模块"                                  → ["重构认证模块"]
"认证模块重构"                                  → ["认证模块重构"]
```

所以任何中文意图的 coverage 只能是 **1.0**(逐字节相同的字符串出现在模板文本里)或 **0.0**。最后两个语义完全相同的输入**共享零 token**。

**为什么错**:这个就是 `FALLBACK_PROVIDER_ID`(`planner/provider.ts:38`)和 `readEnvProviderId` 的默认(`planner/registry.ts:126-129`),而 `MY_MATE_PLANNER_PROVIDER` 在 `services/` 里**除测试外没有任何地方设置** —— **中文用户默认拿到的是一个在零信号上打分的 planner**。

**与记忆冲突**:项目记忆记载「只剩 ZH tokenizer 清理」。这个清理**没有落地**,而且它不是清理,是默认路径的核心能力缺失。本文档发布后应更新那条记忆。

**修法**:`tokenize` 里对 CJK 切分成**字符 bigram**,或把 `local_semantic_v1` 注册为 fallback。

**验证**:断言 `tokenize("认证模块重构")` 与 `tokenize("重构认证模块")` 有非零交集。

## PRP-2 · P0 · 无法识别的意图静默产出貌似合理的垃圾计划

**锚点**:`isConfidentAutomaticTemplateMatch`(`rule-based.ts:1477-1491`,要求 `coverage >= 0.35`)不满足时,`generateDagDraftImpl` 落到 `buildRegistryRecommendations`(`:1574`);内部 `relevantProfiles` 过滤非零分(`:812-819`),但 `:821-826` 在无相关项时**回退到 `selectionPool = scoredProfiles`** —— **全部**健康 agent;`semanticSelections` 取 `.slice(0, maxAgentNodes)`(`:859-862`)

所有分都是 0,排序纯粹是 `agent_id.localeCompare` 的 tie-break(`:804-809`)。

产出却被打上**完整置信标签**:`name: "${intent} Workflow"`、`description: "Execution plan for: ${intent}"`(`:1296-1297`)、`planner_dag_shape: "parallel"`(`:1311`)。而 `validateRunRequestForTemplate`(`:1355`)检查 registry 绑定、必需输入、frontier、终端节点 —— **没有一项能检测语义不相关**。于是 `passed: true`,proposal 到达 `review_ready`(`app.ts:14169`)。

**用户看到的是一个由字母序靠前的 agent 拼成的自信计划。**

`:863-865` 的注释说显式角色"绝不能静默替换成不相关但健康的 Agent",但那个保护只在 `requiredRoles.length > 0`(即命中了 `EXPLICIT_AGENT_ROLES` 里的关键词)时生效。**零信号这条路没有守卫。**

**修法**:全候选分为 0 时传播一个 `no_intent_signal` 校验细节,**强制 `status: "draft"`** 并要求用户指派。

**这条属于主题一,且修法涉及"什么算失败"的语义判断,建议不要外包。**

## PRP-3 · P0 · `confirmed_by` 由客户端提供,审批审计链可伪造

**锚点**:`app.ts:22013-22015` 从 `req.body.confirmed_by` 读审批人,默认字面量 `"user"`;写入持久记录(`:21898`)和编译后 DAG 的 `_control.confirmation` 块(`:21821-21829`,`status: "approved"`);`requestActor` helper 存在于 `app.ts:327` 且优先用已认证 principal,**但 confirm/reject 路由没用它**

叠加:`request-security.ts:209-211` 把 `/sessions` 和 `/planner` 下**所有东西**映射到单一权限 `mission.edit`。**没有独立的审批能力**(对比 `/approvals` → `gate.resolve`,`:198-200`)。**能编辑 proposal 的人就能批准,并且能把审批归属到别人名下。**

**修法**:`confirmed_by` 只从已认证 principal 推导;新增独立于 `mission.edit` 的 `proposal.approve` 权限。

## PRP-4 · P0 · `/api/internal/*` 绕过认证、权限、审计

见 `INF-1` 第 3 点。此处重复列出是因为它同时是 proposal/change-set 面的问题:`POST /api/internal/desktop/workspace-change-sets/:changeSetId/apply`(`app.ts:23241`)执行真实文件系统改动且完全在中间件链之外。

## PRP-5 · P1 · `detectDomains` 用裸子串匹配,产生虚假域命中

**锚点**:`planner/local-semantic.ts:181` 的 `haystack.includes(cue)`,**无词边界**;短 cue 见 `:48, 60, 88, 97`(`pr`、`api`、`test`、`unit`、`fix`、`lead`、`gate`、`crm`)

实测执行结果:
```
"Please approve the budget for Q3"          → [coding, review]   (cue "pr" 命中 "approve")
"Find the capital of Portugal"              → [coding]           (cue "api" 命中 "capital")
"What is the latest news on interest rates" → [coding]           (cue "test" 命中 "interest")
"Plan a surprise birthday party"            → [coding]           (cue "pr" 命中 "surprise")
"Compile a guest list for the wedding"      → [coding]           (cue "compile")
```

虚假 `coding` 命中喂给 `domainOverlap` → `blendScores`(0.3 权重,`:295-296`),把一个 coding 模板重排到非 coding 请求的首位。只有声明了 `metadata.domain` 的模板受保护(`:563-565`)。

**修法**:ASCII cue 要求 `\b` 词边界;`includes` 只保留给 CJK cue。

## PRP-6 · P1 · `approval_required` 被计算但从不强制,且客户端可设为 false

`orchestration-policy.ts:210-215` 推导 `approvalRequired`,`createOrchestrationDecision`(`orchestration-protocol.ts:525`)存 `approval_required: input.approvalRequired !== false`。整个服务里**唯一的非写读取**是 `app.ts:13963`,而它只是**原样透传客户端 body 值**。全库不存在任何 `if (...approval_required)` 门。**这个字段是装饰性的。**

同样 `risk_level` 默认 `"medium"`(`orchestration-protocol.ts:524`),唯一的规划后重算(`app.ts:14152`)只在有校验警告时把 `low` 升到 `medium`。**没有任何东西据它分支。**

## PRP-7 · P1 · 模板来源的 proposal 默认跳过能力门禁

**锚点**:`app.ts:21791-21792`
```ts
const capabilityEnforced = currentProposal.dag_definition?.source.kind !== "template" ||
  currentProposal.metadata.agent_capability_enforcement === "strict";
```
模板派生的 proposal **绕过** `agent_capability_gap` 409,除非 metadata 显式 opt-in。一个引用了已删除 agent 或 skill 的已发布模板可以 confirm 并 compile。而创建时的能力缺口**只是一个警告字符串**(`dag-proposal-store.ts:184-188`),所以更早也没有拦截。

## PRP-8 · P1 · Proposal 内容从不哈希或版本钉住,编辑就地覆盖

**锚点**:`saveDagProposal`(`dag-proposal-store.ts:129-134`)写 per-proposal 的固定路径

有一个扁平的 `protocol_version: 1`(`:49, 191`)和 supersede 链(`:65-72`),但**没有对 `dag_definition` 的内容摘要**,也没有 proposal 自身内容的修订历史。`dag_definition.revision` 在 assignment 编辑时递增(`app.ts:21566`)但**先前定义被丢弃**。

**没有任何东西把"被 confirm 的内容"绑定到"被 review 的内容"** —— 评审与确认之间存在 TOCTOU 窗口。

**相邻功能已有这个模式**:DAG state-edit 有 `before_digest`/`after_digest`(`app.ts:17226`)。**模式可用,只是没用上。**

## PRP-9 · P1 · `EXPLICIT_AGENT_ROLES` 是 12 条手维护正则,只覆盖软件交付

**锚点**:`rule-based.ts:663-730`

此表之外的任何领域(法务、财务、数据迁移、客服)产出 `requiredRoles = []`,直接落进 `PRP-2` 的零信号路径。`buildDraftFromRegistry` 还**硬编码了软件交付拓扑**(`:1227-1272`):固定的 architecture → frontend/implementation → test → documentation → review 链。

这是主题三在 proposal 层的表现。

## PRP-10 · P1 · 一句"ok"即 confirm 并执行

**锚点**:`conversation-intent-router.ts:145` 把 `ok`、`okay`、`yes`、`好`、`可以`、`继续`、`go ahead`、`proceed` 当作接受信号;有 `review_ready` proposal 时 `:172-174` 路由到 `ask_confirm`;`app.ts:7249` 调 `confirmSessionDagProposal({ start: true })`,`confirmedBy: session.created_by || "user"`

结构校验仍然运行,但**人工批准这个动作是从一条单词消息推断出来的**,而不是针对特定 proposal id 的显式批准操作。**结合 `PRP-3`,审计记录里会出现用户可能从未有意给出的批准。**

## PRP-11 · P2 · 其他

- **审批时不显示成本或 token 预估。** `buildComparableRisks`(`route-compare.ts:333-355`)纯粹从校验警告字符串推导"风险"。成本估算只存在于事后(`agent-dag-runner.ts:1124+` 的实际值,`:1290` 的 `max_cost_usd` 强制)。**用户在没有任何花费预测的情况下批准一个多 agent DAG。**
- **无环性只检查 `depends_on`,从不检查 `edges`。** `validateDagDefinition`(`orchestration-protocol.ts:900-911`)DFS 走 `node.depends_on`;`edges` 只得到唯一性、端点存在、自环检查(`:862-868`)。在 `app.ts` 的 planner 路径上这是安全的,因为 `normalizeDagDefinition` 从入边推导 `depends_on`(`:791-793, 820`);但 `conversation-tools.ts:1931` **直接采信模型输出的 `depends_on` 而不与独立的 `edges` 交叉校验**。边成环的图可以从这条路存进去。另外 `topologicalNodes`(`:913-928`)**没有环检查**,重访时静默返回 —— 只因为校验器先跑过才安全。LLM 路径有自己更强的 Kahn 检查(`llm-claude.ts:420-445`)加到终点可达(`:447`)和评审门不可绕过(`:472-484`)断言 —— **这些保护在两个非 LLM provider 上都不存在**。与 `DAG-1` 是同一族缺陷。
- **LLM planner 不设 `temperature`**(`llm-claude.ts:322-331, 351-359`),所以走 API 默认值,**同输入跨调用产出不同 DAG 形状**。无 seed、无响应缓存。其他地方的非确定性仅限 id 和时间戳(`orchestration-protocol.ts:659, 798, 517`;`utils.ts:100-103` 的 proposal id 用 `Math.random()`)—— 那些改变字节但不改变计划形状。注意 `conversation-tools.ts:1910` 从幂等键**确定性派生** `definition_id`,而 `app.ts` 路径用 `randomUUID()`,**两个入口的可复现性特征不同**。
- **`reject` 无状态检查。** `app.ts:22044` 从**任意**状态设为 `rejected`,所以一个 `confirmed` 的 proposal 可被翻成 `rejected` 而**其编译出的 DAG 仍可运行**(run 门禁看的是 `getConfirmedProposalForAgentDag`,`dag-proposal-store.ts:336-343`)。反过来 `confirm` 接受 `confirmed` 作为输入状态(`app.ts:21677`),**可重复 confirm**。
- **`dag-definition.schema.json` 载入 Ajv 但从未编译使用。** 在 `schema-loader.ts:40` 注册且文件存在,但 `validators.ts` 不导出它的校验器(只有 `agent-dag.schema.json`,`:35-37`)。`orchestration-decision.schema.json` 同样(`schema-loader.ts:39`)。**规范的 planner 产物只靠手写命令式检查**;编译后的 `AgentDag` 有 schema 校验(`agent-orchestration-store.ts:128`),**上游 proposal 没有**。另外**没有 OpenAPI 请求/响应校验中间件** —— `openapi/control-plane.openapi.yaml` 只用于代码生成和文档。

## PRP-12 · 信息 · 扎实的部分

`workspace-change-set.ts` 的安全性是**基于完整性**做的,很扎实:密钥路径拒绝表(`:171-184`)、符号链接穿越拒绝(`:533`)、乐观并发哈希校验(沙箱在评审后变动就 `WORKSPACE_CONFLICT`/`SANDBOX_CHANGED`,`:798-817`)、备份/journal 回滚(`:819-851`)。

Planner 排序是**确定性的** —— 每个 sort 都有显式 tie-break,没有 `Math.random()` 或影响计划形状的无序 map 迭代。

---

# 必须保留的设计(修复时不要动)

这一节请务必让任何执行修复的一方先读。以下每一处都比多数生产项目更细致,**很容易被自动化当成冗余、不一致或"可以简化"的地方清理掉**。误删任何一条,都是用一个真实缺陷换掉一个已解决的难题。

| 位置 | 是什么 | 为什么不要动 |
| --- | --- | --- |
| `conversation-provider.ts:1142-1229` `fetchProviderResponse` | 首字节超时 + body chunk 重放。`fetch()` 在响应头到达就 resolve,这段保持首响应 deadline 活跃直到真正收到 body chunk,再把已读的第一块重新拼回一个新 ReadableStream | 解决了多数代码库根本没注意到的问题(空 SSE 流让 UI 等 30 分钟)。看起来"绕",实际每一步都必要 |
| `provider-fetch.ts:117-176` | Windows TLS 信任库恢复 | 平台特定,注释解释了 why |
| `provider-fetch.ts:226-230` | `providerFetchWithRetry` 的"副作用后不重放"不变量 | 这是**正确**的幂等性思路。修 `PRV-2`/`PRV-3` 时只改延迟计算,**不要放宽这个不变量** |
| `live-endurance-evidence.ts:113-128, 136-177` | 拒绝让 `estimated_capacity_tokens` 变成 `reported_acceptance: passed`;synthetic 模式强制 `not_applicable` | 被自己看板坑过的工程师才会写的守卫。`LT-真实性` 那一节的修法是**改文档,不是改这里** |
| `conversation-provider.ts:1485` | 压缩在收益 < 10% 且压力 < 95% 时放弃 | 反抖动守卫。看起来像"提前 return 可以删",实际防的是压缩循环 |
| `packages/shared-types/src/domain-lifecycle.ts` | 声明式生命周期定义 + `defineLifecycle` 启动时自校验 + 显式 `{recovery: true}` opt-in | 全项目设计最好的一层。所有状态机改动都应**通过**它而不是绕过它 |
| `agent-dag-lease-store.ts:51-71, 107` | O_EXCL 租约 + 单调 fencing token | DAG 崩溃恢复的基础。修 `DAG-2` 是**扩大** fence 的使用范围,不是替换机制 |
| `agent-dag-runner.ts:325` | 防止被拒的 reviewer 通过模型自撰的 `outcome: success` 逃逸 | 刻意的守卫,不是冗余判断 |
| `agent-orchestration-store.ts:355` | node 状态与 AgentTask 状态的跨记录不变量 | 这个不变量本身是**对的**。`DAG-2` 的问题是无 fence 写入把它弄脏,**不要为了绕过异常而删掉这个检查** |
| `planner/llm-claude.ts:380-484, 539-549` | 结构性输出校验:模板 id、边、无环、到终点可达、评审门不可绕过 | 全项目最好的提示注入防御。`PRP-11` 提到两个非 LLM provider 缺这些 —— 修法是**给它们加上**,不是削弱这里 |
| `conversation-coding-workspace.ts:171-184, 533, 798-817, 819-851` | change-set 的密钥路径拒绝表、符号链接穿越拒绝、乐观并发哈希、备份/journal 回滚 | 基于完整性的安全模型,扎实 |
| `apps/desktop/electron/main.cjs:1445-1450` | `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、`webSecurity: true`、`allowRunningInsecureContent: false` | 全部窗口都正确加固,全库无一处不安全取值。`UX-1`/`UX-2` 是在这个基础上**补**原生对话框和 CSP |
| `apps/desktop/src/studio-credential-vault.cjs` | `safeStorage` 且显式拒绝 Linux `basic_text` 回退 | 比多数出货应用做得好。`INF-2` 的修法应**复用**这个模式 |
| `assertPublicBrowserUrl`(browser capability) | 会做 DNS 解析的 SSRF 守卫 | 完整,不要简化 |
| `apps/studio/src/app.js:1914` `escapeHtml` + `renderMarkdown` 的 DOMPurify 配置 | 正确实现且被用了 **1190 处**;markdown 走限制性 `FORBID_TAGS`/`FORBID_ATTR` 白名单 | XSS 卫生扎实。`UX-2` 是加 CSP 作为**第二道**防线,不是替换这个 |
| `apps/studio/src/app.js:23498-25447` | 事件全委托、模块作用域一次性绑定 | 这是为什么全量重渲染不泄漏监听器。`UX-5` 改焦点恢复时不要动委托结构 |
| `apps/studio/src/app.js:22569` | 重渲染时保留滚动位置 | `UX-5` 是在**它旁边**加焦点保留 |
| `conversation-event-store.ts:307-341` | 事件 gap 与保留策略信号 | 比消费它的 UI 工程质量更高。`UX-3` 的修法应**利用**它已有的分页能力 |
| `task-checkpoint-store.ts:264` | `transitions` 封顶 50 | 有界是对的。`LT-8` 说的是 `operation_ledger` 和 `path_claims` **缺少**同样的界 |
| `storage-backend.ts:148-163` | temp + rename 原子写,含 Windows `EACCES`/`EBUSY`/`EPERM` 重试 | 平台细节,注释解释了 why |
| `desktop-runtime-guard.ts:3-6` | `MY_MATE_ENABLE_LEGACY_RUN_CREATION` 置位时硬拒绝启动桌面控制面 | 显式启动守卫,把 legacy 路径挡在生产之外 |
| `agent-dag-runner.ts` 的有界循环护栏(`:1287-1298`) | 迭代/token/成本/运行时上限 + 无进展 + 重复工具调用熔断 | 比典型实现完整得多 |
| `apps/cli/src/` 整体结构 | 一命令一文件,最大 296 行 | `INF-5` 拆巨石时的**目标形态参考** |

另外两个统计值得记录,说明代码卫生水平:全库 **TODO/FIXME/HACK 为 0**,**真正空的 catch 块为 0**(361 处 catch 全部至少有注释或处理)。修复时请维持这个标准。

---

# 成熟度评分

| 维度 | 评级 | 说明 |
| --- | --- | --- |
| DAG 控制流 | **后期 beta** | join/条件边/重试/有界循环/崩溃恢复都是真的。图**校验**是缺口 |
| DAG 图完整性 | **alpha** | 运行时无环检测,fence 可绕过 |
| 长任务持久化 | **可用(单节点)** | 扛重启、原子写、journal 恢复、启动时 `in_progress → resumable`。扛不了两个进程 |
| 长任务"长"的部分 | **原型+** | 预算是报表不是控制;续跑是栈递归;一个入口无并发控制;两处二次复杂度 |
| Proposal 生命周期 | **生产级** | 三个独立服务端检查点,不信任客户端。human-in-the-loop 最难的部分做完了 |
| Proposal 智能 | **弱** | 默认 planner 对中文零信号;12 条手维护角色正则;零信号产出被标成通过 |
| Proposal 授权完整性 | **弱** | 状态门强制了,门后面的人没强制 |
| Provider 抽象 | **分工正当,建模重复** | 五张厂商表;两套栈保真度不同 |
| Provider 失败模型 | **有洞** | HTTP 200 之后到达的失败没有被建模 |
| Provider 韧性配置 | **部分是死的** | `fallback_models` 从不读取;无 provider 熔断器 |
| 前端架构 | **不成熟** | 25k 行单文件 + 60 个可变全局 + 548 处全量渲染调用点 |
| 桌面安全基线 | **好** | 窗口加固、safeStorage、SSRF 守卫、无 `shell: true`、有界重启退避 |
| 桌面信任边界 | **有洞** | 同意对话框由被约束方自己作答;特权页无 CSP |
| 无障碍 | **弱** | 流式输出对屏幕阅读器静默;163 个 input 对 1 个 label;`aria-invalid` 为 0 |
| i18n | **有目录但被绕过** | 完整双语目录被硬编码 locale 参数击败 |
| 测试 | **量足,有盲区** | 180 个测试文件;但 4 个 Studio 测试从未执行,调度器无法脱离 LLM 单测 |
| 文档 | **量过剩,已漂移** | 108 篇/29.5k 行;多处自相矛盾;README 定位与实际重心不符 |

## 一句话总评

这个项目**在难的地方做对了,在容易的地方留了洞**。持久化、租约与 fencing、生命周期状态机、崩溃恢复、结构性提示注入防御、Windows 平台细节 —— 这些是多数项目做不到或做不完的,这里都是真的。而失败建模、授权边界、中文分词、手维护清单这些相对便宜的部分,反而是当前风险最集中的地方。

团队的自我评估**准确且不留情**:`docs/98` 给"我现在该做什么"打 2/5,把长任务体验评为**未通过**,并拒绝让绿色测试替代真实验收。他们自己的 P0 清单与本评审发现的高度重合。**这是好信号** —— 债是知情积累的,不是失控。

唯一我认为团队自己**低估**了的两块:一是无障碍被列为 P2(而它是廉价、局部的修改,且一个 agent 产品的主输出面不可闻属于正确性问题);二是桌面信任边界(`UX-1`)在全部文档里**完全没有出现** —— 而整个产品前提就是"用户批准 agent 能对自己机器做什么"。

---

# 执行清单(可直接勾选)

## 批次 0(阻塞其他所有批次)
- [ ] `INF-4` 验证脚本改 glob(**必须最先做**,否则后续 CI 结果不可信)
- [ ] `INF-1` 两处 `listen` 绑 `127.0.0.1` + `/internal/` 加内部密钥 + dev 身份需显式开关 ← **改前与我确认部署预期**

## 批次 1(彼此无文件冲突,可并行)
- [ ] `LT-7` 幂等键只在 succeeded 时短路(**一行,收益最高**)
- [ ] `UX-1` → `UX-2` 原生同意对话框 + CSP(同文件,串行)
- [ ] `PRV-2` + `PRV-3` `Retry-After` 上限 + jitter(同文件,一起改)
- [ ] `ZH-1`/`PRP-1` → `PRP-2` planner 中文分词 + 零信号 fail-closed(同文件,串行)
- [ ] `PRP-5` 域名 cue 加词边界
- [ ] 先写失败测试:`DAG-1` 环 → `DAG-2` fence(同文件,串行)
- [ ] `UX-11` locale 变成真参数
- [ ] `UX-6` 完成播报 + label 关联 + `aria-invalid`
- [ ] `PRV-11` planner 走统一 connection 解析
- [ ] `PRV-12` 决定 `fallback_models`:实现或删除
- [ ] `PRV-13` 五条小修(SSE parse 保护、AbortSignal、NaN 守卫、声明式能力、fallback 链、metadata 长度)
- [ ] `PRP-11` 五条小修(temperature、reject 状态检查、edges 环检查、schema 接线、成本预估)

## 批次 2(`app.ts` 队列,串行)
- [ ] `LT-1` HTTP 路径加租约
- [ ] `LT-3` 预算在循环内强制(传 deadline + 剩余配额)
- [ ] `PRP-3` `confirmed_by` 从 principal 推导 + 独立审批权限
- [ ] `PRP-10` 显式批准动作,不从单词推断
- [ ] `LT-2` 递归改循环
- [ ] `LT-10` checkpoint + session 写入包进事务
- [ ] `LT-9` 每次 resume 写新 checkpoint 并串链
- [ ] `LT-5` 累计计数器增量维护
- [ ] `LT-13` 恢复加并发上限 + 走 normalize + 遍历全部非终态记录
- [ ] `LT-4` 单调时钟 + 排序改 `(version, updated_at)`

## 批次 2(`conversation-provider.ts` 队列,串行)
- [ ] `PRV-1` 流中途 error 检测 + `unknown` 不再强转 `stop`
- [ ] `PRV-4` per-model 上下文描述符
- [ ] `PRV-5` 工具结果摄入时截断
- [ ] `ZH-2` `estimateTokens` 校准 + 优先用上报值
- [ ] `PRV-8`/`LT-6` 上报与估算分字段,永不相加
- [ ] `PRV-6` 401 不再永久降级 + 兜底失败关闭
- [ ] `PRV-7` 模型断言提前到首个 `message_start`
- [ ] 先写失败测试:`LT-11` 压缩中途存 session 竞争

## 批次 2(`agent-dag-runner.ts` 队列,串行)
- [ ] `DAG-3` fanout 物化 edges(或至少发 `route.degraded`)
- [ ] `DAG-4` 收窄写入单元,效果顺序应用
- [ ] `DAG-5` cancel 跨进程生效(与 `UX-4` 一起设计)
- [ ] `DAG-6` DAG deadline 传播进 per-node 超时
- [ ] `DAG-8` resume 异常走 `onError`

## 批次 2(`apps/studio/src/app.js` 队列,串行)
- [ ] `UX-3` 加载更早消息 + 真实计数
- [ ] `UX-4` 对话取消的 HTTP 路由(服务端)+ UI 接线
- [ ] `UX-5` 焦点保留 + DAG 轮询改作用域渲染
- [ ] `UX-7` 收敛 proposal 的单一真相
- [ ] `UX-8` 快照 signature 收窄

## 批次 3(人工主导)
- [ ] `INF-5` 按路由族增量抽取 `app.ts`(先抽 `/internal/`、planner、proposal)
- [ ] `DAG-7` 抽出纯函数 `computeFrontier` 并直接测
- [ ] `PRV-9` 单一厂商描述符
- [ ] `PRV-10` Ajv 替换手写校验阶梯
- [ ] `UX-5` `app.js` 继续按 `*-model.js` 模式外移
- [ ] `INF-8` 文档归档 + 修正矛盾(恢复次数 3→8、README 定位、`docs/15` 过期横幅、`docs/70` fixture 标注)
- [ ] `INF-2` 桌面走 safeStorage,服务端要求显式主密钥
- [ ] `INF-6` DAG/agent-run 事件改 pub/sub
- [ ] `INF-7` 把单进程单写者架构写进文档
- [ ] `INF-9` `.gitignore` 改整目录忽略 + 清理 `tmp-*.log`
- [ ] 先写失败测试:`INF-3` journal 恢复覆盖新数据
- [ ] 更新项目记忆:ZH tokenizer 未完成(与现有记忆冲突)

---

*本文档基于 2026-08-09 工作区快照。行号会随未提交改动漂移 —— 定位一律用锚点符号 grep。*

