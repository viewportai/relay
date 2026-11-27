/**
 * test-helpers: `testRelay()` from `@viewportai/relay/testing` runs a real relay on loopback with fake daemons and
 * viewers that speak wire contract v1, for testing your own daemon or viewer client. Here a second daemon with
 * the same key replaces the first (a reconnect): the old socket is closed with 4009 and the viewer hears the hub
 * go offline and come back on a new connection.
 */
import assert from "node:assert/strict";
import { testRelay } from "@viewportai/relay/testing";

// #region test-relay
const relay = await testRelay(); // loopback, ephemeral port, openAdmission()
const first = await relay.daemon();
const viewer = await relay.viewer(first.hub);
await viewer.online();
await first.nextOpen();

const second = await relay.daemon({ key: first.key }); // same identity reconnects
const { code, reason } = await first.closed;
console.log(`old daemon socket closed: ${code} ${reason}`);
console.log(`viewer hears:             ${await viewer.nextStatus()}, ${await viewer.nextStatus()}`);
const { conn } = await second.nextOpen();
console.log(`new daemon socket:        conn ${conn} for the same viewer`);
await relay.close();
// #endregion

assert.equal(code, 4009);
