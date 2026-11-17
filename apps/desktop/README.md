# My Mate Desktop

Electron desktop shell for the local My Mate services and workspace controls.

## Development startup

Run `npm --prefix apps/desktop run dev`. The launcher verifies the Electron
executable before starting it. When the binary is missing, reinstall the runtime with:

```powershell
npm --prefix apps/desktop rebuild electron --offline=false
```

If it remains missing after reinstalling, inspect your security software's
quarantine history. The launcher does not change security settings or download
an alternate binary.

Source launches require a fresh Desktop process and free Control Plane, Gateway
and Studio ports. If an instance is already running, the command exits with an
error instead of reusing its window or services. Exit My Mate from the system
tray, then rerun the command to load current source. Closing the window while
phone access is enabled keeps the instance running in the tray. The installed
application still supports reopening its existing window.

## Phone access

In Desktop, open **Settings → Phone access → Manage phone access**. Access is
off by default. Enabling it starts a separate listener on `127.0.0.1`, normally
three ports above `MY_MATE_DESKTOP_PORT_BASE` (6375 with the default base).
The local Studio and Control Plane listeners remain private.

For access from a phone, connect both devices to your Tailscale network. The
panel shows the exact `tailscale serve --bg http://127.0.0.1:<port>` command.
Check existing Serve mappings before running it, then save the HTTPS origin
reported by Serve in the panel. Use Serve within your tailnet; keep Funnel off.
Tailscale installation and account sign-in are separate from My Mate.

Generate a pairing code on Desktop and enter it in the phone browser. Codes
expire after five minutes and work once. Device sessions expire after 30 days;
revoke individual phones from the panel. The phone can search existing chats,
send messages with the PC-selected model, recover its connection, stop or
continue a task, download linked artifacts, and review supported worker/MCP
actions. Native workspace grants and system dialogs still require Desktop.

While phone access is enabled, closing the window keeps Desktop in the tray.
The tray menu can disable phone access or quit and stop tasks. Installed builds
also offer an explicit start-at-login setting. The PC must stay awake and online.
Phone lock-screen or browser disconnects do not cancel a running task.

The mobile web shell can be added to the home screen where supported. Only
static shell files are cached; chat responses and credentials are not cached.
Requests use a host-only HttpOnly cookie, exact origin checks and CSRF protection.
Provider keys and the internal Desktop bridge token stay on the PC. Device
records persist only authentication hashes in the Desktop profile. There is no
general-purpose remote shell or provider-management endpoint on this listener.

## Known Limitations and Deferred Work

Formal Windows releases run maintained checks, the repository test suite,
standalone process restart acceptance, a configured live Provider lane, and
human-gate UI acceptance against `release/win-unpacked/My Mate.exe`.
Set the repository variable `MY_MATE_LIVE_PROVIDERS` to the selected Provider
IDs and configure their credentials/models; an empty selection fails acceptance.
Tagged releases verify the installer Authenticode signature after building.
`run-bound-acceptance.mjs --release --kind <kind> --output <fresh-directory>`
records each run against a clean, unchanged source candidate. Generic command
wrappers remain useful for diagnosis but cannot satisfy strict release checks.
The restart and UI fixtures use a simulated model; the separate live Provider
lane must pass with real configuration. These checks do not establish live
four-city research or PDF success rates.

After packaging and evidence collection, `desktop:hash` copies the bound logs
and reports. The workflow then requires `MY_MATE_REQUIRE_DESKTOP_ARTIFACTS=true`
before upload or publication. Missing credentials, skipped live lanes, missing
fixture markers, nonzero exits, or changed source block formal acceptance.
The release includes `release-artifacts.json` and `acceptance-evidence.zip`.
Evidence integrity is checked by hashes; trust in execution comes from the
maintained CI producer, not from a caller editing a JSON report.

The desktop shell depends on the packaged service runtime; installer and
platform-specific release validation remain separate checks.
