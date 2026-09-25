# Module maintenance

The first-level packages in `packages/`, `services/`, and `apps/` each own a
README describing operation and known limitations. `npm run check:modules`
checks that documentation and verifies the committed
[dependency graph](module-dependency-graph.json) against package manifests,
including runtime, development, optional and peer dependencies.

After changing an internal dependency or adding a module, run
`node scripts/check-module-freshness.mjs --write` and review the graph diff.
Regeneration does not waive missing documentation or unresolved dependencies.
The graph records package dependencies, not every cross-directory source import.

CI reports each module independently. Every module gets shared protocol artifacts
built before its own checks; Desktop runs on Windows. Root static checks, committed
quality delta and dependency-graph checks remain separate required jobs. Native
Electron interaction and Docker firewall acceptance require their dedicated
isolated harnesses and are not implied by a passing syntax/unit-test job.
The Gateway job also installs Control Plane dependencies because its integration
tests start that service from source; this test fixture dependency is not a runtime
package dependency in the graph.

Documentation source links are mandatory in clean checkouts. Generated evidence
under `output/`, `tmp/`, `.tmp/`, `docs/evidence/` and `apps/studio/docs/evidence/`
may instead ship as release artifacts; missing evidence targets are explicitly
reported. Run `node scripts/check-doc-links.mjs --require-artifacts` when auditing
an evidence bundle. A passing source-link check does not certify evidence files.
