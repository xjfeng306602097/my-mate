# Memory funnel acceptance, 2026-09-16

## Scope

This acceptance run verifies the durable Memory path from candidate approval to a
new Session's actual Provider request. It uses only disposable data below
`tmp/review-current/memory-acceptance-0916`; it does not read or modify a real
Provider configuration.

## Result

Passed. The focused suite completed 16 tests with 0 failures, cancellations, or
skips. The complete TAP output is retained locally at
`tmp/review-current/memory-acceptance-0916/memory-funnel-acceptance-0916.log`.

Command:

```powershell
node --experimental-sqlite --import tsx --test test/memory-provider-input-acceptance.test.ts test/memory-atomic-funnel.test.ts test/memory-funnel.test.ts
```

Run from `services/control-plane`. Total duration: 5,673.501 ms.

The control-plane type check also passed:

```powershell
npm run check
```

## Dynamic evidence

`memory-provider-input-acceptance.test.ts` adds one isolated, deterministic
acceptance case. It creates a Session A candidate, approves it once, verifies a
second approval is rejected, and queries SQLite to confirm the canonical
`memories`, `memory_versions`, and `memory_sources` rows plus the approved
candidate state.

It then starts Session B for the same principal and invokes the real
`streamProviderConversationReply` path with a deterministic mock Provider. The
mock receives a system prompt containing both the activated-memory boundary and
the approved Memory content. The returned evidence has a `memctx_` context ID,
and the persisted turn context contains that approved Memory with source
`automatic_recall`.

The same request is asserted not to contain each of these deliberately seeded
records:

- a matching record from another workspace;
- an agent-scoped record while agent Memory is disabled by default;
- an expired user-scoped record.

`memory-atomic-funnel.test.ts` contributes the persistent-store evidence:
candidate approval rollback, one-winner CAS behavior, stale-version rejection
from a second process, typed HTTP conflict responses, and a deterministic
evaluator that counts expiry leaks against the complete retrieved denominator.
It also exercises Session A approval, Session B recall, frozen context storage,
workspace and Agent negative isolation, expired-record exclusion, and distractor
precision failure.

`memory-funnel.test.ts` verifies the review projection keeps automatic recall
as `user_selection: "unknown"` until explicit `use_next_turn` feedback is
written. A retrieval or prompt injection alone is therefore not classified as
user selection.

## Proof boundary

The new test proves that the approved record reaches the Provider's input. It
does not prove semantic use by a model: the Provider is intentionally a fixed
mock that returns `fixed mock Provider reply` regardless of its input. It also
does not claim that a recommendation-feedback event proves model use; that event
is separately validated only as user-selection telemetry.

Production semantic-use measurement still needs an evaluator with a real
Provider or a controlled model double whose answer is causally conditioned on
the injected Memory.

## Source snapshot

SHA-256 at execution time:

| File | SHA-256 |
| --- | --- |
| `services/control-plane/test/memory-provider-input-acceptance.test.ts` | `D08ABF3F7745D8EFEADF2F8980BBE458F6C30893227CC77D36CBF7AFD3DFF960` |
| `services/control-plane/test/memory-atomic-funnel.test.ts` | `255E0113AC36246CB6D9381CF10109C43B62A7264D33CA21FF3D88908167CA71` |
| `services/control-plane/test/memory-funnel.test.ts` | `1CD531C08CEBDA2E029E22C8DD07D1D8D2C4ADA1731C1BBA474D2C26A71F56CE` |
| `services/control-plane/src/conversation-provider.ts` | `745839974218A7B9A15C445D92E03BD6C5EDEB8E1DDF322B62255CE7ECE78AC2` |
| `services/control-plane/src/memory-auto-recall.ts` | `D544E35A40242578A03C3DED712E0E679C356960B642EF017AFEBA9306A258A9` |
| `services/control-plane/src/memory-activation-store.ts` | `A7D54A8E75E99D2CF22F2D1BADF1E368B19E59CC972DE90414E23FA2F4F5F7DF` |
