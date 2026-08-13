# Kimi Provider Resilience and Two-Hour Soak

Status: acceptance evidence recorded on 2026-07-31 and revalidated on 2026-08-01.

## Scope

The Kimi `k3-256k` lane validates transient Provider retry, bounded persistent
failure exhaustion, long-duration Conversation continuity, Workspace evidence,
context compaction, process memory stability, and honest usage accounting. It
does not treat estimated tokens as Provider-reported acceptance.

## Commands

```powershell
npm run provider:fault-matrix:kimi
npm run long-task:soak:kimi
npm run long-task:memory-reanalyze -- <evidence-directory>
```

The live commands require an active, verified `kimi` Provider Connection with
model `k3-256k`. The memory reanalysis command is offline: it reads the original
`report.json` and `samples.json`, verifies their structure, records SHA-256
digests, and evaluates the samples with the current production memory
classifier.

## Provider Fault Matrix

The complete matrix injects HTTP `429`, `500`, `502`, `503`, and `504`. Every
status is tested in two modes:

- transient: one injected failure must recover and reach the real Provider;
- persistent: three attempts must exhaust without forwarding upstream.

Two complete ten-scenario runs passed with no failed scenario:

| Generated at | Result | Evidence |
| --- | --- | --- |
| 2026-07-31T17:08:59.188Z | 10/10 passed | `output/provider-fault-matrix/2026-07-31T17-08-59-178Z/report.json` |
| 2026-07-31T19:45:28.233Z | 10/10 passed | `output/provider-fault-matrix/2026-07-31T19-45-28-232Z/report.json` |

The earlier five-scenario transient-only run is retained as historical evidence
at `output/provider-fault-matrix/2026-07-31T14-02-11-978Z/report.json`; it is not
the final acceptance record.

## Two-Hour Soak

Two independent live Kimi runs satisfied the duration, functional, model
identity, Workspace, compaction, and estimated-capacity gates:

| Start | Duration | Tool rounds | Estimated input | Low-water slope | Peak heap fraction | Memory |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 2026-07-31T15:05:12Z | 7,200,647 ms | 23 | 6,058,380 | 104,332 bytes/min | 0.608464 | passed |
| 2026-07-31T20:29:57Z | 7,239,306 ms | 24 | 8,810,338 | 109,816 bytes/min | 0.278167 | passed |

Evidence directories:

- `output/live-endurance/2026-07-31T15-05-12-216Z`
- `output/live-endurance/2026-07-31T20-29-57-338Z`

Both offline memory reanalyses use twelve complete adaptive buckets, remain
below the 2 MiB/min low-water growth ceiling, and remain below the 0.7 peak heap
fraction ceiling. `memory-reanalysis.json` binds the derived result to the
original report and samples with SHA-256 hashes.

## Honest Acceptance Boundary

Both two-hour reports have `functional_status=passed`, estimated
`capacity_status=passed`, verified `k3-256k` identity, and
`duration_acceptance=passed`. Their overall status remains `blocked` because the
Kimi Coding endpoint did not return reported streaming input usage. Estimated
usage is capacity evidence only and cannot satisfy Provider-reported token
acceptance. Repeating the same paid run does not remove this protocol boundary.

The Kimi result establishes two-hour functional and memory stability for this
lane. It does not replace the separate Luna reported-token ladder in
`docs/84-real-provider-luna-endurance.md`, nor does it claim that Luna has passed
a multi-hour soak.

## Studio Closure Visual Acceptance

On 2026-08-01, the running local Studio was checked through the real browser
surface without issuing a Provider request. The pending Change Set review loaded
with its file list and line diff; refreshing the Inbox retained both the selected
file and diff; switching between pending Change Sets reset the selected file to
the newly selected set. Advanced > Agents > Activity rendered completed DAG
runs, revision/checkpoint details, node cards, and the completed state. The
browser console produced zero error or warning entries during this pass.

Evidence is indexed under `studio-closure-visual-2026-08-01`:

- `output/studio-closure-visual-2026-08-01/change-set-review.png`
- `output/studio-closure-visual-2026-08-01/agent-dag-activity.png`
- `output/studio-closure-visual-2026-08-01/browser-console.json`
