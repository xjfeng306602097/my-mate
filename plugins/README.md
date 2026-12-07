# My Mate Bundled Plugins

Bundled capability plugins live one directory below this folder and declare a
`my-mate.plugin.json` manifest. The
[plugin host](../services/control-plane/src/plugin-host.ts) validates the current
contract and loading boundaries.

Do not add capability-specific branches to the Conversation provider. Register
new tools and providers through the Capability Registry and execute them through
the appropriate host boundary.

Remote-host plugins such as `browser.core` declare tool schemas without loading
arbitrary JavaScript into the Control Plane. Their calls are routed through
durable Conversation Actions and require a private Desktop-attested result.

In My Mate Desktop, open **Advanced → Registry → Plugins** to import a local
package folder, inspect its status, or restore an earlier version. Import and
restore leave the plugin disabled. **Review & enable** opens a native dialog
with the plugin identity, version, workspace, and declared permission scopes.
The bridge checks the current package digest before starting imported code.

Third-party Control Plane plugins still require their ID in
`MY_MATE_TRUSTED_CONTROL_PLANE_PLUGIN_IDS`. Desktop manages imported copies
through its authenticated local bridge. Headless operators can use the existing
Control Plane registry API.
