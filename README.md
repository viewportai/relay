# Viewport Relay

Status: **In development** (not published). Connects Viewport daemons on many machines to viewers anywhere.
A small WebSocket router with token auth that routes end-to-end encrypted channels it cannot read.
Contract: [wire protocol section 6](docs/reference/wire-protocol.mdx).

## Run it

```bash
viewport-relay --token "$(openssl rand -hex 32)"           # 127.0.0.1:7072; the token admits daemons and viewers
viewport-relay --host 0.0.0.0 --public-url wss://relay.example \
  --daemon-token "$DAEMON_TOKEN" --viewer-token "$VIEWER_TOKEN" --admin-token "$ADMIN_TOKEN"
viewport-relay --open                                       # no tokens, loopback only (development)
```

Every flag has a `VIEWPORT_RELAY_*` env twin (`viewport-relay --help`). `--public-url` is the URL daemons dial: its
origin binds every registration proof, so it must match exactly (`wss://relay.example`, no path).

## Use it as a library

```ts
import { createRelay, tokenAdmission } from "@viewportai/relay";

const relay = createRelay({
  admission: tokenAdmission({ daemons: [daemonToken], viewers: [viewerToken] }),
  publicUrl: "wss://relay.example",
});
await relay.listen({ host: "0.0.0.0", port: 7072 });
```

## Test with it

```ts
import { testRelay } from "@viewportai/relay/testing";

const relay = await testRelay();                // loopback, ephemeral port, openAdmission()
const daemon = await relay.daemon();            // registers with a real X25519 proof
const viewer = await relay.viewer(daemon.hub);
await viewer.online();
const { conn } = await daemon.nextOpen();
viewer.send(new Uint8Array([1, 2, 3]));         // arrives as daemon.nextFrame(): { op: 0x11, conn, body }
await relay.close();
```

## What it guarantees

- A daemon owns its hub by proving its X25519 key on every registration, bound to this relay's origin. A token
  holder cannot take another daemon's hub, and a relay cannot replay a daemon's answer elsewhere.
- Relay tokens decide who may use the relay. They never grant access to a daemon; the daemon decides that.
- The relay never parses channel bodies. It sees hub ids, connection counts, sizes and timing.

## Develop

```bash
make setup && make check    # lint, types, tests with coverage, build + publint + attw, contract diff
```

Apache-2.0. Security reports: see [SECURITY.md](SECURITY.md).
