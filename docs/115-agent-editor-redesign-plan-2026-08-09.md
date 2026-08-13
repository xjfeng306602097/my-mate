# Agent 编辑器重构方案(交付 GPT 执行)

生成日期:2026-08-09
范围:`apps/studio/src/app.js` 的 Agent 编辑器 + 相关后端字段清理
基线:工作区状态,HEAD = `dd8d1b8`

---

## 问题陈述

创建一个 Agent 需要面对 **36 个字段 / 7 个区块**。评审发现问题不是"字段多",而是三类具体缺陷:

1. **5 个字段是死配置** —— 后端只做规范化存储,运行时零读取。其中 3 个的 UI 说明文字明确承诺了不会发生的行为。
2. **Skill 勾选在默认配置下完全无效** —— `locked_skills` 只在 `dynamic_activation === false` 时生效,而后者默认为 `true`。用户做的 20 个决策不产生任何运行时影响,且 UI 文案暗示的语义与实际相反。
3. **workspace deny glob 呈现误导** —— 字段真实生效,但系统底线值被显示在可编辑输入框里,用户删掉后底线依然生效。

另外 runner 从 `AgentBindingSnapshot` 里**只读 7 个字段**(`agent_name` / `model` / `provider_id` / `agent_id` / `provider_connection_id` / `agent_version` / `agent_role`),其余 29 个字段在别处消费或不消费 —— 这是判断字段该不该暴露的重要依据。

**核心判断:UI 是数据模型的镜像,不是任务流程的镜像。** 后端每加一个字段前端就加一个输入框,单次改动都合理,累积成 36 个字段。

---

## 必读约束

1. **行号会漂移。** 工作区有 2.7 万行未提交改动。定位一律用**锚点符号名**grep(函数名 / 常量名 / `data-field` 值),不要直接跳行号。

2. **`apps/studio/src/app.js` 是 25,466 行单文件,`render()` 从 548 处调用。** 改动必须局部化。**不要触碰事件委托结构**(模块作用域一次性绑定,这是为什么全量重渲染不泄漏监听器)。

3. **不要改后端字段的存储契约。** 阶段 1 只删 UI 入口,保留后端字段读写与迁移,这样已发布的 Agent 版本不受影响(`AgentVersionRecord` 是不可变版本记录)。

4. **每阶段完成后必须跑**:
   ```
   npm --prefix apps/studio run check                 # 含 37 个测试文件
   npm --prefix services/control-plane run check      # typecheck
   npm --prefix services/control-plane test           # 105 个测试文件
   npm --prefix apps/desktop run check                # 73 个测试
   ```
   基线是**全绿**。任何新增失败必须在交付前解决,不要标记为「已知问题」。

5. **不要修改 `docs/` 下的验收数字或证据文件。**

---

## 阶段 1 — 删除死配置字段(优先,纯删除)

这一步最紧急:这些字段在向用户撒谎。

### 1.1 确认为死配置的 5 个字段

| 字段 | UI 位置 | 后端唯一出现处 | 证据 |
|---|---|---|---|
| `routingPreference` | Advanced routing → Preference 下拉 | `agent-runtime-store.ts` 规范化 | 无运行时读取点 |
| `allowModelEscalation` | Advanced routing → Model escalation 开关 | `agent-runtime-store.ts` 规范化 | 无运行时读取点。UI 文案承诺 "Reviewer failure may promote a later attempt" —— **不会发生** |
| `allowDelegation` | Capabilities → Sub Agent delegation 开关 | `agent-runtime-store.ts` 规范化 | 无运行时读取点。UI 文案承诺 "May delegate within the DAG depth and budget" —— **不生效** |
| `fallbackModels` | Advanced routing → Fallback models 输入 | `agent-runtime-store.ts` + `provider-connection-lifecycle.ts` 迁移过滤 | `resolveModel`(`conversation-provider.ts`)**从不读取** |
| `deniedTools` | Workspace & limits → Denied tools 输入 | `run-plan-compiler.ts:113` | **唯一消费点在 legacy Run 路径**,两个 `createRunAndPersist` 入口都被 `MY_MATE_ENABLE_LEGACY_RUN_CREATION` 门控,且 `desktop-runtime-guard.ts` 在该 flag 置位时硬拒启动桌面控制面。AgentDag 路径不生效 |

**注意 `agent-runtime-v2.test.ts:595-613` 覆盖了前 4 个字段**,但它断言的是「值能往返存进 snapshot」,**不是「值改变行为」**。这是持久化契约测试,不是行为测试 —— 正是这种绿测试让死字段看起来活着。**保留该测试不动**(阶段 1 不改后端契约)。

### 1.2 具体改动

**只删 UI 入口,保留后端字段。**

在 `apps/studio/src/app.js`:

1. 从 Agent 编辑器渲染中移除这 5 个字段的 `<label>` / `<input>` / `<select>`。锚点:
   - `data-field="agentDefinition.routingPreference"`
   - `data-field="agentDefinition.allowModelEscalation"`
   - `data-field="agentDefinition.allowDelegation"`
   - `data-field="agentDefinition.fallbackModels"`
   - `data-field="agentDefinition.deniedTools"`

2. `Advanced routing` 的 `<details>` 在移除 3 个字段后**变空,整块删除**。

3. **保留 draft 状态字段和提交逻辑**(约 `:452`、`:468-470`、`:502`、`:8450`、`:8478`),让它们继续提交**从已有 Agent 版本读到的原值**(编辑时)或后端默认值(新建时)。这样:
   - 已发布 Agent 的这些值不被意外改写
   - 后端契约与测试不变
   - 未来若真要实现这些能力,恢复 UI 即可

4. `Capabilities` 区块的 `agent-toggle-grid` 在移除 `allowDelegation` 后只剩 `dynamicSkillActivation` —— 这个开关会在阶段 2 被合并掉,阶段 1 先保留。

### 1.3 顺带修 UI 文案的虚假承诺

搜索并修正这些说明文字(它们描述的行为不存在):
- "Reviewer failure may promote a later attempt"
- "May delegate within the DAG depth and budget"

随字段一并删除即可,不要改成"暂未实现"之类的措辞留在界面上。

### 1.4 验收

- 4 条验证命令全绿。
- 编辑一个已存在 Agent 并保存,确认这 5 个字段的持久化值**未变**(可用 `services/control-plane/data/agent-versions/` 下的 JSON 比对,但**不要提交那些运行时 JSON**)。
- 新建 Agent 能成功发布。

---

## 阶段 2 — Skill 区块合并为三选一(核心体验修复)

### 2.1 问题的准确描述

后端语义(`services/control-plane/src/skill-capabilities.ts` 的 `assertSkillAllowedByAgentPolicy`):

```js
if (policy.denied_skills.has(skillId)) throw ... // deny 总是生效
if (!policy.dynamic_activation && !policy.locked_skills.has(skillId)) {
  throw ... "not a locked Skill and the bound Agent disables dynamic Skill activation"
}
```

`dynamic_activation` 默认 `true`(同文件 `normalizeSkillPolicy` 的 `raw.dynamic_activation !== false`)。

**所以:`locked_skills` 只在 `dynamic_activation === false` 时才有任何作用。默认配置下,那 20 个复选框对运行时行为零影响。**

而当前 UI(锚点 `agent-skill-picker` / `agent-skill-option`)显示 "Pinned" / "Available" 徽章,说明文字是 "Pin reusable procedures into the published Agent version" —— 暗示勾选=授权、不勾=不可用。**实际语义相反**:它是白名单,只在关掉自动激活时生效。

同时 `skill_search` 工具(同文件)也用同一套 policy 过滤搜索结果,所以行为是一致的 —— 问题纯在 UI 表达。

### 2.2 目标设计

把 `dynamicSkillActivation` 开关 + `lockedSkills` 复选框列表 + `deniedSkills` 输入框**合并成一个三选一**:

```
Skill 使用方式
  ○ 自动匹配(推荐)      系统按任务自动激活合适的 Skill
  ○ 仅限指定 Skill        只允许下面勾选的 Skill,不自动激活其他
  ○ 不使用 Skill          禁用全部 Skill

  [选「仅限指定」时才展开复选框列表]
```

状态映射:

| 单选项 | `dynamic_activation` | `locked_skills` | `denied_skills` |
|---|---|---|---|
| 自动匹配(默认) | `true` | `[]` | 保留用户已有值 |
| 仅限指定 | `false` | 用户勾选项 | 保留用户已有值 |
| 不使用 Skill | `false` | `[]` | 保留用户已有值 |

**关键点:复选框只在语义上真正生效的那个分支里出现。** 这消除了「花时间勾选但无效」的情况。

### 2.3 `deniedSkills` 的处理

当前是手打「逗号分隔的 Skill ID」输入框(`data-field="agentDefinition.deniedSkills"`),无自动完成、无校验、拼错静默失效。

改法:在「自动匹配」分支下,把它呈现为**从已安装 Skill 列表中排除**的多选,而不是自由文本。若实现成本高,阶段 2 可先保留文本框但:
- 加 `list="skill-options"` 自动完成(项目里已有该 datalist,见 `node.allowed_skills` 的用法)
- 输入未知 ID 时给出可见警告,不要静默接受

**注意 `denied_skills` 在三个分支下都生效**(后端第一个 if 无条件检查),所以不要把它藏进任何分支内部。

### 2.4 实现约束

- 复选框列表当前无搜索、无分组。**「仅限指定」分支下若列表超过 8 项,加一个纯客户端过滤输入框。** 项目有 20 个 bundled Core Skills,所以这条会触发。
- 保持现有的 `data-field="agentDefinition.lockedSkill"` + `data-skill-id` 事件处理契约,只改可见性与容器结构,减少对委托处理器的改动。
- 提交逻辑(`skill_policy: { locked_skills, denied_skills, dynamic_activation }`,约 `:8451` / `:8478`)按上表映射,**后端契约不变**。

### 2.5 验收

- 4 条验证命令全绿。
- 新增一个 Studio 测试(放 `apps/studio/test/`,会被 glob 自动纳入):三个单选项各自产出正确的 `skill_policy` 组合。
- 手动确认:选「自动匹配」时复选框列表不可见;选「仅限指定」时可见且可勾选。

---

## 阶段 3 — workspace deny glob 呈现修正

### 3.1 问题

`workspaceDenyGlobs` 字段(`data-field="agentDefinition.workspaceDenyGlobs"`)默认值显示为:

```
.git/**, **/.env, **/.env.*, **/*.pem, **/*.key
```

用户以为可以编辑掉。但后端 `normalizeWorkspacePathScope`(`packages/shared-types/src/workspace-path-scope.ts`)是:

```ts
deny_globs: unique([...DEFAULT_WORKSPACE_DENY_GLOBS, ...normalizeWorkspaceGlobs(scope?.deny_globs)]),
```

**`DEFAULT_WORKSPACE_DENY_GLOBS` 无条件 union 进去** —— 底线永远生效,删不掉。

这个设计是**对的**(安全底线不该可关),但呈现让用户误解。

### 3.2 改法

- deny glob 输入框只显示**用户追加的部分**(从已保存值中减去 `DEFAULT_WORKSPACE_DENY_GLOBS`)。
- 底线值以**只读 chip** 展示在输入框上方,标注「始终生效,不可移除」。
- `DEFAULT_WORKSPACE_DENY_GLOBS` 需要从 `@my-mate/shared-types/workspace-path-scope` 导出给前端使用,**或**在 Studio 侧定义一份同步常量并加注释指向真实来源。优先前者(单一真相)。

### 3.3 顺带确认(不要改)

`read_globs` / `write_globs` **是真实生效的** —— 走 glob→正则编译并逐节点强制。不要因为按字段名 grep 后端"零命中"就误判为死配置(那是因为后端通过 scope 对象读取而非字段名)。**这三个 glob 字段保留。**

---

## 阶段 4 — 渐进披露重排(最后做,改动最大)

前三阶段是纠错,这一阶段是重构。**必须在前三阶段全绿后才开始。**

### 4.1 分层原则

判断依据:**只有用户知道答案的字段留在主流程,系统已有正确默认值的字段折叠。**

**第一层 — 创建时可见(4 项 + 1 个权限预设)**

```
名称          [Research Analyst        ]
它负责什么     [一句话说明要交付什么]        ← responsibility
怎么做        [多行指令]                    ← systemPrompt
角色          [worker ▾]                   ← role(有默认,但影响语义,保留可见)

它能做什么
  ○ 只读(安全)     可读工作区,不可写,不执行命令
  ○ 可写工作区      可读写工作区文件
  ○ 自定义          展开完整 capability 卡片
```

权限预设映射到现有的 `agent-capability-batch` 动作(锚点 `data-mode="authorize-safe"` / `restrict-sensitive` / `clear`)—— **这些批量按钮已经存在**,预设只是把它们提升为主入口,不需要新后端逻辑。

**第二层 — 折叠(`<details>`,标题标注"已有推荐值")**

`maxToolRounds` / `continuationRounds` / `compressionThreshold` / `compressionEnabled` / `timeoutSeconds` / `sandbox` / `autonomyMode` / `memoryEnabled` / `memoryWriteMode` / `automaticRecall` / `capabilityTags`

理由:全部有合理后端默认值。用户无法验证自己改对了。

`capabilityTags` 特别说明:它喂给 planner 匹配,但 `EXPLICIT_AGENT_ROLES`(`services/control-plane/src/planner/rule-based.ts`)是 12 条手维护正则,只覆盖软件交付角色,表外意图落进零信号路径。**所以用户填的 tag 很可能不参与匹配** —— 折叠而非删除,因为它在 `agent-capability-resolver.ts` 等 9 处有消费,只是效果不确定。

**第三层 — 保留在主流程但降低视觉权重**

`Execution contract` 四项(`inputContract` / `outputContract` / `acceptanceCriteria` / `verificationSteps`)。

**不要折叠这四项。** 它们在后端有 11-21 处消费点(`node-contract.ts`、`agent-dag-runner.ts`、`mission-workspace.ts`、`route-compare.ts` 等),是 DAG 节点契约与验收判定的真实输入。但可以:
- 默认折叠 `inputContract` / `outputContract`(JSON,高门槛)
- `acceptanceCriteria` / `verificationSteps` 保持可见(纯文本,每行一条,用户能直接写)

### 4.2 已发布 Agent 的编辑视图

编辑已发布版本时,**所有字段都必须可见可改**(即使折叠也要能展开)—— 因为老 Agent 可能设置了非默认值,隐藏会导致用户看不到自己配过的东西。

实现:若某个折叠字段的当前值 ≠ 默认值,**该 `<details>` 默认展开**并在标题上标记「已自定义」。

### 4.3 可访问性(顺带修,成本低)

Agent 编辑器当前:
- 163 个 `<input>` / 64 个 `<select>` / 61 个 `<textarea>` 对应**全库仅 1 个** `<label for>`
- 全库 `aria-invalid` / `aria-errormessage` **为 0**,而 `agent-editor-validation` 会列出校验问题却不标记哪个字段错

改法:
- 新增/改动的字段用显式 `<label for>` + `id` 关联(现有 `<label>包裹<input>` 的写法在 a11y 上可接受,但新代码请用显式关联)
- 校验失败时给对应字段设 `aria-invalid="true"` 并用 `aria-errormessage` 指向错误项

**不要**全局重写全部 163 个 input —— 只改这次触及的字段。

### 4.4 验收

- 4 条验证命令全绿。
- 新建 Agent 的必填交互从 36 个字段降到 4 项 + 1 个预设。
- 编辑一个设置了非默认值的已有 Agent,确认该值可见(折叠块自动展开)。
- 新增 Studio 测试覆盖:预设按钮产出的 capability 组合、折叠块的自动展开逻辑。

---

## 禁止改动区

以下每一处都比多数生产项目更细致,**极易被当成冗余清理掉**:

| 位置 | 是什么 | 为什么不要动 |
|---|---|---|
| `apps/studio/src/app.js` 事件全委托(模块作用域一次性绑定) | 委托结构 | 这是为什么全量重渲染不泄漏监听器 |
| `apps/studio/src/app.js` 重渲染时的滚动位置保留 | scroll 保留 | 改焦点相关逻辑时在它**旁边**加,不要替换 |
| `escapeHtml` + `renderMarkdown` 的 DOMPurify 配置 | XSS 卫生,`escapeHtml` 被用了 1190 处 | 正确实现,限制性白名单。**所有新增渲染必须走 `escapeHtml`** |
| `workspace-path-scope.ts` 的 `DEFAULT_WORKSPACE_DENY_GLOBS` 无条件 union | 安全底线 | 阶段 3 是改**呈现**,不是让底线可关 |
| `skill-capabilities.ts` 的 `assertSkillAllowedByAgentPolicy` | deny 无条件生效 + locked/dynamic 交互 | 阶段 2 是改 UI 表达,**后端语义不变** |
| `agent-capability-resolver.ts` 的 workspace 读写门禁 | `workspace_read` / `workspace_write` 权限校验 | 真实生效的权限边界 |
| `agent-runtime-store.ts` 的 `createAgentBindingSnapshot` | 不可变绑定快照 | AgentVersion 是不可变版本记录,快照冻结是刻意设计 |
| `agent-runtime-v2.test.ts:595-613` | 死字段的持久化往返断言 | 阶段 1 不改后端契约,**保留该测试** |
| `packages/shared-types/src/domain-lifecycle.ts` | 声明式生命周期 + 启动自校验 | 全项目设计最好的一层 |
| 节点级 `allowed_skills` 的"只能收窄"语义 | `app.js` 的 "This cannot add Skills or permissions" | 权限单向收窄是对的,不要改成可放宽 |

另外全库 **TODO/FIXME/HACK 为 0**、**真正空的 catch 块为 0**(361 处 catch 全部至少有注释或处理)。请维持这个标准。

---

## 交付顺序与报告要求

1. **阶段 1**(删 5 个死字段)—— 纯删除,风险最低,先做
2. **阶段 2**(Skill 三选一)—— 核心体验修复
3. **阶段 3**(deny glob 呈现)—— 小改动
4. **阶段 4**(渐进披露重排)—— 最后做,必须前三阶段全绿

**每阶段单独提交,不要合并成一个大改动。**

报告时**如实说明**:哪些做完了、哪些没做、哪些改法与本方案不同及原因。测试失败就直接说失败并附输出,不要标记为「已知问题」绕过。

若发现本方案的事实判断有误(例如某个"死字段"实际有消费点),**请直接指出并附证据**,不要为了执行方案而修改一个正在生效的字段。
