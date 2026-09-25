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

## Known Limitations and Deferred Work

The desktop shell depends on the packaged service runtime; installer and
platform-specific release validation remain separate checks.
