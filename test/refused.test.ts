import { createServer, type Server } from "node:http";
import net from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { createRelay, openAdmission, type Relay, tokenAdmission } from "../src/index.js";
import { daemonKey, type TestRelay, testRelay } from "../src/testing/index.js";
import { sleep, TOKEN } from "./helpers.js";

let r: TestRelay | undefined;
afterEach(async () => {
  await r?.close();
  r = undefined;
});

/** Complete a WebSocket handshake by hand, then write `frame` as the next bytes. Resolves with the 101 head. */
function handshakeThen(port: number, path: string, frame: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let head = "";
    socket.setTimeout(5_000, () => {
      socket.destroy();
      reject(new Error("timeout"));
    });
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      if (head.includes("\r\n\r\n")) return;
      head += chunk.toString("latin1");
      if (head.includes("\r\n\r\n")) {
        socket.write(frame);
        setTimeout(() => {
          socket.destroy();
          resolve(head.split("\r\n")[0]!);
        }, 100);
      }
    });
    socket.write(
      `GET ${path} HTTP/1.1\r\nHost: a\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
        "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
        "Sec-WebSocket-Protocol: viewport.relay.v1\r\n\r\n",
    );
  });
}

const UNMASKED = Buffer.from([0x82, 0x01, 0x00]); // binary, length 1, no mask bit: a protocol error from a client
// Binary, masked, 64-bit length of 2^40: past maxPayload before any body arrives.
const OVERSIZED = Buffer.concat([Buffer.from([0x82, 0xff, 0, 0, 0x01, 0, 0, 0, 0, 0]), Buffer.alloc(4)]);

const health = async (port: number) => (await fetch(`http://127.0.0.1:${port}/health`)).status;

describe("a refused socket that keeps talking cannot crash the relay", () => {
  test("standalone: an unmasked or oversized frame after 4001 or 4008; /health still answers", async () => {
    r = await testRelay({ admission: tokenAdmission({ token: TOKEN }) });
    const port = Number(new URL(r.url).port);
    const hub = daemonKey().hub;
    for (const frame of [UNMASKED, OVERSIZED]) {
      expect(await handshakeThen(port, `/v1/viewer?hub=${hub}`, frame)).toBe("HTTP/1.1 101 Switching Protocols");
      expect(await handshakeThen(port, "/v1/daemon", frame)).toBe("HTTP/1.1 101 Switching Protocols");
    }
    await sleep(50);
    expect(await health(port)).toBe(200);
    await r.close();
    // 4008: the hub's only viewer slot is taken.
    r = await testRelay({ limits: { maxViewersPerHub: 1 } });
    const port2 = Number(new URL(r.url).port);
    const daemon = await r.daemon();
    const first = await r.viewer(daemon.hub);
    await first.online();
    for (const frame of [UNMASKED, OVERSIZED]) {
      expect(await handshakeThen(port2, `/v1/viewer?hub=${daemon.hub}`, frame)).toBe(
        "HTTP/1.1 101 Switching Protocols",
      );
    }
    await sleep(50);
    expect(await health(port2)).toBe(200);
    expect(r.relay.stats().viewers).toBe(1);
  });

  test("embedded handleUpgrade: the host server survives the same frames", async () => {
    const relay: Relay = createRelay({ admission: tokenAdmission({ token: TOKEN }), publicUrl: "ws://127.0.0.1:1" });
    const server: Server = createServer((req, res) => relay.handleRequest(req, res));
    server.on("upgrade", (req, socket, head) => relay.handleUpgrade(req, socket, head));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      for (const frame of [UNMASKED, OVERSIZED]) {
        expect(await handshakeThen(port, `/v1/viewer?hub=${daemonKey().hub}`, frame)).toBe(
          "HTTP/1.1 101 Switching Protocols",
        );
      }
      await sleep(50);
      expect(await health(port)).toBe(200);
    } finally {
      await relay.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("open admission refusing a page origin (4003) is covered the same way", async () => {
    const relay = createRelay({ admission: openAdmission() });
    const { port } = await relay.listen({ port: 0 });
    try {
      const socket = net.connect(port, "127.0.0.1");
      socket.on("error", () => {});
      await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
      socket.write(
        `GET /v1/viewer?hub=${daemonKey().hub} HTTP/1.1\r\nHost: a\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
          "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nOrigin: https://evil.example\r\n\r\n",
      );
      await new Promise<void>((resolve) => socket.once("data", () => resolve()));
      socket.write(UNMASKED);
      await sleep(100);
      socket.destroy();
      expect(await health(port)).toBe(200);
    } finally {
      await relay.close();
    }
  });
});
