# Real Provider Luna Endurance Protocol

## Purpose

`gpt-5.6-luna` is tested against a real isolated browser-game project only
after its Provider Connection is active and verified. The test does not use
synthetic token accounting as real-provider acceptance.

## Gates

1. `big-model-smart-agi` must be `active` and `verification.status=verified`.
2. `gpt-5.6-luna` must be declared in that Connection's `models` list.
3. The isolated Connection pins both `models` and `default_model` to Luna.
4. The default ladder runs 100K canary, 250K, 1M, then 2M. Every target must
   pass functional acceptance, model-identity verification, and
   provider-reported token acceptance before the next target can start.

Commands:

```powershell
npm run long-task:endurance:luna:1m
npm run long-task:endurance:luna
```

The second command is the full ladder. A non-zero exit records all larger
targets as skipped. It never spends a larger request merely to collect another
failure. Default minimum Provider tool rounds are 14, 14, 20, and 40.

## Workload And Evidence

The project is an isolated `Neon Circuit Arena` HTML5 game. It requires a
single Provider tool call per round, a governed Workspace authorization, four
real files, read-back verification, context compression, and a pending Change
Set before the test applies it to its temporary workspace.

If the Provider completes the project before either the endurance tool-round
gate or the reported-input target, the runner adds bounded verification
continuations to the same root Conversation. Each continuation carries a
current long-context verification dossier and one or more read-only Workspace
checks. Reported usage and tool rounds are aggregated across those Turns; no
child Session totals are added to the root acceptance figure. The continuation
budget scales with the target and is capped at 32 to prevent an unbounded paid
loop.

Each evidence directory contains `manifest.json`, `report.json`, and
`samples.json`. `report.json` records:

- `functional_status`: completion, total persisted tool rounds, authorization,
  Change Set, output validation, and compaction.
- `capacity_status` and `reported_acceptance`: kept separate so estimated usage
  cannot masquerade as Provider-metered acceptance.
- `model_identity`: persisted `requested_model`, `response_model`, and usage
  evidence from every Provider-originated Conversation message.
- `oom_memory_evidence`: process heap limit, initial/final/peak memory,
  heap-growth slope, and peak headroom.
- `overall_status`: `passed` only when functional acceptance, persisted Luna
  model identity, and Provider-reported input-token acceptance all pass. A
  network/usage/identity gap is `blocked`; synthetic execution is
  `not_applicable` and cannot become a real-provider success baseline.

### 2026-07-29 Endurance Ladder Result

The complete real-Provider ladder passed in order. These figures come from
persisted Luna usage evidence, not the deterministic root fixture:

| Gate | Reported input | Tool rounds | Compactions | Peak heap | Evidence |
| --- | ---: | ---: | ---: | ---: | --- |
| 100K | 639,716 | 14 | 3 | 281 MB | `output/live-endurance/2026-07-29T17-08-00-703Z` |
| 250K | 426,831 | 14 | 2 | 227 MB | `output/live-endurance/2026-07-29T17-12-33-764Z` |
| 1M | 1,052,236 | 23 | 4 | 334 MB | `output/live-endurance/2026-07-29T17-15-56-707Z` |
| 2M | 2,401,742 | 40 | 8 | 556 MB | `output/live-endurance/2026-07-29T17-20-58-101Z` |

Every gate verified the requested and response model as `gpt-5.6-luna`, one
governed Workspace authorization, four changed files, Change Set creation,
and the completion contract. The 2M run retained about 3.79 GB of V8 heap
headroom at its 556 MB peak and did not OOM.

This is a Provider-capacity and bounded-run result. The 2M run lasted about
eight minutes and ended with a positive short-run heap slope, so it does not
prove multi-hour memory stability. A multi-hour soak remains a separate P2
acceptance gate.

Kimi `k3-256k` has separately passed two independent two-hour functional and
memory-stability soaks. That result is documented in
`85-kimi-provider-resilience-and-soak.md`; it does not satisfy or replace the
Luna-specific multi-hour gate above.

The production Desktop AgentDag run on the same date also reconciled the DAG
token ledger against every child AgentRun Session aggregate. Fourteen run
attempts, including Reviewer rejection and revision attempts, summed to
189,392 tokens; `AgentDag.budget_usage.tokens` was also 189,392. This is the
acceptance check that prevents a last-Evidence-only ledger from silently
dropping earlier tool-call turns.

## AgentDag Acceptance

`conversation-2m-dag-smoke.ts` exercises the canonical AgentDag APIs with
Product, Frontend, Backend, Test, Reviewer, and Deployment Agents. The root 2M
Conversation remains a deterministic durability fixture; every executable
Agent node uses the real pinned Luna Connection. The Workflow must be reused,
the AgentDag must retain one durable lease, and Deployment must remain blocked
until Reviewer acceptance and an explicit Human Gate decision.

Run the production AgentDag acceptance with:

```powershell
npm run long-task:agentdag:luna
```

Their reported usage and model identities are persisted per child Session and
never added to the root Conversation endurance total.

### 2026-07-29 Result

The production AgentDag acceptance passed against `https://api.quya.org` with
`gpt-5.6-luna`:

- Evidence: `tmp/conversation-2m-dag/2026-07-29T13-33-52-284Z/report.json`
- Six real child AgentRuns and all seven DAG nodes completed.
- Every persisted Provider response reported the requested and response model
  as `gpt-5.6-luna`.
- Provider-reported child input was 408,955 tokens and output was 14,042 tokens.
- The deterministic root fixture reported 2.32M input tokens and two context
  compactions; it is not counted as real-provider capacity evidence.
- The published `production-full-stack-delivery` Workflow was reused and the
  Workflow definition count stayed at one.
- The Release Human Gate blocked Deployment until approval.
- The final Change Set contained 12 files and its applied test suite passed
  4/4 with zero failures.

The run also found and closed two harness defects. A Docker command returning
`ok:false` is now persisted as a failed Action with a classified error code,
and executable evidence requires `status=succeeded`, `ok=true`, and
`exit_code=0`. The final test assertion now accepts any suite with at least two
tests and zero failures instead of rejecting a stronger generated suite whose
pass count differs from a fixture.
