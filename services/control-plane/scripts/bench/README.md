# Coding benchmark runner

The separate synthetic Memory benchmark supports both storage paths:

```powershell
Set-Location services/control-plane
node --experimental-sqlite --import tsx scripts/memory-retrieval-benchmark.ts --sizes '1000,10000,50000' --samples 5 --out ../../output/memory-kv.json
node --experimental-sqlite --import tsx scripts/memory-retrieval-benchmark.ts --relational --sizes '1000,10000,50000' --samples 5 --out ../../output/memory-relational.json
```

Setup and relational cutover are excluded from retrieval timings. The first
query is cold and the remaining queries reuse the cache; these small samples
are not production P95 estimates. Reports label the storage mode. KV timings
must not be attributed to relational primary/journal consistency checks.

Measures the My Mate coding harness (Provider turn + sandboxed workspace tools + change-set apply)
on SWE-bench-Lite-style tasks and a small local suite. Each task: isolated repo copy at `base_commit`,
the problem statement is sent as the user message through `generateProviderConversationReply` with the
coding tools, the sandbox change set is applied to the copy, then the tests run.
`resolved = all fail_to_pass pass AND all pass_to_pass still pass`.
This is patch correctness, not end-to-end delivery. `execution_completed` means the Provider loop returned;
`delivery_succeeded` additionally requires a satisfied completion contract, correct patch and no execution/apply/test error. A salvaged
patch can therefore be resolved while delivery failed. CLI labels that result `PATCH_ONLY`.

## Commands (from services/control-plane)

```
# Offline pipeline check (scripted fake provider, no key): reference fixes or a no-op agent
npm run bench -- --suite local --fixture reference
npm run bench -- --suite local --fixture noop          # --dry-run == --fixture reference

# CI: fail if any task did not produce an independently verified delivery
npm run bench -- --suite local --fixture reference --require-delivery

# Local suite against a real model (billed)
MY_MATE_LIVE_PROVIDER_CONNECTION_ID=deepseek MY_MATE_LIVE_PROVIDER_API_KEY_ENV=DEEPSEEK_API_KEY \
  npm run bench -- --suite local

# Any task file; filters
npm run bench -- --tasks path/to/tasks.jsonl --only id1,id2 --limit 10 --max-tool-rounds 40
```

Options: `--run-id`, `--output-root` (default `<repo>/output/bench`), `--max-tool-rounds`, `--require-delivery`.

## Provider stream replay

The Control Plane test suite replays recorded Chat Completions SSE chunks through the real conversation loop. It checks request order, the selected model, tool-result IDs, and that the runtime ran the tool and sent its result back. Replay is offline and uses a fixture credential.

```powershell
node --experimental-sqlite --import tsx --test test/provider-stream-replay.test.ts
```

With a verified connection and credentials available through the live benchmark configuration, record the synthetic clock scenario with explicit live usage enabled. The recorder stores request shape and response chunks under `output/provider-flow-recordings/` and rejects recognized credentials and private paths. Review the decoded response before adding a recording to the fixtures.

```powershell
$env:MY_MATE_LIVE_PROVIDER_MODEL = 'deepseek-flash'
node --experimental-sqlite --import tsx scripts/bench/record-provider-stream.ts --allow-live
```
By default, a completed benchmark exits 0 even when tasks fail, so results can be collected.
`--require-delivery` exits 1 if any task lacks verified delivery; the report is still written.
Live mode copies the selected verified connections from `MY_MATE_LIVE_PROVIDER_SOURCE_DB` (default
`data/_storage/control-plane.sqlite3`, read-only) into an isolated data dir, like
`scripts/live-prompt-cache-probe.ts`. Without `MY_MATE_LIVE_PROVIDER_API_KEY_ENV` the encrypted key
needs `MY_MATE_PROVIDER_SECRET_KEY`. The temporary profile is removed after the run.
Test and setup commands receive an allowlist of host environment variables. The
local suite checks that its original verification files are still present and unchanged.

`--connections id1,id2` runs the same tasks, budget and frozen price catalog for
each verified connection. The comparison report records task IDs, task digest,
delivery rates and unavailable lanes. Use `--failover-to id2` with a single live
primary to inject a local HTTP 503 before sending a primary request. A passing
lane must call the fallback and deliver a verified patch. It requires two managed
connections on distinct Provider origins. From the repository root on Windows:

```powershell
& ./apps/desktop/node_modules/.bin/electron.cmd ./apps/desktop/scripts/run-live-provider-probe.cjs --bench --suite local --connections deepseek,quya-api --require-delivery
& ./apps/desktop/node_modules/.bin/electron.cmd ./apps/desktop/scripts/run-live-provider-probe.cjs --bench --suite local --connections deepseek --failover-to quya-api --only local-js-rename-api
```

Use `--pricing-catalog <path>` to freeze a versioned catalog and
`--require-pricing` to fail a run with incomplete cost estimates. The repository
includes a [DeepSeek public peak-rate snapshot](../../../../config/pricing/deepseek-public-peak-20261118.json)
based on [DeepSeek's pricing page](https://api-docs.deepseek.com/quick_start/pricing/).
Use it for comparable model-token estimates on that endpoint. Prices depend on
the billing window and plan. Configure the applicable rates for other endpoints.

`--suite memory-ab` runs paired live tasks with recall disabled and enabled.
Each task uses a fresh session and a short-lived synthetic workspace convention
so the treatment measures automatic recall independently of pinned memories. The
verifier checks the applied file and emits a receipt only on a correct answer.
The comparison records retrieval status, verified delivery, failed verification,
token usage and time to first visible text for each arm. The default cases
measure recall of seeded facts. Use `--only memory-rollout-rephrased` to run
the rephrased rollout pair with its own seed.

```powershell
& ./apps/desktop/node_modules/.bin/electron.cmd ./apps/desktop/scripts/run-live-provider-probe.cjs --bench --suite memory-ab --connections deepseek --pricing-catalog config/pricing/deepseek-public-peak-20261118.json --require-pricing
```

## Task format (JSON array/object or JSONL)

The summary reports observed first-visible-output percentiles and duplicate tool execution after a recorded Provider switch. Each field has a sample count. A missing observation is represented by null.

`instance_id`, `problem_statement`, one of `repo_path` (local dir, copied; a git dir with `base_commit`
is cloned) or `repo` (git URL, requires `base_commit`), `test_command` (argv array), `fail_to_pass`,
`pass_to_pass` (string arrays), optional `setup_command` (argv, run in the copy), `timeout_seconds`
(default 600; applies to agent turn and each test run).

`test_command` is run twice, once with the fail_to_pass ids and once with the pass_to_pass ids (skipped
when empty). The element `{tests}` expands to the ids as separate args; without it the ids are appended.
Exit code 0 means pass, so the command must exit non-zero on any failure (pytest, `node --test`,
`python -m unittest` all do). Per-test result parsing is not done.

Local-suite files (`tasks/local/*.json`) additionally carry `fixture_files` (a git repo is created from
them at run time) and `reference_operations` (used only by the fixture provider).

## SWE-bench Lite

1. Download the dataset yourself (e.g. `princeton-nlp/SWE-bench_Lite` test split exported to JSONL).
2. Write a mapping file `repo -> test_command template` (`"*"` is a fallback):
   ```json
   { "astropy/astropy": ["python", "-m", "pytest", "-x", "-q", "{tests}"],
     "django/django": ["python", "tests/runtests.py", "{tests}"] }
   ```
3. `npm run bench -- --import-swebench lite.jsonl --commands map.json --out tasks.jsonl`
4. `npm run bench -- --tasks tasks.jsonl --limit 5`

FAIL_TO_PASS / PASS_TO_PASS may be JSON-encoded strings or arrays. Repos are cloned from
`https://github.com/<repo>.git`. SWE-bench needs a per-repo Python environment with the repo's
dependencies installed at the right versions. This runner executes tests on the host in the copy, so
use `setup_command` (for example a venv `pip install -e .`) or run the whole runner inside a
per-repo Docker image that already has the environment; there is no built-in Docker orchestration.
Test ids in SWE-bench's pytest/django formats may need the mapping command to adapt them.

Cost warning: one live task can take dozens of tool rounds and hundreds of thousands of input tokens;
300 tasks can cost real money. Start with `--limit 3`.

## Output (`output/bench/<run-id>/`)

`results.jsonl`, one line per task: `instance_id, resolved, fail_to_pass_passed, pass_to_pass_passed,
tool_rounds, tool_calls_by_name, input_tokens, output_tokens, cache_read_tokens, wall_time_ms,
agent_time_ms, changed_files, error_class, error_message, provider_connection_id, model, mode, started_at`.
`error_class`: none, prepare_failed, setup_failed, provider_error, agent_timeout, no_change, apply_failed,
test_failed, test_timeout, completion_incomplete, workspace_interrupted, internal_error. Docker/runtime
interruptions are classified separately from provider failures. Completed model rounds report usage immediately, so a later
interruption does not discard already reported tokens. Missing usage is `null`, not zero.
`usage_status` is `reported`, `partial`, or `unavailable`; `usage_rounds` counts completed model rounds.
`session_id` and `trace_id` correlate the lifecycle measurements captured in the result.
Benchmark input tokens use a total that includes cache reads and writes. Anthropic's separate
uncached/read/write counts are added once, using the completed round's actual protocol;
OpenAI totals already include cached input. An unreported Anthropic component leaves the
round's input total and cost unknown rather than treating the missing count as zero.

Each result also records `verification_completed` and `lifecycle_timing`. The latter reads every
trace page and reports model/tool work times, interval-union elapsed times, their overlap,
first-content P50/P95, error and unfinished spans. Nested parent spans are not added to elapsed
time. Worker dispatch time is separate: it includes remote execution and is not a measurement of
model latency inside the Worker. Missing measurements stay `null`.

Summary additions: wall and agent P95, `timing_observed_tasks`, `false_completion_count/rate`, and
mean input/output tokens for delivered tasks with complete usage. False completion means the
Provider claimed a satisfied result but independent tests actually ran and failed; preparation
failures are not counted as a measured false completion. These are coding-suite metrics, not an
unattended success rate for research, PDFs, approvals or every supported Provider.

`summary.json`: `run_id, mode, scenario, total_tasks, resolved_count, resolve_rate, mean_input_tokens,
mean_output_tokens, mean_tool_rounds, cache_hit_ratio (cache_read/input), wall_time_ms_p50/p90 (nearest
rank), error_classes, provider_connection_id, model, started_at, finished_at`.
The summary separately reports execution completion and delivery success counts/rates, plus complete,
partial and unavailable usage task counts. Token means and cache hit ratios use complete reported
usage only; they are `null` when no complete sample exists. Fixture mode remains a pipeline check,
not model-quality evidence. Repo-map and TS/JS code-intelligence tools are available in live tasks.

Cost accounting freezes `MY_MATE_PRICING_CATALOG_PATH` once per suite and retains the catalog
snapshot plus each completed round's actual Provider/connection/model and estimate in `cost`.
The default catalog has no prices. Missing prices or required usage stay `null`; native rounds
currently provide no reported monetary charge, so `cost.source` is explicitly `estimated`.
Interrupted tasks retain completed-round estimates. Missing round prices/usage, interruptions,
failed fallback attempts and compatibility retries prevent a complete task estimate. This does
not reconstruct charges for requests whose usage the Provider never returned.

`observed_input_tokens`/`observed_output_tokens` sum available usage across **all** attempts,
including failed delivery and partial usage. Their `*_per_verified_delivery` fields divide
that total by the number of independently verified deliveries. Existing delivered-task token
means retain their original meaning. `observed_total_costs_by_currency` and
`observed_cost_per_verified_delivery_by_currency` similarly include failed tasks, keep currencies
separate and use decimal strings; per-delivery amounts round half up to 12 decimal places.
No priced observations means `null`; no verified delivery means per-delivery values are `null`.
Read these observed amounts together with `cost_completeness` and the complete/partial/unavailable
task counts: partial totals are not the complete run cost. Fixture amounts remain simulated
estimates and are never real-model billing evidence.

No scorecard record is emitted: `evaluation/scorecard-store.ts` scorecards are keyed to orchestration
runs and a validated `ScorecardResult` schema, which bench tasks do not have.
