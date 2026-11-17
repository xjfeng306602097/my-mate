# Phone Link signaling

This service exchanges authenticated Desktop offers and phone answers for the
remote chat connection. It does not host the Control Plane or relay chat content.
The Desktop pairs devices and verifies signed answers; optional TURN credentials
support connections that cannot establish a direct WebRTC path.

Run `npm ci`, `npm run check`, and `npm test` from this directory. Set
`MY_MATE_PHONE_ENROLLMENT_KEY` to a private value of at least 32 characters before
`npm start`. The service binds to `127.0.0.1:6380` by default. Configure
`MY_MATE_PHONE_SIGNAL_BIND` and `MY_MATE_PHONE_SIGNAL_PORT` for a different listener.

For TURN, set both the comma-separated `MY_MATE_PHONE_TURN_URLS` and
`MY_MATE_PHONE_TURN_SECRET`. The shared secret must match the TURN server; the
service issues short-lived credentials. Never put enrollment or TURN secrets in
source control. Expose remote deployments through TLS and use `wss://` clients.

`GET /health` is the health check. Desktop connects to `/v1/host` using its
enrollment credential and host key; phones connect to `/v1/phone/{route}`.
Connections, handshake attempts and payload sizes are bounded by the service.

## Known Limitations and Deferred Work

Host routes and pending handshakes are in memory. Restarting requires clients to
reconnect, and deployments with several service processes need sticky routing or
a shared signaling design. TURN infrastructure and public TLS termination are
operated separately. Automated signaling tests do not establish Android device,
lock-screen recovery, public-network or TURN acceptance.
