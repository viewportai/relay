/**
 * separate-tokens: one token list for daemons, another for viewers. A viewer token cannot register a daemon
 * (4003), an unknown token gets nothing (4001), and a viewer that attaches before its daemon hears
 * `relay.hub_offline`, then `relay.hub_online` once the daemon registers. Relay tokens decide who may use the
 * relay; access to a daemon is the daemon's own decision, made end to end.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRelay, tokenAdmission } from "@viewportai/relay";
import { connectDaemon, connectViewer, daemonKey } from "@viewportai/relay/testing";

// Fresh random tokens per run, like `openssl rand -hex 32`: never hardcode one.
const daemonToken = randomBytes(32).toString("hex");
const viewerToken = randomBytes(32).toString("hex");
const stranger = randomBytes(32).toString("hex");

// #region tokens
const relay = createRelay({ admission: tokenAdmission({ daemons: [daemonToken], viewers: [viewerToken] }) });
const { url, origin } = await relay.listen({ port: 0 });
// #endregion

const refused = async (attempt: Promise<unknown>) => {
  try {
    await attempt;
    return "admitted";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

// #region refusals
console.log(`viewer token as daemon: ${await refused(connectDaemon(url, { origin, token: viewerToken }))}`);
console.log(`unknown token:          ${await refused(connectDaemon(url, { origin, token: stranger }))}`);
// #endregion

// #region offline-online
const key = daemonKey(); // the daemon's identity; its hub id is derived from the public key
const viewer = await connectViewer(url, key.hub, { token: viewerToken, tokenIn: "protocol" }); // browser form
console.log(`viewer before daemon:   ${await viewer.nextStatus()}`);
const daemon = await connectDaemon(url, { origin, token: daemonToken, key });
console.log(`after daemon registers: ${await viewer.nextStatus()}`);
// #endregion

assert.equal(daemon.hub, key.hub);
viewer.close();
daemon.close();
await relay.close();
