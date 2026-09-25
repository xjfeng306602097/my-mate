# Execution classification

These dimensions answer different questions and must remain distinct:

| Dimension | Values | Meaning |
| --- | --- | --- |
| User route preference | `auto`, `direct`, `template` | The user's requested routing policy; `auto` is not an observed execution. |
| Legacy orchestration mode | `direct`, `template`, `dynamic`, `manual` | How a proposal was selected; retained for persisted record compatibility. |
| Execution shape | `direct`, `delegated`, `durable_dag` | The execution selected for this turn. |
| Effectiveness route | `direct`, `delegated`, `workflow` | Stable reporting buckets; observe-only and never an input to routing. |

[execution-classification.ts](../../services/control-plane/src/execution-classification.ts)
owns compatibility parsing and conversions. An explicit turn shape wins over legacy
proposal mode. At the persisted session boundary, `workflow` maps to `durable_dag`
and `multi_agent` maps to `delegated`; new writes use canonical execution shapes.

Effectiveness reports prefer the recorded current turn or selected shape, then
fall back to a nonempty persisted DAG identity or delegation list for historical
sessions. A recommendation alone is not an executed workflow; an empty delegation
list is not a delegated run. A historical DAG must not override an explicit
current direct/delegated selection.

This is session-level reporting compatibility, not per-turn event reconstruction.
Mixed-shape sessions still need per-turn evidence for longitudinal metrics; do not
claim the latest session shape describes every previous turn. The Studio route
presentation retains its user-preference vocabulary and does not rewrite domain
records merely for display.
