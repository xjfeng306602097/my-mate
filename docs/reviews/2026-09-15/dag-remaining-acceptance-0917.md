# DAG remaining-item acceptance record (2026-09-17)

Scope: current shared worktree at `C:/project/my-mate`, with no user data, provider settings, or running Desktop process changed by this record. This is a focused source-and-test validation, not a production Electron acceptance claim.

## Verified behavior

| Remaining item | Current mechanism | Dynamic evidence |
| --- | --- | --- |
| Worker DAG control nodes | `unsupportedDependencyReaderNodeIds` and per-node admission apply the Worker dependency-reader requirement only to agent-executed dependent nodes. | `agent-dag-supervisor.test.ts`: a runtime-worker dispatcher with `dependency_result_reader=false` completes a dependency-only control graph without a Provider call; a dependent `agent_task` is rejected before dispatch. |
| Dispatched reservation after owner loss | Fenced reconciliation settles a reservation only when no matching durable run exists or the exact generation has a terminal usage receipt already covered by durable DAG usage. Unknown Provider-boundary state remains blocked. | `agent-dag-budget-store.test.ts`: 10/10; includes no-durable-run release and terminal zero-usage receipt settlement by a replacement owner. |
| Fresh Worker web evidence context | Worker route profile persists the shared capability projection and both live/recovery completion paths use it. | `app-agent-turn-boundary.test.ts`: current-fact AAPL request is `incomplete`, checkpoint is `waiting_human`, and route profile is `web_lookup`. |
| Same-version Skill package replacement | Invocation, resource read, and script resolution require the full recursive package digest as well as version and instructions digest. | `skill-host.test.ts`: changing a script/resource without changing `1.0.0` rejects the old invocation. |
| Plugin disable cleanup | Plugin contexts have a generation, active flag, and optional disposer. Disable/discovery/failure unregister tools and expire the prior context. | `capability-plugin-host.test.ts`: stale context cannot register a tool after disable or reload; failed registration leaves no tool. |
| Terminal event fencing | Terminal fast path acquires a DAG lease before rereading and appending; `appendAgentDagEvent` checks the supplied lease fence. | New `agent-dag-lease-fencing.test.ts` case expires owner A, lets owner B append `run.completed`, then rejects A's late terminal append with `agent_dag_lease_fenced`; only B's event remains. |

## Commands actually run

1. `npm run check` in `services/control-plane` completed successfully after the test addition. It rebuilt shared types, checked generated API artifacts, and ran `tsc --noEmit`.
2. `node --experimental-sqlite --import tsx --test --test-concurrency=1 test/agent-dag-supervisor.test.ts test/agent-dag-budget-store.test.ts test/capability-plugin-host.test.ts test/skill-host.test.ts test/agent-dag-lease-fencing.test.ts` completed successfully outside the Windows sandbox, which blocks Node test child processes with `EPERM`. Emitted results included budget 10/10, supervisor 8/8, and plugin 2/2.
3. `node --experimental-sqlite --import tsx --test --test-name-pattern "same-version package changes|plugin contexts expire|public Worker turn persists" test/skill-host.test.ts test/capability-plugin-host.test.ts test/app-agent-turn-boundary.test.ts` passed 3/3.
4. `node --experimental-sqlite --import tsx --test --test-name-pattern "terminal event replay|newer DAG lease fences stale" test/agent-dag-lease-fencing.test.ts` passed 2/2.

## Source fingerprint

SHA-256 values recorded after the terminal-event test addition:

| File | SHA-256 |
| --- | --- |
| `services/control-plane/src/agent-dag-runner.ts` | `E807BAAF339113FC782D7E1FCFD3BC270DCC4FD306B4EB6E00F0CFA002C69206` |
| `services/control-plane/src/agent-dag-budget-store.ts` | `FD34ED08837E2B861246AB6846FD49C049D0B84669770AD99E9309FF79CD448C` |
| `services/control-plane/src/runtime-worker-conversation-turn.ts` | `5BC98302EAA087F2463DE36DAD6AD4CF10689E6F6CD4716C85A94F6A8CD7BD2C` |
| `services/control-plane/src/skill-host.ts` | `A4BC8FD293E08C9B2A6F8225C6018EBF72B2972F523085586B2E2FFFF3CC4C0C` |
| `services/control-plane/src/plugin-host.ts` | `37424CA4A8E510256098D21710624F65AD90B3E4D9F0DFC27F59BDABB2182F2C` |
| `services/control-plane/test/agent-dag-lease-fencing.test.ts` | `92C5AE2402E75990E912881712CF93067116B860945971A862941F65D7E5203B` |

## Remaining acceptance boundary

The reservation test covers deterministic relational recovery facts. It deliberately does not treat a local AgentRun as proof that a Provider request was received. A real multi-process kill between the Provider boundary and durable receipt still requires a production recovery exercise. The prepared Desktop scenario should provide a separate natural-language, Electron-visible acceptance record when its isolated instances are available.

## Prepared Electron acceptance

The maintained harness is `apps/studio/scripts/desktop-natural-language-dag-e2e.mjs`; the isolated entrypoint is `apps/studio/scripts/desktop-natural-language-dag-acceptance-0917.mjs`. Both default to Studio `19464`, Gateway `19463`, and CDP `19465`; `MY_MATE_FINAL_DAG_FIXTURE_URL` is mandatory because the deterministic fixture supplies the required first-review rejection and one revision. `MY_MATE_FINAL_DAG_PROJECT_NAME` defaults to `project-a`. Output defaults to `tmp/desktop-harness-acceptance/final-0917/evidence`. The historical `tmp/final-0916` path now only forwards to the maintained source, so a clean checkout does not depend on a temporary harness.

It reuses the previously reviewed CDP scenario for a natural-language request that requires two independent branches, synthesis, a UI-confirmed Proposal, reviewer rejection/rework, and exactly one `run.completed` event. All mutations are CDP clicks/`Input.insertText`; the former DOM-setter plus synthetic-input fallback was removed. API reads are GET-only. The implementation has been syntax-checked with `node --check` for both the new entrypoint and shared harness. It has not been executed against Electron or a fixture in this record.

The deterministic Provider is maintained at `services/control-plane/scripts/desktop-harness-acceptance-fixture.ts`. Before launch it needs the isolated Desktop instance's exact runtime data directory, because it seeds the same SQLite store with a loopback provider and the three required Agent profiles. Start it only against that isolated directory, on a free loopback port, for example:

```powershell
$env:MY_MATE_DESKTOP_ACCEPTANCE_DATA_DIR = "<isolated-desktop-runtime-data-dir>"
$env:MY_MATE_DESKTOP_ACCEPTANCE_PROVIDER_PORT = "19466"
$env:MY_MATE_DESKTOP_ACCEPTANCE_RELATIONAL_PRIMARY = "1"
node --experimental-sqlite --import tsx services/control-plane/scripts/desktop-harness-acceptance-fixture.ts
```

Set `MY_MATE_FINAL_DAG_FIXTURE_URL=http://127.0.0.1:19466` before running the CDP harness. This fixture may create only the prerequisite workspace/provider/Agent records; the scripted UI remains the only creator of the Task, Proposal, confirmation, DAG execution, and rework lifecycle.
