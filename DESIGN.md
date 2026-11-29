# Viewport Relay: design

> Preview: v0.1.0 is a preview release. The wire contract may change in 0.1.x; see Known limits.

Status: v0.1.0, released 2026-11-29. Wire contract: `docs/reference/wire-protocol.mdx` (copy of the daemon's,
which is the source; `make check` diffs them when both repos sit side by side).

## 0. What it is

A small WebSocket router that lets viewers reach daemons on other machines. Token auth by default, no hosted
service, no database. It routes ciphertext: authorization to watch or control a daemon is the daemon's decision.

## 1. Quickstart

```bash
export VIEWPORT_RELAY_TOKEN=$(openssl rand -hex 32)
node dist/bin.js     # from source; listens on 127.0.0.1:7072; the token admits both roles (env, not --token: ps shows flags)
```

After the first release the same CLI ships as `npx @viewportai/relay` and as a container image built from the
`Dockerfile`. It is built by a manual (`workflow_dispatch`), build-only workflow, `image.yml`: built in CI (build-only, no push)
at `e3bb4f8`, GitHub run 46287672525; nothing builds it on push, and the container's runtime and healthcheck are not
verified.

The snippets below are regions of the examples that `make examples` runs; `make docs` keeps them identical.
Off loopback, `publicUrl` is required ([`listen-modes`](examples/ts/listen-modes/main.ts)):

```ts example=listen-modes#public
const relay = createRelay({
  admission: tokenAdmission({ token }), // the default, tokenAdmission(), reads VIEWPORT_RELAY_TOKEN
  publicUrl: "wss://relay.example", // what daemons dial; required off loopback
});
// In production: listen({ port: 7072, host: "0.0.0.0" }). Here loopback, so the example opens no public port.
const { port, origin } = await relay.listen({ port: 0, host: "127.0.0.1" });
```

Separate token lists per role ([`separate-tokens`](examples/ts/separate-tokens/main.ts)):

```ts example=separate-tokens#tokens
const relay = createRelay({ admission: tokenAdmission({ daemons: [daemonToken], viewers: [viewerToken] }) });
const { url, origin } = await relay.listen({ port: 0 });
```

Tests and examples run daemon, relay and viewer in one process on loopback:

```ts example=listen-modes#open
const dev = createRelay({ admission: openAdmission() }); // loopback only; refuses proxied requests
const { url } = await dev.listen({ port: 0 });
```

## 2. Concepts

| Concept | Meaning |
|---|---|
| Hub | One daemon's routing point. Hub id = `daemon_id`, proven by the daemon's key at registration (wire 6.1) |
| Admission | Decides whether a socket may use the relay: `tokenAdmission()` default (reads `VIEWPORT_RELAY_TOKEN`), `openAdmission()` for loopback dev (it refuses requests carrying `X-Forwarded-For`, `Forwarded` or `X-Real-IP`, since behind a proxy every request looks like loopback, or a non-loopback `Origin`, so a web page cannot use it), or any function |
| Connection | A viewer socket attached to a hub, multiplexed onto the daemon socket by a 4-byte `conn` id |
| Limits | Message size, buffered bytes, connections per IP / hub / total, upgrade rate |

## 3. API

```ts
createRelay(options: {
  admission?: Admission;                 // tokenAdmission(): VIEWPORT_RELAY_TOKEN admits both roles
  limits?: Partial<RelayLimits>;          // wire 6.3 defaults (DEFAULT_LIMITS)
  trustedProxies?: string[];              // X-Forwarded-For honoured only from these (IPs or CIDRs)
  adminToken?: string;                    // enables /metrics
  publicUrl?: string;                     // the URL daemons dial; its origin binds registration (wire 6.1).
                                          // Required off loopback; on loopback it defaults to the listen address
  name?: string;                          // reported in `registered`
  logger?: Logger; clock?: Clock;
  backoff?: Partial<{                     // refusal (4008) for viewers cut with 4013, per (IP, hub)
    baseMs: number;                       // 2 s, doubling per cut
    maxMs: number;                        // 5 min
    ttlMs: number;                        // forgotten 10 min after the block ends
    maxEntries: number;                   // 10,000 keys, least recently cut evicted first
    graceStrikes: number;                 // 1: the first cut is forgiven
  }>;
  slowDaemonMs?: number;                  // 10 s: a held-back daemon socket draining less than
                                          // min(64 KiB, budget / 4) in this long is closed with 4013
}): Relay
interface Relay {
  listen(opts?: { port?; host?; tls?: { cert; key } }): Promise<{ url: string; port: number; origin: string }>;
  handleUpgrade(req, socket, head): void; handleRequest(req, res): void;   // bring your own server
  readonly origin: string | undefined; stats(): RelayStats; close(): Promise<void>;
}
interface RelayStats { hubs; daemons; pendingDaemons; viewers; connections: number }
interface RelayLimits {
  maxMessageBytes; maxBufferedBytes; maxRelayBufferedBytes; maxViewersPerHub; maxConnections; maxConnectionsPerIp;
  maxPendingSockets; maxPendingSocketsPerIp; headersTimeoutMs;   // sockets before upgrade; `listen` only
  upgradesPerMinutePerIp; pingIntervalMs; registerTimeoutMs: number;
}
type Admission = (req: { role: "daemon" | "viewer"; token: string | undefined; hub?: string; ip: string;
  forwarded?: boolean;                     // the upgrade carried X-Forwarded-For, Forwarded or X-Real-IP
  origin?: string;                         // its Origin header, if any
  signal?: AbortSignal }) =>               // aborted when the relay closes
  Promise<{ ok: true; principal?: string } | { ok: false; code: "relay.unauthorized" | "relay.forbidden" }>;
```

```ts
tokenAdmission(options?: { token?: string; daemons?: string[]; viewers?: string[] }): Admission  // token: both roles
openAdmission(): Admission                                                       // loopback only, never proxied or cross-origin
```

Also exported: `CLOSE` (close codes), `RelayError`, `DEFAULT_LIMITS`, `hubIdOf(daemonKey)`, `relayOrigin(publicUrl)`,
`RELAY_VERSION`. `@viewportai/relay/testing` exports `testRelay()`, `connectDaemon()`, `connectViewer()`,
`daemonKey()` and the frame and proof helpers.

CLI `viewport-relay` with flags or env `VIEWPORT_RELAY_*` (`TOKEN`, `DAEMON_TOKENS`, `VIEWER_TOKENS`, `HOST`,
`PORT`, `PUBLIC_URL`, `ADMIN_TOKEN`, `TRUSTED_PROXIES`, `TLS_CERT`, `TLS_KEY`, limit overrides such as
`MAX_MESSAGE_BYTES`, or `--limit name=value`). `--token` admits both roles.
Default port 7072 (daemon 7070, Console 7071). It refuses to start with no token unless bound to loopback with
`--open`, and refuses `--open` with a public URL off loopback (`createRelay()` refuses `openAdmission()` with one
too). At startup it logs its admission mode, and warns when `--token` or `VIEWPORT_RELAY_TOKEN` is set beside
per-role tokens, since the shared token then stays valid for both roles. Tokens are RFC 7230 `token` characters,
and the literal tokens the examples once hardcoded are refused. The relay echoes only `viewport.relay.v1` as the WebSocket
subprotocol. `relay.rate_limited` status frames carry `retry_after_ms`.

## 4. Module map

```
src/index.ts         public exports
src/relay.ts         createRelay: hub registry, connection multiplexing, backpressure, ping, metrics
src/register.ts      challenge, X25519 proof check (node:crypto)
src/admission.ts     tokenAdmission (constant-time compare over SHA-256 digests), openAdmission
src/http.ts          /health, /metrics (admin token), 404
src/upgrade.ts       upgrade pipeline: path, auth, admission, refusal and admitted budgets, backoff, caps
src/limits.ts        RelayLimits defaults (wire 6.3), fixed window upgrade limiter,
                     OffenderTable: backoff per (IP, hub) for cut viewers
src/sockets.ts       SocketGuard: sockets before a session on `listen`'s server: least advanced evicted past the
                     per-IP and total caps, complete requests kept, hard lifetime
src/security.ts      client IP behind trusted proxies (X-Forwarded-For read from the right), per-IP limit key
                     (IPv6 by /64), constant-time compare
src/frames.ts        daemon socket binary framing
src/errors.ts        close codes, RelayError
src/cli.ts, bin.ts   viewport-relay
src/testing/         testRelay() (exported as @viewportai/relay/testing), fake daemon and viewer sockets
```

## 5. Removed from the hosted-era relay, and why

| Removed | Why |
|---|---|
| Admission by `POST SERVER_URL/api/runtime/internal/relay/validate`, JWT claims, mTLS to server | Hosted control plane. Replaced by `Admission` |
| `server` backplane (presence and bus through the control plane), internal API client | Hosted |
| Redis backplane and cross-relay redirects | Tied to the hosted workspace model and the old frames. Multi-instance is Planned behind a `Backplane` interface; history keeps the code |
| Old frames (`relay_key_exchange_*`, `relay_pairing_*`, `e2ee` v2, session-events plaintext fan-out, presence) | Bound to the old, unsound E2EE and to plaintext session events. Replaced by wire v1 |
| Managed executor proxy (`viewport.worker_transport.*`) | Hosted |
| Product-event hub | Hosted invalidation channel; its patterns (read-only viewer, caps, fail closed) inform limits |

## 6. Decisions

- One process, in-memory state. Restart drops connections; daemons and viewers reconnect with backoff. No limit
  depends on remembering a client from before a restart.
- **Pre-admission model.** (a) A correct token always reaches admission, and checking it is cheap
  (`tokenAdmission()`: one SHA-256 and a constant-time compare per configured token); the only exceptions are a
  relay whose sessions and upgrades in flight already fill `maxConnections`, and an IP key that already has
  `maxPendingSocketsPerIp` upgrades waiting on admission (only a slow custom Admission lets them pile up). (b) Only refusals are rate-limited
  before a session, in one bucket per IP key: spending it changes a refusal's answer to 4008 and then HTTP 429,
  never whether a token is checked. (c) Every upgrade that passes admission spends a budget per (IP key, principal),
  whether a later step (backoff, a cap, the hub id) refuses it or not. (d) A socket that has not become a session
  is destroyed `headersTimeoutMs + registerTimeoutMs` after it connected, and HTTP responses close their socket.
  (e) A full per-IP pending cap evicts that IP's least advanced pending socket, and a full total cap the least
  advanced anywhere: sockets already refused or answered first, then sockets that have received no byte (oldest first), then the oldest that has received
  part of a request or TLS handshake (counted on the raw TCP socket). A socket whose HTTP request is complete is
  never evicted by a cap and leaves its IP key's count; (a) to (d) bound it from there. A total cap full of such
  sockets refuses the newcomer. So an idle flood cannot evict a client that sends its upgrade (or ClientHello) at
  once, however slow its link; SECURITY.md states what a byte-sending flood can still do.
- Strict readings of the contract (none change it):
  - `public_url` must be a bare ws(s) origin: no path, query, fragment, credentials or trailing dot. Refused at startup.
  - Refusals happen after the WebSocket upgrade so browsers see the close code: 4001, 4003, 4004, 4008 (with its
    status frame first). Unknown paths are HTTP 404; an upgrade flood past twice the per-minute limit gets plain HTTP 429.
  - Connection caps (total, per IP, per hub) refuse with `relay.rate_limited` / 4008, `retry_after_ms: 5000`.
    Viewers from one IP key may hold at most `maxConnectionsPerIp` minus a tenth of it (rounded down): the rest is
    reserved for daemons, so viewers on a daemon's IP (a viewer-token holder on the same host) cannot lock it out.
    Upgrades still waiting on admission count toward the total cap, checked once before admission (at the cap
    nobody can be accepted, and on an embedder's server this bounds admissions in flight) and again after it.
    Admission has `registerTimeoutMs` (10 s) to answer; past it the socket is closed with 1011 and the signal
    admission got is aborted.
  - Sockets that have not reached a session (a request still arriving, a TLS handshake, an upgrade in admission, a
    refused socket reading its close frame) are capped on the server `listen` creates: 16 per IP key and 512 in all
    (`maxPendingSocketsPerIp`, `maxPendingSockets`). A new socket past either cap evicts the least advanced pending
    socket of its IP key (or, for the total, of the server), as (e) says; trusted proxies count only toward the total. Headers (and a
    TLS handshake) must arrive within `headersTimeoutMs` (10 s), a request within twice that (Node checks both once
    a second), every HTTP response carries `Connection: close`, and a socket still pending
    `headersTimeoutMs + registerTimeoutMs` (20 s) after it connected is destroyed. The server holds at most
    `maxConnections + maxPendingSockets` sockets. Session caps never see these sockets, so an embedder calling
    `handleUpgrade` on its own server must apply equivalent limits itself.
  - The upgrade rate (`upgradesPerMinutePerIp`, 120, fixed one-minute windows) is two budgets. Refusals before or by
    admission (bad auth, unknown or wrong-role token, admission error or timeout, the total cap before admission)
    count per IP key; past the limit they are answered 4008 with `retry_after_ms` instead of their own code, and
    plain HTTP 429 past twice it. Upgrades that pass admission count per (IP key, principal), refused later or
    not, with the same 4008 and 429. The principal is what admission returned (`tokenAdmission()`: `daemon-token:<n>`
    or `viewer-token:<n>`, one per configured token and role; `openAdmission()`: `open`), or "" when it returned
    none: never the raw token, which a client picks freely when admission ignores it. Neither budget stops a correct token from being checked, so a wrong-token or
    tokenless flood from a shared IP, or a relay restart that forgot every client, never locks a token holder out.
  - Log lines a peer can trigger at will (evicted sockets, failed admissions, failed registrations) are limited to
    one per IP key, or one in all for global events, per minute, with a `suppressed` count; metrics count every one.
    Session lines a token holder can trigger at will are limited per key the same way, in a separate limiter with
    room for 4,096 keys: `hub_online`, `hub_offline`, `daemon_slow_consumer` per hub id, `viewer_cut` and
    `relay_memory_shed` per IP key. The first line per key and window is written at once, so normal operation reads
    as before; a flapping hub or a cut-looping viewer adds one summary line per minute.
  - Per-IP limits (connections, upgrade rate, backoff) key an IPv4 client by its address and an IPv6 client by its
    /64, since one holder usually gets a whole /64. `ip_hash` is keyed the same way.
  - The client IP is the socket peer unless that peer is listed in `trustedProxies`. Behind a proxy that is not
    listed, every client has the proxy's address, so per-IP limits silently become global: one busy client can use
    up the proxy's 50 connections or 120 upgrades a minute for everyone. The relay logs `proxy_headers_untrusted`
    once per process when `X-Forwarded-For`, `Forwarded` or `X-Real-IP` arrives from an unlisted peer.
  - Auth: a non-bearer `Authorization`, two `auth.` entries, `auth.` without `viewport.relay.v1`, or header and
    protocol tokens that disagree are 4001. Tokens are tchar, at least 16 characters, with at least
    min(8, length / 4) distinct characters and not a constant-step sequence (`lowEntropyToken`), checked at startup.
  - One register attempt per challenge, 10 s to answer. Only a register that cannot prove its key (a bad proof,
    or a non-canonical daemon key) is 4010, which a daemon treats as fatal. No answer in time is 1011, a register
    that does not parse or lacks its fields is 1002, and a binary frame before registration is 1003: a daemon
    retries those.
  - A daemon `close` reaches the viewer as 4100 with the daemon's reason (clipped to 123 bytes), whatever code the
    daemon put in the frame. A viewer text frame is closed with 1003. A throwing admission, or a daemon arriving
    while the relay has no known origin, is closed with 1011.
  - `ip_hash` = HMAC-SHA256(per-process salt, hub || 0 || key), hex, where key is the IPv4 address or the IPv6 /64
    (as the per-IP limits count): stable per hub, not linkable across hubs. Wire 6.1 only calls it a salted hash for
    rate limiting and logs, so keying by /64 stays within the contract.
  - A viewer closed by the relay-wide buffer budget gets 4013 but no backoff strike: the relay being over budget
    says nothing about that viewer.
  - Buffer limit applies to each socket. A slow viewer socket is closed with 4013.
  - Every budget (per viewer, per daemon socket, relay-wide) charges each queued or held message at least 1,024
    bytes (`ITEM_COST`), whatever its payload: a message costs the relay a Buffer, a queue entry and a write
    request, and counting payload bytes alone let a flood of 1-byte messages grow the heap far past budgets that
    read under 40 MB. `test/item-cost.test.ts` measures the real cost of a queued 1-byte message in a child process
    (about 450 bytes of heap and Buffer memory on Node 22, in every direction) and requires `ITEM_COST` to cover it.
    Every message the relay queues has memory of its own: ws hands messages over as views into the socket's read
    chunk (up to 64 KiB), and Node's small Buffers share 8 KiB pool slabs, so a queued 1-byte view kept a whole
    chunk alive (measured at 30 KiB a message before the copy). Daemon frames are allocated unpooled; viewer
    messages and held messages are copied out. A viewer socket is handed at most 8 messages (and 64 KiB charged) at
    a time, the rest waiting in the relay's own queue, because ws takes each frame header from the shared pool and
    keeps it until the write completes. A daemon socket holds at most 16,384 frames (queue plus writes not yet
    complete): past 8,192 it is gated as at twice the byte budget, past 16,384 closed with 4013; a viewer at most
    16,384 messages, past which it is closed with 4013. So a large `maxBufferedBytes` cannot admit millions of tiny
    frames. An empty data message (from a viewer or in a daemon
    `data` frame) is dropped: every L2 message starts with a tag byte (wire 4.1), and the relay checks only length.
  - A relay-wide budget, `maxRelayBufferedBytes` (256 MiB), covers every socket's buffer, daemon queues and held
    messages together, checked every 250 ms and on each upgrade. Past it the largest holders are closed with 4013
    and terminated at once (the close frame would only queue behind what they hold) until the total is under it,
    and upgrades are refused with 4008 meanwhile. A daemon socket can be the largest holder: one token holder with
    many hubs and viewers that never read cannot grow the relay past the budget. `/metrics` reports
    `relay_buffered_bytes` and `relay_buffered_bytes_budget`. Not counted: ws's buffer for a message still arriving
    in fragments, up to `maxMessageBytes` per socket (bounded by the connection caps).
  - `pingIntervalMs` is at most 30 s: a daemon treats 75 s of silence as a dead link, so two pings must fit inside
    it with room for one to be late. A daemon's heartbeat ping carries a random nonce, and only a pong echoing it
    (or an ack nonce) proves the daemon alive: a daemon that stops reading but sends pongs of its own is not. A peer
    whose pong is late but whose backlog drained since the last heartbeat
    counts as alive: the ping waits behind that backlog, and wire 6.3 cuts a reading peer only past its budget.
  - The daemon socket is shared by every viewer of its hub, so its buffer is accounted per viewer. Over budget, the
    viewer whose unflushed frames hold the largest share is cut with 4013, but only past its fair share (the budget
    split across the hub's viewers, never under two maximum frames). Bytes of viewers that left, were cut, or whose
    channel the daemon closed are retired: they drain but count against nobody.
  - Hard cap on the daemon socket, retired bytes included: past twice the budget (or retired bytes alone over it)
    viewer traffic is held back and viewer sockets stop being read; under the budget, forwarding resumes. Past four
    times the budget (reachable only when one message exceeds twice the budget, since traffic is held back from
    there), or held back without draining `min(64 KiB, budget / 4)` within `slowDaemonMs` (10 s), the
    daemon is closed with 4013. Frames go through a relay queue with a 64 KiB write window, and at most 1 MiB written
    and not yet proven read: a ping with a random nonce follows each window, and its pong acks everything before it
    (a daemon must pong, wire 6.3). Drain progress then shows on TLS as well as TCP, and in steps of a window rather
    than of the kernel's buffers (Linux wakes a full socket only once a third of its send buffer is free, a megabyte
    or more). 1 MiB carries one viewer at about 5 MB/s over a 200 ms round trip. A daemon that keeps draining,
    however slowly, is never shed. A dead daemon is found by ping. A daemon whose 1 MiB window is full and that
    acks nothing for `slowDaemonMs` is closed with 4013, gated or not: wire 6.3's "a daemon that sends no pongs
    stalls at the 1 MiB window ... and is closed" holds even when its traffic stays under the gate.
  - A viewer cut for flooding or not reading backs off per (IP, hub), never per token (one token may serve every
    viewer) or per IP alone (offices, CGNAT): the first cut is forgiven, then 2 s doubling to 5 min, forgotten
    10 min after the block ends. The table holds 10,000 keys, least recently cut evicted first; an attacker cut
    from more keys than that can evict an older offender early. Accepted: the hard cap, not this table, bounds
    memory.
  - `maxMessageBytes` defaults to 65,600: one channel message (a frame tag plus one Noise message) with a little room.
  - On hub replacement viewers hear `hub_offline` then `hub_online` and get a new `conn` on the new socket.
- The relay never parses `data` bodies. Hub ownership is proven, so a token holder cannot hijack another daemon's
  hub, and pairing goes through the daemon's key, so a malicious relay can deny service but cannot read or pair.

## 7. Registration proof vector (wire 6.1)

Pinned in `test/register.test.ts`; the daemon should pin the same. Keys are RFC 7748 section 6.1 (Alice = daemon,
Bob = relay ephemeral). All hex.

| Input | Value |
|---|---|
| daemon private | `77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a` |
| daemon_key | `8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a` |
| relay ephemeral private | `5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb` |
| relay_key | `de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f` |
| nonce | `000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f` |
| relay URL dialed / relay_origin | `wss://Relay.Example:443/v1/daemon` / `wss://relay.example` |
| X25519 shared | `4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742` |
| HKDF key | `4a92042464566d2b14b080ccb4b1cd65fc6d569f7ca4613265497975b943abfe` |
| proof | `d36b397ce02fefc99d02e5150d2576c7c5b89fc47fa2a93379f98b86134e267f` |
| hub (daemon_id) | `vpd_gagjzfqdxevewopnhfml7esacf` |

## Build status

- [x] Wire v1 relay side: registration proof, viewer attach, multiplexing, hub replacement
- [x] Admission (token, open, custom), HTTP split, `viewport-relay` CLI with TLS and limit overrides
- [x] Limits and backpressure: caps, upgrade rate, per-viewer accounting, daemon socket hard cap, drain-rate
      shedding on TCP and TLS, backoff per (IP, hub)
- [x] `@viewportai/relay/testing`: `testRelay()`, fake daemon and viewer
- [x] Tests and coverage (thresholds 90% lines, 85% branches): see CI. The daemon's `connectRelay` and viewer
      client pass against this build (`test/relay/real-relay.test.ts` in the daemon repo, side by side, not in CI)
- [x] Examples: 5, keyless, run by `make examples`; `make docs` keeps README and DESIGN fences equal to example regions
- [x] Tooling: pnpm, biome, tsup, publint, attw, `make check` green; CI on Node 22, 24 and 26, the examples against
      `dist/` on Node 22.0.0 (the runtime minimum), and the wire contract against the daemon's, vendored at a named commit
      (actions pinned by commit SHA); `image.yml` manual only and build-only until release
- [x] Repo hygiene: README, CONTRIBUTING, CODE_OF_CONDUCT, SECURITY, LICENSE, CHANGELOG, issue and PR templates
- [x] Dockerfile builds in the manual, build-only `image.yml` workflow (built in CI, build-only, no push, at `e3bb4f8`, GitHub run 46287672525)
- [ ] Container runtime and healthcheck verified
- [ ] Adversarial security review of the limits signed off as clean
- [ ] docs.getviewport.com/relay pages checked against this build (some still describe the hosted-era Redis backplane)
