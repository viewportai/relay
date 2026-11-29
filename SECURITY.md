# Security policy

`@viewportai/relay` routes end-to-end encrypted Viewport daemon channels between daemons and viewers without seeing their contents (see [the wire protocol](docs/reference/wire-protocol.mdx), section 6). We treat flaws in hub registration (the X25519 proof and its origin binding), token admission, connection routing and isolation between hubs, limits, and anything that lets the relay read, alter undetected, or hijack a channel as security issues.

## Reporting a vulnerability

Please do not open a public issue.

Report it privately through GitHub: open the **Security** tab of
[github.com/viewportai/relay](https://github.com/viewportai/relay/security) and choose **Report a vulnerability**.
If you can't use GitHub, email **hello@getviewport.com** with "security" in the subject.

Include what you can: the affected version or commit, a description, steps or a proof of concept, and the impact
you see. We acknowledge reports within 3 business days and keep you updated until a fix ships. We credit
reporters in the release notes unless you prefer otherwise.

## Supported versions

Security fixes land on the latest minor release; until the first release, on the default branch.
The hosted-era relay protocol that predates wire v1 (earlier history in this repo) is not supported.

## Scope

In scope: this package (registration, admission, routing, limits, the HTTP endpoints) and the relay side of the wire protocol. Out of scope for v1, by design: hiding metadata from the relay operator (hub ids, client IPs, connection counts, sizes, timing, the daemon `name` sent at registration, up to 128 characters, and the reason text on a daemon's channel close, passed to the viewer in plain text), and denial of service by a malicious relay operator. The daemon has its own repository and policy.

## Known limits in 0.1.0

These are known and accepted for v0.1. Each is a way the relay can be degraded or misused within its design, not a
way to read or alter a channel.

- **`--open` behind a proxy.** `--open` (`openAdmission()`) admits anyone whose socket comes from loopback. It refuses
  requests carrying `X-Forwarded-For`, `Forwarded` or `X-Real-IP`, or a non-loopback `Origin`, but a reverse proxy on
  the same host that strips those headers makes every client look local. Never put an `--open` relay behind a proxy.
- **`--open` admits every local process.** "Anyone on loopback" includes the daemon's sandboxed agents and any other
  program on the machine. On an `--open` dev relay they can fill viewer slots and register hubs (each under a key
  they hold), which can deny service to the honest daemon and viewers. They cannot read or alter a channel: channels
  are end-to-end encrypted between daemon and viewer, and a hub id is bound to the daemon's key. Use tokens whenever
  something on the machine should not be able to do that.
- **IPv6 /48 bypass of per-IP caps.** Per-IP limits (sessions, sockets before upgrade, upgrade rate, backoff) key an
  IPv6 client by its /64. One holder of a /48 has 65,536 /64 keys, so those caps do not bound it; the global caps
  and the relay-wide buffer budget do.
- **Processes on the daemon's host share its IP.** Anything running next to the daemon (its sandboxed agents
  included) connects from the same address, on loopback or on the host's public IP, and can churn connections to
  the relay. A full per-IP pending cap (16) never refuses the newcomer: it evicts the waiting socket of that IP that
  has made the least progress, sockets that have sent no byte first (oldest first), then the oldest that has sent
  part of a request or of a TLS handshake (bytes count on the raw TCP socket, so a ClientHello counts). A socket
  whose HTTP request is complete is never evicted by the cap and leaves the IP's count; from there admission's
  deadline, the refusal budget and the 20 s lifetime bound it. What such a process can still do without a token:
  - Idle sockets, at any rate, evict only each other and other sockets that have sent nothing. A daemon writes its
    request (or ClientHello) as soon as it connects, so an idle flood cannot evict it, however slow its link.
  - Sockets that each send a byte or more (a partial request line, a ClientHello) rank with honest clients still
    mid-request, oldest first. Opening more than 16 of them within the time a daemon's socket takes from its first
    byte to its complete request evicts that socket. On plain `ws://` that window is the time the request takes to
    arrive (usually one segment, so near zero); on TLS it is about one round trip of handshake plus the request. So
    a process that opens byte-sending sockets faster than 16 per round trip to a remote TLS relay can keep the
    daemon from reconnecting for as long as it keeps that up. Each such TLS socket costs the relay a handshake,
    which makes that flood visible (`relay_sockets_evicted_total`, `socket_evicted`).
  - A client that connects and then waits before sending anything is indistinguishable from the idle flood and is
    evicted with it.
  - It can spend that IP's refusal budget, so that refusals are answered 4008 or 429 instead of 4001, but a correct
    token is still always checked. It cannot spend the daemon token's admitted budget, counted per IP and principal.
- **Shared IPs and source-rewriting forwarders.** Per-IP limits key on the address the relay sees. Clients behind
  one NAT, CGNAT or office egress share one key, and so does everyone behind a TCP forwarder that rewrites the
  source without `X-Forwarded-For`: Docker's userland proxy (`docker-proxy`), a Kubernetes Service without
  `externalTrafficPolicy: Local`, an L4 load balancer without PROXY protocol. On a shared key, the 16 sockets allowed
  before upgrade (`maxPendingSocketsPerIp`) are shared too: many honest clients connecting at once evict each
  other's least advanced waiting sockets, and a byte-sending flood on that key can evict anyone mid-handshake, as
  above. Behind such a
  forwarder, either raise the cap (`--limit maxPendingSocketsPerIp=512`, or
  `VIEWPORT_RELAY_MAX_PENDING_SOCKETS_PER_IP`) and rely on the global caps (`maxPendingSockets`, `maxConnections`),
  or use an HTTP proxy that sets `X-Forwarded-For` and list it with `--trusted-proxy`. PROXY protocol is not
  supported in v0.1.
- **Wrong tokens are never locked out, only slowed.** Every upgrade with a well-formed token reaches admission, so a
  guessing run is not stopped: past 120 refusals in a one-minute window from one IP its attempts are answered 4008,
  and past 240 with a plain HTTP 429 that skips the WebSocket handshake, while a correct token from the same IP is
  still checked and admitted. Each check costs `tokenAdmission()` one SHA-256 and a constant-time compare per
  configured token, and at most 16 upgrades from one IP (`maxPendingSocketsPerIp`) wait on admission at once;
  past that they are refused 4008 before admission, which only a slow custom `Admission` makes reachable. Tokens of at least 16
  random characters (`openssl rand -hex 32` gives 64) make guessing hopeless at any rate. The relay refuses tokens
  that are visibly not random (fewer distinct characters than min(8, length / 4), characters stepping by a
  constant, like `aaaa...` or `abcd...`, or a run of 10 or more consecutive hex digits making up half the token or
  more, like `0123456789abcdef`), and the literal tokens the relay's and the daemon's examples once published, but
  it cannot measure entropy: a token typed or derived from a word passes these checks and is still guessable. Generate tokens. A custom `Admission` runs
  for every such upgrade too: keep it as cheap, or cache its answers.
- **Distributed floods fill the global caps.** Per-IP caps do not stop many IPs from filling the 2,000 session cap,
  after which honest daemons and viewers are refused until the flood stops, or from churning the 512 sockets allowed
  before upgrade, which evicts the least advanced waiting socket on each new connection: an idle flood evicts only
  idle sockets, a byte-sending one also honest clients still mid-handshake. Put a network-level rate limiter in front of a relay exposed to the internet.
- **Viewers of an offline hub hold slots with no timeout.** A viewer waiting for its hub to come online holds one of
  the hub's `maxViewersPerHub` slots (and a session slot) until it leaves. Wire 6.2 keeps such a socket open until
  the hub connects, and no close code in wire 6.4 means "waited too long" (4004 is a malformed hub id), so the relay
  gives it no deadline. Viewers from one IP may hold at most 45 of its 50 session slots (`maxConnectionsPerIp` minus
  a tenth, rounded down): a viewer-token holder on a daemon's IP, opening viewers to random offline hubs, cannot
  lock that daemon out, though it can still fill the IP's viewer share and hubs' viewer slots.
- **Token holders can deny service.** A viewer token admits viewers for any hub id. A holder can fill a hub's viewer
  slots, or open viewers that stop reading and use the relay-wide buffer budget, which closes the largest holders
  (possibly honest ones) while the relay is over it. Give viewer tokens only to people you would trust with that.
- **The relay-wide budget is approximate.** `maxRelayBufferedBytes` counts each socket's send buffer and held
  messages, not ws's buffer for a message still arriving in fragments (up to `maxMessageBytes` per socket), and it is
  checked every 250 ms and at each upgrade, so memory can overshoot it between checks.
- **The process needs more memory than the budget it counts.** Each queued message is charged its size or 1,024
  bytes, whichever is larger. `test/item-cost.test.ts` measures what one queued 1-byte message really costs (V8 heap
  plus Buffer memory, toward a viewer, toward a daemon, and interleaved with other traffic so it shares a socket read
  chunk or a Buffer pool slab) and requires the charge to cover it: on Node 22 it measures about 450 bytes, so the
  live memory of queued messages stays under the count. What the count leaves out: memory V8 and the allocator
  keep after it is freed, each session's fixed cost (ws and TLS state; about 75 KiB measured with both ends of a
  connection in one process, so less for the relay alone), kernel socket buffers, and up to 8 frame headers per
  viewer socket held in Node's 8 KiB Buffer pool slabs while its writes are stuck (up to 64 KiB a viewer). Measured
  on Node 22 at the default limits, 1-byte messages to 45 viewers that read nothing (from one IP) peaked at 221 MB
  resident with 109 MiB counted (live heap plus Buffers 121 MB, clients included). So give the process about twice
  `maxRelayBufferedBytes` plus 75 KiB per session at `maxConnections`: with the defaults (256 MiB, 2,000 sessions),
  about 700 MiB, for example a 1 GiB container limit. Below that, the relay-wide budget does not keep it from
  running out of memory.
- **A plain `ws://` public URL sends tokens in cleartext.** Off loopback, daemons and viewers dialing a `ws://` URL
  send their relay token unencrypted. The relay warns at startup (`cleartext_public_url`); use `wss://`, with TLS on
  the relay (`--tls-cert`, `--tls-key`) or at a terminator in front of it.
- **The browser token travels in a request header that infrastructure may log.** Browsers cannot set
  `Authorization` on a WebSocket, so a browser viewer sends its token as `Sec-WebSocket-Protocol: viewport.relay.v1,
  auth.<token>`. Reverse proxies, load balancers and CDNs may log that header even when they redact `Authorization`.
  Configure them not to log it, and give browsers viewer tokens only, never a token that also admits daemons.
- **Tokens on the command line are visible.** `--token`, `--daemon-token`, `--viewer-token` and `--admin-token` show
  up in `ps` for every user on the machine. Use their environment twins (`VIEWPORT_RELAY_TOKEN` and the rest).
- **Embedders must cap sockets before the upgrade themselves.** The relay's limits on sockets that have not reached
  a session (16 per IP and 512 in all with the least advanced evicted, headers within 10 s, closed 20 s after connecting)
  apply only to the server `listen()` creates; `handleRequest` still answers with `Connection: close` on yours. With
  `handleUpgrade` on your own server, the relay sees a socket only once its upgrade request is complete: set the
  server's `headersTimeout`, `requestTimeout`, `maxConnections` and TLS `handshakeTimeout`, and count sockets per IP
  on its `connection` event, or a peer with no token can hold sockets until the process runs out of file handles.
