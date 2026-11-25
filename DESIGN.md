# Viewport Relay: design

Status: In development. Target `0.2.0`. Wire contract: `docs/reference/wire-protocol.mdx` (copy of the daemon's,
which is the source; `make check` diffs them when both repos sit side by side).

## 0. What it is

A small WebSocket router that lets viewers reach daemons on other machines. Token auth by default, no hosted
service, no database. It routes ciphertext: authorization to watch or control a daemon is the daemon's decision.

## 1. Quickstart

```bash
npx @viewportai/relay --token "$(openssl rand -hex 32)"     # listens on 127.0.0.1:7072; the token admits daemons and viewers
docker run -p 7072:7072 -e VIEWPORT_RELAY_TOKEN=... ghcr.io/viewportai/relay
```

```ts
import { createRelay, tokenAdmission } from "@viewportai/relay";

const relay = createRelay();                                  // tokenAdmission() reading VIEWPORT_RELAY_TOKEN
await relay.listen({ port: 7072, host: "0.0.0.0" });

// separate token lists per role
createRelay({ admission: tokenAdmission({ daemons: [daemonToken], viewers: [viewerToken] }) });
```

Tests and examples run daemon, relay and viewer in one process:

```ts
import { createRelay, openAdmission } from "@viewportai/relay";
const relay = createRelay({ admission: openAdmission() });   // only allowed on loopback
const { url } = await relay.listen({ port: 0 });
```

## 2. Concepts

| Concept | Meaning |
|---|---|
| Hub | One daemon's routing point. Hub id = `daemon_id`, proven by the daemon's key at registration (wire 6.1) |
| Admission | Decides whether a socket may use the relay: `tokenAdmission()` default (reads `VIEWPORT_RELAY_TOKEN`), `openAdmission()` for loopback dev, or any function |
| Connection | A viewer socket attached to a hub, multiplexed onto the daemon socket by a 4-byte `conn` id |
| Limits | Message size, buffered bytes, connections per IP / hub / total, upgrade rate |

## 3. API

```ts
createRelay(options: {
  admission?: Admission;                 // tokenAdmission(): VIEWPORT_RELAY_TOKEN admits both roles
  limits?: Partial<RelayLimits>;          // wire 6.3 defaults
  trustedProxies?: string[];              // X-Forwarded-For honoured only from these
  adminToken?: string;                    // enables /metrics
  logger?: Logger; clock?: Clock;
}): Relay
interface Relay { listen(opts): Promise<{ url: string; port: number }>; handleUpgrade(req, socket, head): void; stats(): RelayStats; close(): Promise<void> }
type Admission = (req: { role: "daemon" | "viewer"; token: string | undefined; hub?: string; ip: string }) =>
  Promise<{ ok: true; principal?: string } | { ok: false; code: "relay.unauthorized" | "relay.forbidden" }>;
```

```ts
tokenAdmission(options?: { token?: string; daemons?: string[]; viewers?: string[] }): Admission  // token: both roles
openAdmission(): Admission                                                                      // loopback only
```

CLI `viewport-relay` with flags or env `VIEWPORT_RELAY_*` (`TOKEN`, `DAEMON_TOKENS`, `VIEWER_TOKENS`, `HOST`,
`PORT`, `ADMIN_TOKEN`, `TRUSTED_PROXIES`, `TLS_CERT`, `TLS_KEY`, limit overrides). `--token` admits both roles.
Default port 7072 (daemon 7070, Console 7071). It refuses to start with no token unless bound to loopback with
`--open`. Tokens are RFC 7230 `token` characters. The relay echoes only `viewport.relay.v1` as the WebSocket
subprotocol. `relay.rate_limited` status frames carry `retry_after_ms`.

## 4. Module map

```
src/index.ts         createRelay, types
src/relay.ts         hub registry, connection multiplexing, backpressure
src/register.ts      challenge, X25519 proof check (node:crypto)
src/admission.ts     tokenAdmission (constant-time compare over SHA-256 digests), openAdmission
src/http.ts          /health, /metrics (admin token), 404 (ported split from owner-wip/2026 fc572ee)
src/upgrade.ts       upgrade pipeline: rate limit, caps, path, auth, admit (same commit)
src/limits.ts        fixed window and token bucket limiters (kept from 0.1)
src/security.ts      trusted proxy IP resolution, constant-time compare (kept)
src/frames.ts        daemon socket binary framing
src/cli.ts           viewport-relay
src/testing/         testRelay() (exported as @viewportai/relay/testing), fake daemon and viewer sockets
```

## 5. Removed from 0.1.0, and why

| Removed | Why |
|---|---|
| Admission by `POST SERVER_URL/api/runtime/internal/relay/validate`, JWT claims, mTLS to server | Hosted control plane. Replaced by `Admission` |
| `server` backplane (presence and bus through the control plane), internal API client | Hosted |
| Redis backplane and cross-relay redirects | Tied to the hosted workspace model and the old frames. Multi-instance is Planned behind a `Backplane` interface; history keeps the code |
| Old frames (`relay_key_exchange_*`, `relay_pairing_*`, `e2ee` v2, session-events plaintext fan-out, presence) | Bound to the old, unsound E2EE and to plaintext session events. Replaced by wire v1 |
| Managed executor proxy (`viewport.worker_transport.*`) | Hosted |
| Product-event hub (owner-wip/2026 21654e2) | Hosted invalidation channel; its patterns (read-only viewer, caps, fail closed) inform limits |

## 6. Decisions

- One process, in-memory state. Restart drops connections; daemons and viewers reconnect with backoff.
- The relay never parses `data` bodies. Hub ownership is proven, so a token holder cannot hijack another daemon's
  hub, and pairing goes through the daemon's key, so a malicious relay can deny service but cannot read or pair.

## Build status

- [x] image.yml neutralized (manual trigger, push input defaults to false)
- [x] DESIGN.md, wire contract copy
- [ ] Rewrite to wire v1 (register, multiplex, admission), port HTTP/upgrade split
- [ ] Tooling: pnpm, biome, tsup, Makefile, CI on Node 22/24
- [ ] Docs, examples, hygiene, CHANGELOG
- [ ] Adversarial review clean
