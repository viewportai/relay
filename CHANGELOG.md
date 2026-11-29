# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows semantic versioning.

## [0.1.1] - 2026-11-30

Docs and packaging: absolute links, an Install section and a complete runnable example in the README. No code changes.

## [0.1.0] - 2026-11-29

The relay rewritten as a standalone, self-hosted service implementing section 6 of the Viewport wire contract v1.
Released on npm as `@viewportai/relay` 0.1.0.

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
  per hub, and an upgrade rate in two budgets: refusals per IP, and upgrades that pass admission per IP and the
  principal admission returned (per token with `tokenAdmission()`, one per IP under `--open`; counted even when a later step refuses them), each answered 4008 and then plain HTTP 429 past twice the limit.
  A correct token always reaches admission, so no flood of wrong or missing tokens locks a token holder out.
  Per-IP limits and backoff count an
  IPv6 client by its /64. A relay-wide buffer budget (`maxRelayBufferedBytes`, 256 MiB) closes the largest holders
  (4013) and refuses upgrades (4008) while over it. Proxy headers from a peer that is not a trusted proxy log one warning per process.
- Backpressure on the shared daemon socket: per-viewer accounting that cuts the viewer over its fair share (4013),
  bytes of cut viewers retired from the budget, a hard cap that holds viewer traffic past twice the budget and
  closes a daemon past four times or when it stops draining, drain progress measured through a 64 KiB write window
  with at most 1 MiB unacked (a ping per window, which the daemon must pong) on TCP and TLS, and backoff per
  (IP, hub) for cut viewers with the first cut forgiven.
- HTTP: `/health`, `/metrics` in Prometheus text format behind an admin token, 426 on the WebSocket paths, 404
  elsewhere. `handleUpgrade` and `handleRequest` mount the relay on your own server.
- Sockets before a session (requests still arriving, TLS handshakes, upgrades in admission) are bounded on the
  server `listen()` creates: 16 per IP and 512 in all (`maxPendingSocketsPerIp`, `maxPendingSockets`), a newcomer
  past either evicting the least advanced (sockets that sent nothing first, then the oldest partial request or TLS
  handshake; a socket with a complete request is never evicted and leaves its IP's count), with headers and the TLS handshake due within `headersTimeoutMs` (10 s), a hard
  lifetime of `headersTimeoutMs + registerTimeoutMs`, `Connection: close` on every HTTP response, and
  `server.maxConnections` set.
- A startup warning (`cleartext_public_url`) when the public URL is plain `ws://` off loopback.
- Log lines a peer can trigger at will (`socket_evicted`, `admission_error`, `admission_timeout`,
  `register_failed`, `daemon_refused_no_origin`, `upgrade_failed`, `request_failed`, `server_error`) are limited to
  one per IP key (or one in all) per minute, carrying a `suppressed` count; metrics still count every event. Lines
  a token holder can trigger at will are limited the same way per key: `hub_online`, `hub_offline` and
  `daemon_slow_consumer` per hub id, `viewer_cut` and `relay_memory_shed` per IP key, with room for 4,096 keys a
  minute so each hub's first line is still written on a busy relay.
- `viewport-relay` CLI: flags with `VIEWPORT_RELAY_*` environment twins, direct TLS, trusted proxies, limit
  overrides, JSON logs on stderr that never include tokens. Refuses to start without a token unless `--open` on
  loopback.
- `@viewportai/relay/testing`: `testRelay()`, plus fake daemons and viewers that speak wire 6, for testing clients.
- Five keyless examples (`route-bytes`, `separate-tokens`, `embed-server`, `test-helpers`, `listen-modes`) run in
  `make check`.
- A fixed registration proof vector (RFC 7748 keys), pinned in tests and in DESIGN.md.

### Security

- Buffer budgets charge each queued or held message at least 1,024 bytes (per viewer, per daemon socket and
  relay-wide), at least the measured memory cost of a queued 1-byte message (about 450 bytes, checked by
  `test/item-cost.test.ts`). A daemon socket holds at most 16,384 frames (held back past 8,192, closed with 4013
  past 16,384), and a viewer socket at most 16,384 messages (closed with 4013 past it). Before, a token holder
  pairing a daemon that stopped reading with its own viewer sending 1-byte messages grew the heap until the process
  aborted while `relay_buffered_bytes` read under 40 MB.
- Every queued message has memory of its own. Messages to viewers and held messages were views into ws's socket
  read chunk, so a daemon interleaving 1-byte messages to a viewer that reads nothing with large ones to another
  kept a 30 KiB chunk alive per message charged 256 bytes. Viewer messages are now copied, daemon frames allocated
  outside Node's shared Buffer pool, and a viewer socket is handed at most 8 messages at a time.
- Zero-length data messages are dropped, from viewers and in daemon `data` frames, and counted in
  `relay_dropped_frames_total{reason="empty"}`: every L2 message starts with a tag byte (wire 4.1), so an empty
  one is never valid, and forwarding it only cost the relay a queue entry.
- A daemon's heartbeat pings carry a random nonce, and only a pong echoing it (or an ack ping's nonce) proves the
  daemon alive. Unsolicited pongs no longer keep a daemon that stopped reading connected.
- A daemon whose 1 MiB unacked window is full and that acks nothing for `slowDaemonMs` (10 s) is closed with 4013,
  whether its viewers are held back or not, as wire 6.3 says.

- `viewport-relay` logs its admission mode at startup (`admission`: `open`, `shared`, `per_role` or
  `shared_and_per_role`, with token counts, never tokens) and warns (`shared_token_with_role_tokens`, plus a plain
  `WARNING:` line on stderr) when `VIEWPORT_RELAY_TOKEN` or `--token` is set beside per-role tokens: the shared token
  stays valid for both roles.
- `--open` with a non-loopback public URL (`--public-url` or `VIEWPORT_RELAY_PUBLIC_URL`) is refused at startup,
  and `createRelay()` refuses `openAdmission()` with a non-loopback `publicUrl`.
- The examples generate their tokens per run (`crypto.randomBytes`), and `checkToken` (so the CLI,
  `tokenAdmission()` and `adminToken`) refuses the literal tokens they used to hardcode, and those the daemon repo's
  docs and examples published (`relay-token-...`, `real-relay-token-...`, `local-token-...`). It also refuses a
  token that is half or more a run of 10 or more consecutive hex digits (`0123456789abcdef`, either direction or
  case), which the constant-step rule missed at the jump from `9` to `a`.

### Changed

- For embedders: `tokenAdmission()` returns a principal per token and role, `daemon-token:<n>` or
  `viewer-token:<n>` (the token's place in that role's list, never the token). Code that reads `principal` from an
  admission result sees these new strings.

### Known limits in 0.1.0

Security-relevant limits are listed in [SECURITY.md](SECURITY.md#known-limits-in-010). Operational ones:

- State is in memory in one process: a restart drops every connection, and daemons and viewers reconnect.
- The vendored wire contract (`spec/vendor/daemon-wire.md`) is pinned to one daemon commit (`a473a5f`, named in its
  header) and only proves the relay's copy matches that commit. The daemon's wire doc has changed since and will
  change again before release; it is re-vendored once at the end, and the check then points at the public daemon.
- The `Dockerfile` is built in CI (build-only, no push) at `e3bb4f8`, GitHub run 46287672525; the container's runtime and health check are not
  verified. The health check follows only environment-variable config: it dials `127.0.0.1` on
  `VIEWPORT_RELAY_PORT`, over HTTPS when `VIEWPORT_RELAY_TLS_CERT` is set. A relay configured by flags instead
  (`--port`, `--tls-cert`, `--host`) reports unhealthy, and so does `VIEWPORT_RELAY_HOST=::` wherever that socket
  does not also accept IPv4 (an IPv6-only container or `net.ipv6.bindv6only=1`). Configure the container with the
  environment variables.
- The offender table is bounded at 10,000 (IP, hub) keys, so an attacker cut from more keys than that, for example
  across many IPs, can evict an older offender early; the daemon socket's hard cap, not the table, bounds memory.
- When a daemon stalls, a viewer whose unread bytes pass its fair share is cut (4013), not paused: viewers must keep
  their traffic small.
- Bytes the kernel has accepted are invisible to the relay. A viewer whose whole backlog fits in its socket buffers
  (several MiB on Linux loopback) shows no drain progress, so it must answer the heartbeat ping within one
  `pingIntervalMs` (30 s) or be terminated.

### Removed

- The hosted-era relay: control-plane admission and JWT claims, the server and Redis backplanes, cross-relay
  redirects, the old key-exchange and plaintext session-event frames, and the managed executor proxy. See
  DESIGN.md section 5.
