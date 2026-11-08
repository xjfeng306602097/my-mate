# My Mate Mobile

## Android remote chat preview

The `remote-android` companion runs on Android 8.0 or later. For a Desktop
installation enrolled in the phone link service, open **Settings → Phone
access → Show pairing QR**. Scan from **My Mate 远程** and approve once on the
computer. The app reconnects to the saved computer when opened. The computer
must stay online and run My Mate. Remove paired phones from the same settings
panel to revoke access. The camera is used only for scanning.

**Manual connection** in the app opens the HTTPS address and code flow for
self-hosted installations, including Tailscale Serve.

Build the debug-signed preview with JDK 17, Android SDK Platform 35, and Build
Tools 35.0.0. The normal build runs Android lint.

```sh
npm ci --prefix apps/mobile/remote-android
npm --prefix apps/mobile run android:remote:apk
```

If Google Maven is unavailable, the installed SDK can compile, package, and
verify the APK offline. This path skips Gradle lint.

```sh
node apps/mobile/scripts/build-remote-android.mjs --sdk-only
```

The APK and checksum are written to `output/android-remote/`.

### Provision a cross-network pilot

The [signaling service](../../services/phone-link) is separate from the Desktop
gateway. Run it with `npm ci --prefix services/phone-link` and
`npm --prefix services/phone-link start`, or build the Dockerfile in that
directory. Publish its port `6380` through a TLS reverse proxy that supports
WebSocket upgrades for `/v1/host` and `/v1/phone/*`. The `/health` route is
available for the reverse proxy. Use an opaque, randomly generated enrollment
key of at least 32 characters in `MY_MATE_PHONE_ENROLLMENT_KEY` on the service
and the pilot Desktop. Keep that value in deployment secrets. Set
`MY_MATE_PHONE_SIGNAL_URL` on Desktop to the `wss://` origin and restart Desktop.

For cross-network tests, provision a publicly reachable coturn instance with
its shared-secret authentication enabled. On the signaling service, set
`MY_MATE_PHONE_TURN_URLS` to the comma-separated TURN URLs and
`MY_MATE_PHONE_TURN_SECRET` to coturn's matching shared secret. Use TLS TURN
over TCP as an option for networks that block UDP. Set bandwidth and allocation
quotas and restrict private and reserved peer IP ranges on coturn. The service
only issues temporary TURN credentials for an online host. It exchanges setup
messages, while conversation traffic goes through the authenticated WebRTC
channel.

Run the local smoke test after installing the Desktop, signaling, and Android
asset dependencies. It uses loopback WebSocket signaling and two isolated
Chromium renderers. A public test deployment and a phone on mobile data are
required for TURN and Android acceptance.

```sh
node apps/desktop/node_modules/electron/cli.js apps/desktop/scripts/phone-link-smoke.cjs
```

## Expo workflow client

React Native / Expo mobile shell for the My Mate control experience.

Current scope:

- home overview
- create run from published templates
- strict validation by default before run creation, with explicit warn override
- template search by name / description / domain
- schema-driven input form:
  - enum segmented options
  - boolean switches
  - number / integer parsing
  - textarea-style multiline inputs
- inbox for approval / human input
- Desktop-attested conversation approvals are visible as read-only `Desktop required` items; approval decisions remain on Desktop
- canonical Workflow detail with node timeline, artifacts, gates, and controls
- run follow-up view
- unified execution list (canonical Workflows plus compatibility Runs) with status filters:
  - all
  - active
  - waiting
  - done
  - failed
- create success handoff back to the run list with the new run highlighted
- mobile control actions:
  - approve / reject
  - submit human input
  - canonical Workflow start / pause / resume / cancel / retry
  - legacy Run pause / resume / cancel compatibility
- Account tab with identity, workspace switcher, members, role controls, and
  audit chain state

## Gateway endpoints used

- `GET /api/mobile/home`
- `GET /api/mobile/inbox`
- `GET /api/mobile/runs`
- `GET /api/mobile/runs/:runId/follow-up`
- `GET /api/mobile/workflows`
- `GET /api/mobile/workflows/:workflowRunId`
- `POST /api/agent-dags/:dagId/gates/:gateId/resolve`
- `POST /api/agent-dags/:dagId/run`
- `POST /api/agent-dags/:dagId/pause`
- `POST /api/agent-dags/:dagId/resume`
- `POST /api/agent-dags/:dagId/cancel`
- `POST /api/agent-dags/:dagId/retry`
- `GET /api/templates`
- `POST /api/runs`
- `POST /api/approvals/:approvalId/approve`
- `POST /api/approvals/:approvalId/reject`
- `POST /api/human-inputs/:inputRequestId/submit`
- `POST /api/runs/:runId/actions/pause`
- `POST /api/runs/:runId/actions/resume`
- `POST /api/runs/:runId/actions/cancel`

## API base URL

Set:

`EXPO_PUBLIC_MY_MATE_API_BASE_URL=http://127.0.0.1:4030`

Authenticated workspace configuration:

- `EXPO_PUBLIC_MY_MATE_API_KEY=<bearer-token>`
- `EXPO_PUBLIC_MY_MATE_WORKSPACE_ID=<workspace-id>`

The Account tab can switch among memberships returned by `/api/auth/me`; the
selected workspace header is applied to subsequent API requests.

For Android emulator you will usually want:

`EXPO_PUBLIC_MY_MATE_API_BASE_URL=http://10.0.2.2:4030`

The legacy `EXPO_PUBLIC_CONTROL_PLANE_BASE_URL` env var is still accepted for direct control-plane development.

## Scripts

- `npm install`
- `npm run dev`
- `npm run check`
- `npm test`

## Local Android notes

- Android emulator access to the local gateway is expected through:
  - `http://10.0.2.2:4030`
- When using a locally built debug app, Metro should be reachable on:
  - `http://10.0.2.2:8081`
- For a private TLS certificate authority, configure `NODE_EXTRA_CA_CERTS`
  with a trusted CA PEM file as described in the [source setup](../../README.md#quick-start-windows-source-desktop).
  Keep certificate verification enabled. Local npm configuration and Gradle
  truststores are not part of the source distribution.

## Known Limitations and Deferred Work

Desktop-only orchestration controls are intentionally deferred from the mobile shell.

Mobile remains experimental and is excluded from accepted Alpha binary
distribution. Its dependency audit and release signing are not ready for a
production build; see [SECURITY](../../SECURITY.md#checking-source-before-release).
`EXPO_PUBLIC_MY_MATE_API_KEY` is intended for local development: Expo public
environment variables are embedded in the client bundle. Do not put provider
credentials or a shared production service secret in these variables.
