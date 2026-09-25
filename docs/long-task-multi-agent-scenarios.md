# Long-task Multi-Agent E2E Scenarios

These prompts are intended for the Main Agent in a fresh Session. Each one
describes an explicit durable DAG and should be confirmed before execution.
The test harness binds every Agent to a declared Provider Connection and model;
the prompts must not ask the runtime to invent an unregistered Agent or model.

## 1. Sequential Delivery Pipeline

```text
请把“实现一个可持久化的任务清单功能”作为一个长任务执行，创建一个明确的顺序 DAG：需求发现 -> 技术设计 -> 实现 -> 集成验证 -> 独立评审 -> 最终汇总。

要求：
1. 每个阶段必须是独立 Agent 节点，后一个节点只能在前一个节点完成并读取其结构化输出后开始。
2. 需求发现输出范围、约束和验收标准；技术设计输出数据结构、接口和风险；实现输出变更摘要；集成验证输出实际测试证据；独立评审输出 accepted/rejected、问题列表和必要修订。
3. 使用已注册的 worker 模型执行发现、设计、实现、验证，使用已注册的 reviewer 模型执行独立评审；不要自动替换模型。
4. 这是长任务：至少执行 5 个阶段，允许 Provider 流式响应，并在发现阶段发生一次可恢复的 continuation/checkpoint 后继续完成。
5. 不要因为中间阶段只返回进度就结束任务；没有新的用户消息也必须继续到最终汇总。
6. 最终只有在所有节点完成、评审 accepted、验收证据齐全后才返回最终结果；任何失败都要保留节点状态、错误码和恢复入口。
```

Expected topology: `discovery -> design -> implementation -> verification -> review -> synthesis`.

## 2. Parallel Specialist Fan-out / Fan-in

```text
请对“评估一个面向企业的文件协作平台”执行长任务，创建一个并行 DAG：先建立统一问题定义，然后并行派发四个专家节点：产品与用户研究、后端与数据架构、前端交互与可访问性、安全与运维风险；四个节点全部完成后，再由一个 synthesis Agent 汇总成一份带证据的决策报告，最后由 reviewer 独立检查。

要求：
1. 四个专家节点必须是同一 Join 的并行分支，互不依赖；汇总节点使用 all-join，必须等待四个分支全部结束。
2. 每个分支返回结构化字段：结论、证据、风险、建议，且不能把其他分支的结论当作自己的事实。
3. 限制最大并发为 4；记录实际峰值并发、每个分支的开始/完成事件和汇总依赖。
4. 模拟一个分支第一次超时或返回可重试错误，要求仅重试该分支，不重复已经完成的分支；重试后再进入 Join。
5. 使用四个已注册的 specialist/worker 模型绑定，汇总使用主 Agent 模型，评审使用 reviewer 模型；不得使用未注册模型。
6. 最终报告必须明确覆盖四个分支，并由 reviewer 返回 accepted/rejected 和逐项验收证据。
```

Expected topology: `brief -> [product, architecture, frontend, security] -> synthesis -> review`.

## 3. Supervisor Hierarchical Delegation

```text
请把“交付一个包含 API、前端、测试和部署说明的中型系统”作为分层长任务执行。根节点由 Supervisor/Main Agent 负责拆解和汇总；它必须创建三个子 DAG：产品与 API 子流程、前端子流程、质量与发布子流程。每个子 DAG 内再由一个子 Supervisor 管理 worker 节点，根 Supervisor 只消费子 DAG 的结构化结果。

要求：
1. 根 DAG、子 DAG、子 DAG 内 worker 的 parent_dag_id、delegation_depth 和取消 lineage 必须持久化且一致；最大委派深度为 2，禁止继续创建更深层级。
2. 子流程拥有继承但收窄后的工具和 Workspace 权限；质量子流程只读，API/前端子流程只能使用声明的工具。
3. 根 Supervisor 必须接管一个已确认但尚未派发的子 DAG，并在没有新的用户消息时继续推进。
4. 任一子 DAG 失败时，根 Supervisor 不能伪造成功；必须保留失败证据并返回可恢复状态或明确失败汇总。
5. 所有子 DAG 完成后由根 Supervisor 汇总，最终 reviewer 检查 API、前端、测试、部署四类交付物。
6. 所有 Agent 和模型必须来自当前 Registry 的已发布绑定；禁止在运行时修改绑定或越过权限上限。
```

Expected topology: `root supervisor -> child DAGs -> child supervisors/workers -> root synthesis -> review`.

## 4. Evaluator-driven Refinement Loop

```text
请生成一份“生产上线前的服务可靠性设计”，并用受控评估闭环执行：Worker 先生成初稿，Evaluator 按稳定的验收契约检查，若不满足则创建不可变 revision 并只重做必要部分；达到条件后结束并交给 reviewer。

要求：
1. 使用 repeat_until 或 review_loop 节点，循环条件是 output.ready == true；最多 3 次迭代，禁止无限循环或图结构 back-edge。
2. 第一次结果故意缺少容量边界，第二次补充容量和降级策略，第三次必须达到 ready；每次 attempt/revision、输入摘要、输出摘要和评估结论都要持久化。
3. 同一轮重复工具调用和无进展必须触发 loop fuse；超过上限时创建 Human Gate，而不是静默失败或继续调用 Provider。
4. Reviewer 只能基于冻结的上游 evidence 做独立判断；accepted 才能完成，rejected 必须保留问题并回到受控修订入口。
5. 循环中的副作用必须携带稳定幂等键；重启后从最近 checkpoint 恢复，不重复已经成功的副作用。
6. 最终输出包括最终设计、所有修订原因、评估证据、loop 次数、Provider usage 和 reviewer verdict。
```

Expected topology: `draft worker -> evaluator -> condition -> revision worker (bounded) -> reviewer -> end`.

## Common acceptance contract

Every scenario must verify:

- all declared nodes have terminal statuses and no hidden extra user turn is needed;
- Provider/model identity and reported usage are persisted without exposing credentials;
- node/run/event/checkpoint records survive a restart in the isolated SQLite data directory;
- retries are scoped to the failed node or revision and do not replay completed side effects;
- errors, Human Gates, and partial results remain queryable with stable codes;
- the final synthesis is based on durable upstream evidence, not model prose alone.
