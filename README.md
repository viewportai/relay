# Viewport Relay

> Preview: v0.1.0 is a preview release. The wire contract may change in 0.1.x; see Known limits.

A self-hosted WebSocket relay that lets viewers reach Viewport daemons on other machines, routing end-to-end
encrypted traffic it cannot read. For anyone running agents on machines they want to watch and drive from elsewhere.

## What it does

Daemons dial out and register a hub with a key proof; viewers attach by hub id; the relay forwards opaque bytes
between them. From [`examples/ts/route-bytes`](https://github.com/viewportai/relay/blob/main/examples/ts/route-bytes/main.ts) (the daemon and viewer are the
test fakes from `@viewportai/relay/testing`). Save it as `route-bytes.mts` in a project with `@viewportai/relay` installed
and run it with `npx tsx route-bytes.mts` (or `node route-bytes.mts` on Node 22.18 or later, which strips types itself):

```ts example=route-bytes#readme
import { randomBytes } from "node:crypto";
import { createRelay, tokenAdmission } from "@viewportai/relay";
import { connectDaemon, connectViewer } from "@viewportai/relay/testing";

const token = randomBytes(32).toString("hex"); // a fresh random token per run, like `openssl rand -hex 32`

const relay = createRelay({ admission: tokenAdmission({ token }) });
const { url, origin } = await relay.listen({ port: 0 }); // 127.0.0.1, ephemeral port

const daemon = await connectDaemon(url, { origin, token }); // proves its X25519 key, owns its hub
const viewer = await connectViewer(url, daemon.hub, { token });
await viewer.online();

viewer.send(new TextEncoder().encode("ciphertext from the viewer"));
const { conn, ipHash } = await daemon.nextOpen();
const frame = await daemon.nextFrame();
daemon.send(conn, new TextEncoder().encode("ciphertext from the daemon"));
const reply = await viewer.next();

console.log(`hub      ${daemon.hub}`);
console.log(`daemon   conn ${conn} opened (ip_hash ${ipHash.slice(0, 12)}...), got "${frame.body}"`);
console.log(`viewer   got "${reply.toString()}"`);
console.log(`stats    ${JSON.stringify(relay.stats())}`);

viewer.close();
daemon.close();
await relay.close(); // stops the listener; without it the process stays alive
```

Output (the hub id and `ip_hash` differ on every run):

```text
hub      vpd_3l7qhqnnqveqeq4fovnaws2mtd
daemon   conn 1 opened (ip_hash 4fd4f5f58720...), got "ciphertext from the viewer"
viewer   got "ciphertext from the daemon"
stats    {"hubs":1,"daemons":1,"pendingDaemons":0,"viewers":1,"connections":2}
```

## Install

Install from npm (Node 22 or later):

```bash
npm install -g @viewportai/relay        # the CLI: viewport-relay (pnpm add -g works too)
viewport-relay --help
```

The command is `viewport-relay`. Without installing: `npx -p @viewportai/relay viewport-relay --help`.

### From source

Building from source needs a Node release in the pinned tsup's range, `^22.18.0 || ^24.11.0 || >=26.0.0` (Node 22.18
or later on 22, 24.11 or later on 24, or 26 and later; 23 and 25 are outside it). Node 25 removed corepack, so on
Node 26 or later run `npm i -g corepack` first. The Makefile runs pnpm through corepack, or a `pnpm` on your PATH
when there is no corepack. The built relay runs on Node 22 or newer.

```bash
git clone https://github.com/viewportai/relay.git && cd relay
make setup                        # corepack pnpm install
corepack pnpm exec tsup           # builds dist/, including the viewport-relay CLI at dist/bin.js
```

A [`Dockerfile`](https://github.com/viewportai/relay/tree/main/Dockerfile) exists (multi-stage, `node:22-alpine`, runs as `node`, health check on `/health`). It
is built by a manual (`workflow_dispatch`), build-only workflow, `image.yml`: built in CI (build-only, no push)
at `e3bb4f8`, GitHub run 46287672525; nothing builds it on push, and the container's runtime and healthcheck are not verified.

## Getting started in 5 minutes

Steps 1 to 3 need only this repo, built from source as above. Step 4 is optional and needs the daemon repo.

1. Start a relay on loopback. The token admits daemons and viewers; it must be at least 16 RFC 7230 token characters
   and look random: the relay refuses a token with fewer distinct characters than min(8, length / 4), one whose
   characters step by a constant (`aaaa...`, `abcd...`), or one that is half or more a run of consecutive hex digits
   (`0123456789abcdef`). Leave it running; Ctrl-C stops it.

   ```bash
   export VIEWPORT_RELAY_TOKEN=$(openssl rand -hex 32)
   node dist/bin.js        # from npm: viewport-relay
   ```

   The relay reads the token from `VIEWPORT_RELAY_TOKEN`. `--token` works too, but anyone on the machine can read
   command-line flags with `ps`.

   ```text
   {"time":"2026-11-29T17:19:27.554Z","level":"info","message":"admission","mode":"shared","shared_token":true,"daemon_tokens":0,"viewer_tokens":0}
   {"time":"2026-11-29T17:19:27.555Z","level":"info","message":"listening","url":"ws://127.0.0.1:7072","origin":"ws://127.0.0.1:7072"}
   viewport-relay 0.1.0 listening on ws://127.0.0.1:7072 (origin ws://127.0.0.1:7072)
   ```

2. Open a second terminal in this repo for the rest. The token is set only in the first, so export the same value here:

   ```bash
   export VIEWPORT_RELAY_TOKEN='paste the token from step 1'   # in step 1's terminal: echo "$VIEWPORT_RELAY_TOKEN"
   curl -s localhost:7072/health                 # {"ok":true}
   ```

3. Run the examples. Each starts its own relay in process, so none needs the one above or any key:

   ```bash
   make examples                                                     # all of them, typechecked first
   node --experimental-strip-types examples/ts/route-bytes/main.ts   # or one, against dist/
   ```

   Older Node 22 releases may print a one-line `ExperimentalWarning` about type stripping; it is safe to ignore.

4. Optional, needs the daemon repo: connect a real daemon to the relay from step 1. In
   [Viewport Daemon](https://github.com/viewportai/daemon), `connectRelay` registers a daemon's hub on a relay. Its
   `pair-relay` example pairs a viewer and streams a session through a relay: with `VIEWPORT_RELAY_URL` and a token
   set it uses that relay and prints `relay | real relay at <url>`; with neither set it uses an in-process stand-in.
   Run it from the second terminal of step 2, where `VIEWPORT_RELAY_TOKEN` holds step 1's token, with step 1's
   relay still running. This needs the daemon's 0.32 rebuild, which is its default branch from that release
   onward; older checkouts have no `examples/ts/pair-relay`. Clone it next to this repo as `daemon` (where
   `make contract` looks for it):

   ```bash
   cd .. && git clone https://github.com/viewportai/daemon.git daemon && cd daemon
   ls examples/ts/pair-relay          # missing: this checkout predates the 0.32 rebuild
   corepack pnpm install              # on Node 26+: npm i -g corepack first
   VIEWPORT_RELAY_URL=ws://127.0.0.1:7072 corepack pnpm exec tsx --tsconfig examples/tsconfig.json examples/ts/pair-relay/main.ts
   ```

   It prints the relay it used, the pairing and the streamed session, and step 1's relay logs the daemon's hub
   coming online (`hub_online`) and going offline when the example exits.

### Separate daemon and viewer tokens (optional)

Step 1's single token admits both roles, so whoever holds it can also register daemons and open viewers on your
relay. That is fine on loopback, but whenever a token goes into pair links, run the relay with a daemon token and a
viewer token instead, and put only the viewer token in the links. This relay replaces step 1's: stop that one first
(Ctrl-C in its terminal), or give this one another port (`--port 7073`, and that port in the URL below). Start it
with `VIEWPORT_RELAY_TOKEN` unset: left exported, the shared token stays valid for both roles beside the lists (the
relay warns `shared_token_with_role_tokens` at startup).

```bash
unset VIEWPORT_RELAY_TOKEN
export VIEWPORT_RELAY_DAEMON_TOKENS=$(openssl rand -hex 32) VIEWPORT_RELAY_VIEWER_TOKENS=$(openssl rand -hex 32)
echo "daemon $VIEWPORT_RELAY_DAEMON_TOKENS viewer $VIEWPORT_RELAY_VIEWER_TOKENS"   # to paste in the daemon's terminal
node dist/bin.js
```

The daemon's `pair-relay` example takes either the shared token or both per-role tokens, never both (it exits 2 on
a mix or a half-set config). Its per-role variables are recent: if `grep -c VIEWPORT_RELAY_DAEMON_TOKEN
examples/ts/pair-relay/main.ts` prints 0, your checkout takes only `VIEWPORT_RELAY_TOKEN`, so use step 1's shared
token. In the daemon checkout from step 4:

```bash
unset VIEWPORT_RELAY_TOKEN
export VIEWPORT_RELAY_DAEMON_TOKEN='the daemon token' VIEWPORT_RELAY_VIEWER_TOKEN='the viewer token'
VIEWPORT_RELAY_URL=ws://127.0.0.1:7072 corepack pnpm exec tsx --tsconfig examples/tsconfig.json examples/ts/pair-relay/main.ts
```

In your own code, pass `viewerToken` to `connectRelay` so pair links carry the viewer token only.

Without `--public-url`, the origin daemons must prove for is the listen address with the host exactly as given:
`--host localhost` makes it `ws://localhost:7072`, and a daemon dialing `ws://127.0.0.1:7072` is then refused
(4010). Use the default `127.0.0.1`, or set `--public-url`; the relay warns at startup when the host is a name.

To run off loopback, set `--public-url` to the exact URL daemons dial (`wss://relay.example`, no path): its origin
binds every registration proof ([`listen-modes`](https://github.com/viewportai/relay/blob/main/examples/ts/listen-modes/main.ts) shows the same from the
API). Every flag except `--open` has a `VIEWPORT_RELAY_*` environment twin; see `node dist/bin.js --help`.

Behind a reverse proxy or load balancer, pass its address to `--trusted-proxy` (IPs or CIDRs), and have it set
`X-Forwarded-For`: that is the only header read for the client address (`Forwarded` and `X-Real-IP` are not). Without it the relay
sees every client as the proxy's address, so the per-IP limits (50 connections, 120 upgrades a minute, backoff)
silently become one shared limit for everyone. The relay logs `proxy_headers_untrusted` once when `X-Forwarded-For`,
`Forwarded` or `X-Real-IP` arrives from a peer that is not a trusted proxy.

## Use cases

- **Reach daemons behind NAT.** Daemons only dial out, so a machine with no open port is reachable through one
  relay you run. [`route-bytes`](https://github.com/viewportai/relay/blob/main/examples/ts/route-bytes/main.ts)
- **Separate operator credentials.** Give daemons and viewers different token lists; a viewer token cannot
  register a hub, and browsers pass the token as a WebSocket subprotocol.
  [`separate-tokens`](https://github.com/viewportai/relay/blob/main/examples/ts/separate-tokens/main.ts)
- **Mount it on a server you already run.** `handleUpgrade` and `handleRequest` attach to any Node HTTP server
  behind your own TLS terminator, with `/health` and Prometheus-style `/metrics` behind an admin token. The relay's
  caps then only see sockets that reach the upgrade: set your server's header, request and TLS handshake timeouts
  and `maxConnections`, and cap sockets per IP yourself ([SECURITY.md](https://github.com/viewportai/relay/blob/main/SECURITY.md#known-limits-in-010)). If that
  server sits behind a proxy, list it in `trustedProxies`, or per-IP limits apply to the proxy's address and so to
  everyone at once. `handleUpgrade` takes over every upgrade it is given (it answers 404 for paths that are not
  the relay's), so route by path first if your server has WebSocket endpoints of its own: pass only `/v1/daemon`
  and `/v1/viewer` to it. [`embed-server`](https://github.com/viewportai/relay/blob/main/examples/ts/embed-server/main.ts)
- **Test your own daemon or viewer client.** `testRelay()` runs a real relay on loopback with fake daemons and
  viewers that speak the wire contract, including hub replacement on reconnect.
  [`test-helpers`](https://github.com/viewportai/relay/blob/main/examples/ts/test-helpers/main.ts)

## Security model

- **The relay sees metadata, never plaintext.** It sees hub ids, client IPs, which hub each viewer attaches to,
  connection counts, message sizes and timing, the `name` a daemon sends at registration (up to 128 characters),
  and the reason text a daemon puts on each channel close, which the relay passes to the viewer. Channel bodies are
  Noise messages between the viewer's key and the daemon's key; the relay never parses them. It passes daemons an `ip_hash` (HMAC with a per-process salt, per
  hub, of the IPv4 address or the IPv6 /64) rather than the viewer's IP. Hiding metadata from the relay operator is out of scope for v1.
- **A daemon owns its hub by proof.** Each registration proves the daemon's X25519 key through an HKDF-derived
  proof bound to this relay's origin, so a token holder cannot take another daemon's hub and a relay cannot replay
  a daemon's answer elsewhere. The proof vector is pinned in `test/register.test.ts` and in [DESIGN.md](https://github.com/viewportai/relay/blob/main/DESIGN.md).
- **Relay tokens are operator credentials, not daemon access.** They decide who may use the relay. Pairing and
  every request go through the daemon's key, so a malicious relay or token holder can deny service but cannot read
  a channel or pair with a daemon.
- **Denial-of-service bounds (defaults, all overridable).** "Per IP" below means an IPv4 address or an IPv6 /64.
  - Before the upgrade, on the server `listen` creates: a socket gets 10 s to send its headers (and to finish a TLS
    handshake) and 20 s for its whole request (Node checks those two once a second). There is no keep-alive: every
    HTTP response closes its socket. A socket that has not become a session is closed 20 s after it connected
    (`headersTimeoutMs` + `registerTimeoutMs`), whatever it is doing. At most 16 per IP and 512 in all may wait to
    become a session; a new socket past either cap evicts the waiting socket of that IP (or of the whole server)
    that has made the least progress: one already refused or answered, else one that has sent nothing (oldest
    first), else the oldest that has sent part of a request or TLS handshake. A socket whose request is complete is never evicted and stops counting toward
    its IP's 16. A trusted proxy counts only toward the 512.
  - Upgrades: every upgrade with a well-formed token (or none) reaches admission unless sessions and upgrades in
    flight already fill the 2,000 total cap, or 16 upgrades from that IP already wait on a slow admission, so a
    correct token is always checked; `tokenAdmission()` costs one
    SHA-256 and a constant-time compare per configured token. Refusals before or by admission (bad or missing token, wrong role, admission error, total
    cap): 120 per one-minute window per IP, then 4008 instead of the refusal's own code, and plain HTTP 429 past
    twice that. Admitted upgrades: 120 per one-minute window per IP and principal (with
    `tokenAdmission()`, per IP and token; under `--open`, one budget per IP), counted whether or not a later step
    (backoff, a cap, the hub id) refuses them, then 4008 and 429 the same way.
  - Sessions: 2,000 in total, 50 per IP (of which viewers may hold 45, keeping a tenth for daemons) and 64
    viewers per hub, refused with 4008. Behind a trusted proxy these
    count the client's forwarded address.
  - Messages: 65,600 bytes. Viewer socket buffers: 4 MiB each (`maxBufferedBytes`), past which the viewer is closed
    (4013). All buffers together: 256 MiB (`maxRelayBufferedBytes`), checked every 250 ms and at each upgrade: past
    it the largest holders, viewer or daemon, are closed (4013) until the relay is back under, and new upgrades are
    refused (4008) meanwhile.
  - The daemon socket is shared by every viewer of its hub, so its 4 MiB budget is accounted per viewer: the viewer
    holding the largest share over its fair share is cut (4013), never the daemon for a viewer's traffic. Past
    twice the budget, or while bytes of cut viewers alone exceed it, viewer traffic is held back and resumes below
    the budget. Past four times (only possible when one message exceeds twice the budget), or held back without
    draining at least `min(64 KiB, budget / 4)` in 10 s, the daemon socket is closed. Drain progress is measured
    through a 64 KiB write window with at most 1 MiB unread (each window acked by a ping the daemon answers), so it
    shows on TCP and TLS alike, whatever the kernel buffers. A daemon that fills that window and acks nothing for
    10 s is closed (4013) whether held back or not, and only pongs echoing the relay's own ping nonces count.
  - Every buffer budget charges each message at least 1,024 bytes, at least what a queued message is measured to
    cost in memory, so a flood of tiny messages is counted at what it costs. A daemon socket holds at most 16,384
    frames (held back past 8,192) and a viewer socket at most 16,384 messages. Empty data messages are dropped. The
    process needs about twice `maxRelayBufferedBytes` plus 75 KiB per session
    ([SECURITY.md](https://github.com/viewportai/relay/blob/main/SECURITY.md#known-limits-in-010)).
  - A viewer cut for not reading backs off per (IP, hub), first cut forgiven, then 2 s doubling to 5 minutes.
- **Known limits.** The per-IP caps do not bound a holder of an IPv6 /48 or a distributed flood. A process on the
  daemon's own host shares its IP: idle sockets from it cannot evict a daemon that has started talking, but one that
  sends a byte on each of more than 16 sockets per round trip can evict a TLS daemon mid-handshake for as long as
  it keeps that up. Token holders can deny service, `--open` must never sit behind a proxy, and a plain `ws://`
  public URL sends tokens in cleartext.
  The full list is in [SECURITY.md](https://github.com/viewportai/relay/blob/main/SECURITY.md#known-limits-in-010); operational limits (in-memory state, the vendored
  contract, the unverified container) are in [CHANGELOG.md](https://github.com/viewportai/relay/blob/main/CHANGELOG.md#known-limits-in-010).

Report vulnerabilities privately: see [SECURITY.md](https://github.com/viewportai/relay/blob/main/SECURITY.md).

## How it fits with Viewport

The relay is the only network service in the collection, and it is optional: a viewer can also reach a daemon
directly. It implements section 6 of the wire contract
([`docs/reference/wire-protocol.mdx`](https://github.com/viewportai/relay/blob/main/docs/reference/wire-protocol.mdx)), kept byte-identical to the daemon's
copy, which is the source. `make check` compares it with `spec/vendor/daemon-wire.md`, the daemon's copy vendored
with the commit it came from (offline, also in CI), and diffs it with `../daemon` when both repos sit side by side.

| Package | What it is | With the relay |
|---|---|---|
| core | Shared runtime: schemas, errors, events, tools | Not used |
| evals | Declarative evals for agent trajectories | Not used |
| hitl | Human approval gates before agent side effects | Not used |
| context | Progressive skill and context loading | Not used |
| daemon | Runs and supervises coding agents on your machines | `connectRelay` and the viewer client are tested against this relay's build (`test/relay/real-relay.test.ts` in the daemon repo, run when both checkouts sit side by side) |
| relay | This repo | |
| console | Local control plane and dashboard | Not directly integrated: the Console reaches relays through the daemon's client |

## Docs

- [Wire contract, section 6](https://github.com/viewportai/relay/blob/main/docs/reference/wire-protocol.mdx): registration, viewer side, auth and limits, close codes
- [DESIGN.md](https://github.com/viewportai/relay/blob/main/DESIGN.md): API, module map, decisions and the registration proof vector
- [docs.getviewport.com/relay](https://docs.getviewport.com/relay): being updated for this release; some pages still
  describe the older Redis-backed relay, so the in-repo docs above win where they differ

## Status

v0.1.0, released 2026-11-29 on npm as `@viewportai/relay`; see CHANGELOG for known limits.

| Area | Status |
|---|---|
| Wire v1 relay side: registration proof, viewer attach, multiplexing, hub replacement | Built |
| Token admission, open admission for loopback development | Built |
| Limits and backpressure: caps, upgrade rate, per-viewer accounting, daemon hard cap, backoff | Built |
| `viewport-relay` CLI, TLS, `/health`, `/metrics` | Built |
| `@viewportai/relay/testing`: `testRelay()`, fake daemon and viewer | Built |
| Examples (5, run in `make check`) | Built |
| Adversarial security review of the limits | In review |
| Container image (manual build-only workflow, last run green; runtime and healthcheck not verified) | Planned |
| Multi-instance relays behind a shared backplane | Planned |
| npm release (0.1.0) | Built |

## License

Apache-2.0. See [LICENSE](https://github.com/viewportai/relay/tree/main/LICENSE).
