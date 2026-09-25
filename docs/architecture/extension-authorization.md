# Extension installation and authorization

External capabilities require a durable grant bound to the active workspace,
extension identity, version, package/configuration digest and declared scopes.
Session metadata and tool arguments cannot grant authority. Revocation is checked
before subsequent local or remote invocation. An in-flight external operation is
not automatically undone by revocation.

Bundled Plugin and Skill code is trusted by its host-discovered source, not by
a package's self-declared trust metadata. External Control Plane plugins still
require explicit operator configuration in `MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS`;
permission grants are not an in-process JavaScript sandbox. MCP process startup
continues to require the Desktop confirmation boundary for stdio servers.

## Installation and versions

Administrators with `registry.manage` can import a local directory using
`POST /api/registry/plugins/install` with `source_path`. Packages require a valid
`my-mate.plugin.json`, contain only regular files/directories, and are limited to
4096 entries and 32 MiB. Symbolic links and junctions are rejected. The complete
package, including imported code, contributes to its content digest.

The host stores immutable versions and leaves each import or rollback disabled.
`GET /api/registry/plugins/{pluginId}/versions` returns the current digest and
retained versions. An upgrade must supply `expected_current_digest`; rollback
uses `POST /api/registry/plugins/{pluginId}/rollback` with both the target `digest`
and `expected_current_digest`. Stale requests return 409. Stored package contents
are checked before rollback, and a failed directory swap restores the previous
active directory. Bundled/custom-directory plugins cannot be overwritten by this
installer. Existing local files and user data outside the package store are not
cleanup targets.

Enable an imported plugin through its existing enable endpoint with
`approve_permission_scopes: true` after reviewing its declared capabilities.
Imports and rollbacks intentionally disable the package until this separate
enable decision. A failed activation restores both the prior package bytes and
its prior enabled state. Plugin package management is local-directory only:
the operator supplies the source path, and the server never fetches, installs,
or upgrades a dependency on its behalf.
No remote marketplace, package signing service or dependency installation is
provided by this local importer. Remote executors must themselves implement the
declared capability; importing a descriptor does not supply arbitrary executable
code to every Desktop or Worker.

## Permission management

- `GET /api/registry/capability-grants` lists grants in the active workspace.
- `POST /api/registry/capability-grants` accepts a current `capability_id` and exact
  declared `scopes`; the server resolves identity and digest itself.
- `POST /api/registry/capability-grants/{grantId}/revoke` revokes that grant.

MCP enable/configuration can explicitly approve the currently discovered tools.
Connection tests do not grant invocation rights. MCP identity includes its
connection configuration, tool schema and reported server version; a remote
server changing implementation without changing any of these cannot be detected
by a local configuration digest.

Skill scanning reports requested scopes, added privileges and whether the current
package needs a runtime grant. The existing scan/review/install flow sends scope
approval only for the reviewed package. User-initiated installation of a package
with no permission scopes grants only its identity. Version/content changes are
matched against the installed package; unrelated workspace grants do not apply.
Review and approval of a package do not supersede per-action risk gates, workspace
path limits, or Worker network restrictions.

The scan response includes `package_digest`. The local and marketplace install
endpoints accept it as optional `expected_package_digest`; when supplied, the
source and copied staging package must match the reviewed scan before any active
package is replaced or grant is written. Scan digests omit a signature envelope
so signed packages can be reviewed and installed normally; runtime grants remain
bound to the host's complete package digest.

Existing external Skills can be reauthorized without reinstalling. Enable them
through `POST /api/skill-host/packages/{skillId}/enable` with
`approve_permission_scopes: true`; the host records a new exact grant for the
active package identity, including empty-scope identity grants. Bundled Skills
remain trusted by their host source and do not require this grant.
