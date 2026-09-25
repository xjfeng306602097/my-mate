# Execution Contract

The execution contract reports the Docker boundary that is actually used by each entry point.

| Entry point | Effective network | Filesystem |
| --- | --- | --- |
| Runtime Worker | `none`, `public_unrestricted`, or `firewall_allowlist` | read-only root; run workspace and spool writable; tmpfs writable |
| Workspace command | `none` or already-authorized `public_unrestricted` | read-only root; scoped workspace and dependency cache writable; tmpfs writable |
| Skill script | `none` or already-authorized `public_unrestricted` | read-only root; scoped workspace is read-only or writable by declared access; tmpfs writable |
| Artifact Worker | fixed `none` | read-only root; input read-only, output and tmpfs writable |

`public_unrestricted` reports Docker's connected-network fact. It is not an allowlist. A `firewall_allowlist` contract is valid only after the keeper reports rules ready and the Worker uses `--network container:<keeper>`; otherwise admission fails. Proxy or application-only allowlists remain rejected by the Runtime Worker policy.

Artifact execution uses the contract internally to build its fixed Docker invocation. It has no caller-visible contract field because it never accepts a caller-selected network or filesystem policy; its fixed offline boundary is asserted by its runner tests.
