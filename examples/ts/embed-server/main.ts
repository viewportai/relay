/**
 * embed-server: mount the relay on an HTTP server you already run. `handleUpgrade` takes the WebSocket upgrades,
 * `handleRequest` serves `/health` and `/metrics` (admin token), and your own routes stay yours. `publicUrl` is the
 * URL daemons dial; its origin binds every registration proof, so set it to exactly what daemons will use.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRelay, tokenAdmission } from "@viewportai/relay";
import { connectDaemon } from "@viewportai/relay/testing";

// Fresh random tokens per run, like `openssl rand -hex 32`: never hardcode one.
const token = randomBytes(32).toString("hex");
const adminToken = randomBytes(32).toString("hex");

// On your own server the relay's caps only see sockets that reach the upgrade. Bound the rest yourself: header and
// request timeouts, a socket cap, and (not shown) a per-IP count on "connection". See SECURITY.md, Known limits.
const server = createServer({ headersTimeout: 10_000, requestTimeout: 20_000 });
server.maxConnections = 2_500;
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as AddressInfo).port;
const base = `http://127.0.0.1:${port}`;

// #region embed
const relay = createRelay({
  admission: tokenAdmission({ token }),
  publicUrl: `ws://127.0.0.1:${port}`, // e.g. wss://relay.example behind your TLS terminator
  adminToken,
});
// handleUpgrade takes over every upgrade it is given (404 for paths that are not the relay's): route by path first.
server.on("upgrade", (req, socket, head) => {
  if (req.url?.startsWith("/v1/daemon") || req.url?.startsWith("/v1/viewer")) relay.handleUpgrade(req, socket, head);
  else socket.destroy(); // or hand it to your own WebSocket server
});
server.on("request", (req, res) => {
  if (req.url === "/app") return void res.end("your own route\n");
  relay.handleRequest(req, res); // /health, /metrics, 404
});
// #endregion

const daemon = await connectDaemon(`ws://127.0.0.1:${port}`, { origin: relay.origin!, token });

// #region probe
const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers });
console.log(`GET /app      ${(await (await get("/app")).text()).trim()}`);
console.log(`GET /health   ${await (await get("/health")).text()}`);
console.log(`GET /metrics  ${(await get("/metrics")).status} without the admin token`);
const metrics = await (await get("/metrics", { authorization: `Bearer ${adminToken}` })).text();
for (const line of metrics.split("\n").filter((l) => /^relay_(hubs|connections|upgrades_total)/.test(l))) {
  console.log(`  ${line}`);
}
// #endregion

assert.match(metrics, /^relay_hubs 1$/m);
daemon.close();
await relay.close();
await new Promise<void>((resolve) => server.close(() => resolve()));
