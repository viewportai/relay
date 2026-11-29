# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows semantic versioning.

## [0.1.0] - Unreleased

The relay rewritten as a standalone, self-hosted service implementing section 6 of the Viewport wire contract v1.
Nothing here is published yet.

### Added

- `createRelay()`: one process, in-memory hub registry. Daemons register on `/v1/daemon` by answering a challenge
  with an X25519/HKDF proof bound to the relay's origin, so a hub id is owned by the daemon's key. Viewers attach on
  `/v1/viewer?hub=` and are multiplexed onto the daemon socket by a 4-byte connection id. Channel bodies are
  forwarded unparsed.
- Hub lifecycle: `relay.hub_offline` and `relay.hub_online` status frames; a daemon reconnecting with the same key
  replaces the old socket (4009) and its viewers get new connections.
- Admission: `tokenAdmission()` with one token for both roles or separate daemon and viewer lists, compared in
  constant time over SHA-256 digests; `openAdmission()` for loopback development, refused off loopback and for
  requests carrying `X-Forwarded-For`, `Forwarded` or `X-Real-IP`, or a non-loopback `Origin`; or any custom `Admission` function. Tokens via `Authorization: Bearer` or the browser
  subprotocol form `viewport.relay.v1, auth.<token>`.
- Limits (wire 6.3 defaults, all overridable): message size, per-socket buffer, connections in total, per IP and
  per hub, upgrades per minute per IP (plain HTTP 429 past twice the limit). Per-IP limits and backoff count an
  IPv6 client by its /64. A relay-wide buffer budget (`maxRelayBufferedBytes`, 256 MiB) closes the largest holders
  (4013) and refuses upgrades (4008) while over it. Proxy headers from a peer that is not a trusted proxy log one warning per process.
- Backpressure on the shared daemon socket: per-viewer accounting that cuts the viewer over its fair share (4013),
  bytes of cut viewers retired from the budget, a hard cap that holds viewer traffic past twice the budget and
  closes a daemon past four times or when it stops draining, drain progress measured through a 64 KiB write window
  with at most 1 MiB unacked (a ping per window, which the daemon must pong) on TCP and TLS, and backoff per
  (IP, hub) for cut viewers with the first cut forgiven.
- HTTP: `/health`, `/metrics` in Prometheus text format behind an admin token, 426 on the WebSocket paths, 404
  elsewhere. `handleUpgrade` and `handleRequest` mount the relay on your own server.
- `viewport-relay` CLI: flags with `VIEWPORT_RELAY_*` environment twins, direct TLS, trusted proxies, limit
  overrides, JSON logs on stderr that never include tokens. Refuses to start without a token unless `--open` on
  loopback.
- `@viewportai/relay/testing`: `testRelay()`, plus fake daemons and viewers that speak wire 6, for testing clients.
- Five keyless examples (`route-bytes`, `separate-tokens`, `embed-server`, `test-helpers`, `listen-modes`) run in
  `make check`.
- A fixed registration proof vector (RFC 7748 keys), pinned in tests and in DESIGN.md.

### Removed

- The hosted-era relay: control-plane admission and JWT claims, the server and Redis backplanes, cross-relay
  redirects, the old key-exchange and plaintext session-event frames, and the managed executor proxy. See
  DESIGN.md section 5.
