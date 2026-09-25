# My Mate 四流程 E2E 验收记录

日期：2026-09-08

本轮验收使用本地 deterministic Provider，避免外部 Provider 限流和凭据状态影响结果。所有脚本均使用 `node --experimental-sqlite --import tsx` 启动；报告保留在 `output/` 或 `tmp/` 的时间戳目录中。

## 验收矩阵

| 流程 | 覆盖重点 | 结果 | 报告 |
| --- | --- | --- | --- |
| 单 Agent 长任务 | 16 轮对话、持久化事件、重连、重复 lease、最终 checkpoint | PASS | `output/single-agent-16-round-e2e/2026-09-08T04-58-46-960Z/report.json` |
| 多会话 resilience stress | 3 个并发会话，每会话 16 轮；慢 Provider、透明重试、WebSocket 重连、重复 lease、序列完整性 | PASS | `output/conversation-multi-round-stress-e2e/2026-09-08T05-05-21-089Z/report.json` |
| Medium 多 Agent DAG | 16 轮父对话、Proposal/Confirm gate、Backend 与 Frontend 并行、Tests join、独立 Reviewer、Change Set、可执行测试 | PASS | `output/tmp/multi-agent-medium-system/2026-09-08T05-00-15-417Z/report.json` |
| Kimi3 + DeepSeek Flash DAG | 16 轮父对话、Proposal 未确认时阻断、Kimi3 设计节点、DeepSeek Flash 执行节点、独立 Reviewer、模型路由和 Change Set | PASS | `tmp/kimi3-deepseek-flash-dag/2026-09-08T05-13-33-112Z/report.json` |

## 关键门禁

- 四条流程的父对话均至少 16 轮，满足长任务超过 15 轮的验收要求。
- 多会话压力流程共 48 轮，3 次 WebSocket 重连、3 次重复 lease 拒绝、1 次瞬时 Provider 故障并在同一轮自动续回，事件序列无缺口。
- 两条 DAG 流程都要求 Proposal 明确确认后才能执行，并验证 Reviewer 为只读独立节点。
- DAG 节点完成状态、生命周期事件序号、checkpoint、模型绑定和最终 Change Set 均从服务端持久化状态读取。
- 最终生成的 support-ticket workspace 均执行了 2 个 Node 测试，`pass 2`、`fail 0`。

## 运行命令

```powershell
cd services/control-plane
node --experimental-sqlite --import tsx scripts/single-agent-16-round-e2e.ts
node --experimental-sqlite --import tsx scripts/conversation-multi-round-stress.ts
node --experimental-sqlite --import tsx scripts/multi-agent-medium-system-e2e.ts
node --experimental-sqlite --import tsx scripts/kimi3-deepseek-flash-dag-e2e.ts
```

## 剩余限制

这轮是 deterministic acceptance，不等同于真实第三方 Provider 的网络验收。Artifact Worker 的生产镜像可用性仍需在部署环境单独验证；本轮通过本地 approval gate 和 deterministic worker contract 验收。
