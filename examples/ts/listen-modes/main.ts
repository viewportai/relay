/**
 * listen-modes: where the relay may listen. Off loopback (a server behind a TLS terminator) it needs `publicUrl`,
 * the URL daemons dial, because that origin binds every registration proof; without it `listen` refuses before
 * binding anything. The configured relay below listens on loopback only, so running the example exposes no port.
 * On loopback `openAdmission()` admits anyone, for local development only.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRelay, openAdmission, tokenAdmission } from "@viewportai/relay";
import { connectDaemon } from "@viewportai/relay/testing";

const token = randomBytes(32).toString("hex"); // a fresh random token per run, like `openssl rand -hex 32`

const refused = await createRelay({ admission: tokenAdmission({ token }) })
  .listen({ port: 0, host: "0.0.0.0" })
  .then(
    () => "started",
    (error: Error) => error.message,
  );
console.log(`off loopback, no publicUrl: ${refused}`);

// #region public
const relay = createRelay({
  admission: tokenAdmission({ token }), // the default, tokenAdmission(), reads VIEWPORT_RELAY_TOKEN
  publicUrl: "wss://relay.example", // what daemons dial; required off loopback
});
// In production: listen({ port: 7072, host: "0.0.0.0" }). Here loopback, so the example opens no public port.
const { port, origin } = await relay.listen({ port: 0, host: "127.0.0.1" });
// #endregion

// The TLS terminator's hop: the daemon reaches the relay directly but proves its key for the public origin.
const daemon = await connectDaemon(`ws://127.0.0.1:${port}`, { origin, token });
console.log(`public relay:               origin ${origin}, hub ${daemon.hub.slice(0, 12)}... registered`);

// #region open
const dev = createRelay({ admission: openAdmission() }); // loopback only; refuses proxied requests
const { url } = await dev.listen({ port: 0 });
// #endregion
console.log(`loopback dev relay:         ${url.replace(/:\d+$/, ":<port>")}, no token`);

assert.match(refused, /publicUrl/);
assert.equal(origin, "wss://relay.example");
daemon.close();
await relay.close();
await dev.close();
