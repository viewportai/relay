/**
 * route-bytes: a relay with token admission, one daemon that registers its hub with a real X25519 proof, and one
 * viewer that attaches by hub id. The relay forwards opaque bytes both ways; in production they are Noise
 * ciphertext it cannot read. The daemon and viewer here are the fakes from `@viewportai/relay/testing`.
 */
import assert from "node:assert/strict";

// #region readme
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
// #endregion

assert.equal(frame.conn, conn);
assert.equal(reply.toString(), "ciphertext from the daemon");
