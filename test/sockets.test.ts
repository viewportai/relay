import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import net, { type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { openAdmission, tokenAdmission } from "../src/admission.js";
import { createRelay, type Relay } from "../src/relay.js";
import { SocketGuard } from "../src/sockets.js";
import { connectDaemon } from "../src/testing/index.js";
import { sleep, until } from "./helpers.js";

// A made-up test value, not a real credential.
const TOKEN = "test-token-for-socket-caps-0123456789";
const HALF_REQUEST = "GET /v1/daemon HTTP/1.1\r\nHost: relay.test\r\n"; // headers never finish

let relay: Relay | undefined;
const clients: Socket[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.destroy();
  await relay?.close();
  relay = undefined;
});

/** A raw TCP client; `closed` turns true once the relay drops it. */
function dial(host: string, port: number, send?: string): { socket: Socket; closed: () => boolean } {
  const socket = net.connect({ host, port });
  let closed = false;
  socket.on("error", () => {});
  socket.resume(); // read, so the relay's close (and a 408) is seen
  socket.on("close", () => {
    closed = true;
  });
  if (send !== undefined) socket.on("connect", () => socket.write(send));
  clients.push(socket);
  return { socket, closed: () => closed };
}

const pending = (r: Relay) => (r as unknown as { guard: SocketGuard }).guard.pending;

let ipv6 = false;
beforeAll(async () => {
  const server = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "::", resolve);
    });
    const port = (server.address() as net.AddressInfo).port;
    await new Promise<void>((resolve, reject) => {
      const c = net.connect({ host: "::1", port }, () => {
        c.destroy();
        resolve();
      });
      c.once("error", reject);
    });
    ipv6 = true;
  } catch {
    ipv6 = false;
  } finally {
    server.close();
  }
});

describe("pre-upgrade socket caps", () => {
  // Two peers on one host: the flood from ::1, the honest daemon from 127.0.0.1, both into a dual-stack listener.
  test("idle half-requests from one IP past maxPendingSocketsPerIp are destroyed; an honest daemon still connects", async (ctx) => {
    // Locally a host without IPv6 loopback skips this; on CI it must run, so a missing ::1 fails it.
    if (!ipv6) {
      if (process.env.CI) throw new Error("CI needs IPv6 loopback (::1) for the per-IP socket cap test");
      ctx.skip();
    }
    relay = createRelay({
      admission: tokenAdmission({ token: TOKEN }),
      publicUrl: "ws://relay.test",
      limits: { maxPendingSocketsPerIp: 4, headersTimeoutMs: 30_000 },
    });
    const { port, origin } = await relay.listen({ port: 0, host: "::" });
    const flood = Array.from({ length: 12 }, () => dial("::1", port, HALF_REQUEST));
    await until(() => flood.filter((f) => f.closed()).length >= 8);
    await sleep(200);
    expect(flood.filter((f) => f.closed()).length).toBe(8); // the first 4 are held, every later one dropped
    expect(pending(relay)).toBe(4);
    const daemon = await connectDaemon(`ws://127.0.0.1:${port}`, { origin, token: TOKEN });
    try {
      expect(relay.stats().daemons).toBe(1);
      expect(pending(relay)).toBe(4); // the daemon's socket is a session now, counted by the session caps
    } finally {
      daemon.ws.terminate();
    }
    for (const f of flood) f.socket.destroy();
    await until(() => pending(relay!) === 0); // counts are released on close
  });

  test("past maxPendingSockets new sockets are destroyed; closing the held ones frees room", async () => {
    relay = createRelay({
      admission: openAdmission(),
      limits: { maxPendingSockets: 3, maxPendingSocketsPerIp: 100, headersTimeoutMs: 30_000 },
    });
    const { port, origin } = await relay.listen({ port: 0, host: "127.0.0.1" });
    const held = Array.from({ length: 3 }, () => dial("127.0.0.1", port, HALF_REQUEST));
    await until(() => pending(relay!) === 3);
    const more = Array.from({ length: 3 }, () => dial("127.0.0.1", port, HALF_REQUEST));
    await until(() => more.every((f) => f.closed()));
    expect(held.some((f) => f.closed())).toBe(false);
    await expect(connectDaemon(`ws://127.0.0.1:${port}`, { origin })).rejects.toThrow();
    for (const f of held) f.socket.destroy();
    await until(() => pending(relay!) === 0);
    const daemon = await connectDaemon(`ws://127.0.0.1:${port}`, { origin });
    expect(relay.stats().daemons).toBe(1);
    daemon.ws.terminate();
  });

  test("a socket that never finishes its headers is closed after headersTimeoutMs; a prompt request is answered", async () => {
    relay = createRelay({ admission: openAdmission(), limits: { headersTimeoutMs: 300 } });
    const { port } = await relay.listen({ port: 0, host: "127.0.0.1" });
    const silent = dial("127.0.0.1", port);
    const half = dial("127.0.0.1", port, HALF_REQUEST);
    await until(() => silent.closed() && half.closed(), 5_000);
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    await until(() => pending(relay!) === 0, 10_000); // the keep-alive socket goes too
  });

  test("TLS: a socket that never starts its handshake is closed after headersTimeoutMs", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vpr-tls-"));
    try {
      const keyFile = path.join(dir, "key.pem");
      const certFile = path.join(dir, "cert.pem");
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          keyFile,
          "-out",
          certFile,
          "-days",
          "1",
          "-subj",
          "/CN=127.0.0.1",
        ],
        { stdio: "ignore" },
      );
      relay = createRelay({ admission: openAdmission(), limits: { headersTimeoutMs: 300 } });
      const { port } = await relay.listen({
        port: 0,
        host: "127.0.0.1",
        tls: { cert: await fs.readFile(certFile), key: await fs.readFile(keyFile) },
      });
      const silent = dial("127.0.0.1", port);
      await until(() => pending(relay!) === 1);
      await until(() => silent.closed(), 5_000);
      await until(() => pending(relay!) === 0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("refused sockets: the metric counts every one, the log writes one line per IP key per window", async () => {
    const lines: { message: string; fields?: Record<string, unknown> }[] = [];
    const logger = {
      debug() {},
      info() {},
      warn: (message: string, fields?: Record<string, unknown>) => lines.push({ message, fields }),
      error() {},
    };
    let now = 1_000_000;
    relay = createRelay({
      admission: openAdmission(),
      logger,
      clock: { now: () => now },
      limits: { maxPendingSockets: 100, maxPendingSocketsPerIp: 1, headersTimeoutMs: 30_000 },
    });
    const { port } = await relay.listen({ port: 0, host: "127.0.0.1" });
    dial("127.0.0.1", port, HALF_REQUEST);
    await until(() => pending(relay!) === 1);
    const N = 40;
    const refused = Array.from({ length: N }, () => dial("127.0.0.1", port));
    await until(() => refused.every((f) => f.closed()));
    const counters = (relay as unknown as { counters: Map<string, number> }).counters;
    expect(counters.get('relay_sockets_refused_total{reason="cap_ip"}')).toBe(N);
    const refusedLines = () => lines.filter((l) => l.message === "socket_refused");
    expect(refusedLines()).toHaveLength(1);
    expect(refusedLines()[0]!.fields).toEqual({ reason: "cap_ip", ip: "127.0.0.1" });
    // The window closes: the heartbeat's sweep writes one summary carrying the rest, so the log still adds up to N.
    now += 60_000;
    (relay as unknown as { heartbeat(): void }).heartbeat();
    expect(refusedLines()).toHaveLength(2);
    expect(refusedLines()[1]!.fields).toMatchObject({ reason: "cap_ip", suppressed: N - 1 });
  });
});

describe("SocketGuard", () => {
  const fake = (remoteAddress: string, remotePort: number) => {
    const s = new EventEmitter() as EventEmitter & { remoteAddress: string; remotePort: number; destroyed: boolean };
    s.remoteAddress = remoteAddress;
    s.remotePort = remotePort;
    s.destroyed = false;
    (s as unknown as { destroy(): void }).destroy = () => {
      s.destroyed = true;
      s.emit("close");
    };
    return s as unknown as Socket & { destroyed: boolean };
  };

  test("caps per IP key (IPv6 /64) and in total, exempts trusted proxies per IP, releases on close and settle", () => {
    const refused: string[] = [];
    const guard = new SocketGuard({
      maxPendingPerIp: 2,
      maxPending: 5,
      exempt: (ip) => ip === "10.0.0.9",
      refused: (reason) => refused.push(reason),
    });
    const a1 = fake("2001:db8::1", 1);
    const a2 = fake("2001:db8::2", 2);
    const a3 = fake("2001:db8:0:0:ffff::3", 3); // same /64
    expect(guard.admit(a1)).toBe(true);
    expect(guard.admit(a2)).toBe(true);
    expect(guard.admit(a3)).toBe(false);
    expect(a3.destroyed).toBe(true);
    expect(refused).toEqual(["cap_ip"]);
    // A trusted proxy carries many clients: no per-IP cap, but the total still binds.
    const p = [fake("10.0.0.9", 4), fake("10.0.0.9", 5), fake("10.0.0.9", 6)];
    for (const s of p) expect(guard.admit(s)).toBe(true);
    expect(guard.pending).toBe(5);
    expect(guard.admit(fake("192.0.2.1", 7))).toBe(false);
    expect(refused).toEqual(["cap_ip", "cap_total"]);
    // Settling (became a session) and closing both free a slot exactly once.
    guard.settle(a1);
    a1.emit("close");
    expect(guard.pending).toBe(4);
    expect(guard.admit(fake("2001:db8::4", 8))).toBe(true);
    (a2 as unknown as { destroy(): void }).destroy();
    a2.emit("close");
    expect(guard.pending).toBe(4);
  });
});
