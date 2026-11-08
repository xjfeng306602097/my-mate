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

The desktop shell depends on the packaged service runtime; installer and
platform-specific release validation remain separate checks.
