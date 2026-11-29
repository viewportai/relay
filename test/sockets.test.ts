import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import net, { type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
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
  test("past maxPendingSocketsPerIp the oldest of that IP's pending sockets is evicted; other IPs are untouched", async (ctx) => {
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
    expect(flood.filter((f) => f.closed()).length).toBe(8); // each newcomer evicts the oldest: the last 4 are held
    expect(flood.slice(8).some((f) => f.closed())).toBe(false);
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

  test("past maxPendingSockets the oldest pending socket anywhere is evicted, so a newcomer still connects", async () => {
    relay = createRelay({
      admission: openAdmission(),
      limits: { maxPendingSockets: 3, maxPendingSocketsPerIp: 100, headersTimeoutMs: 30_000 },
    });
    const { port, origin } = await relay.listen({ port: 0, host: "127.0.0.1" });
    const held = Array.from({ length: 3 }, () => dial("127.0.0.1", port, HALF_REQUEST));
    await until(() => pending(relay!) === 3);
    const more = Array.from({ length: 3 }, () => dial("127.0.0.1", port, HALF_REQUEST));
    await until(() => held.every((f) => f.closed()));
    await sleep(100);
    expect(more.some((f) => f.closed())).toBe(false);
    expect(pending(relay)).toBe(3);
    const daemon = await connectDaemon(`ws://127.0.0.1:${port}`, { origin });
    expect(relay.stats().daemons).toBe(1);
    expect(more.filter((f) => f.closed()).length).toBe(1); // the daemon's socket evicted the oldest of these
    daemon.ws.terminate();
  });

  test("20 idle sockets that reconnect on close cannot lock a token holder on the same IP out", async () => {
    relay = createRelay({ admission: tokenAdmission({ token: TOKEN }) }); // defaults: 16 pending per IP, 10 s
    const { port, origin } = await relay.listen({ port: 0, host: "127.0.0.1" });
    let stop = false;
    let reconnects = 0;
    const attacker = () => {
      if (stop) return;
      const socket = net.connect({ host: "127.0.0.1", port });
      socket.on("error", () => {});
      socket.resume();
      socket.on("close", () => {
        reconnects++;
        setImmediate(attacker);
      });
      clients.push(socket);
    };
    try {
      for (let i = 0; i < 20; i++) attacker();
      await until(() => reconnects >= 20);
      let attempts = 0;
      let daemon: Awaited<ReturnType<typeof connectDaemon>> | undefined;
      while (!daemon && attempts < 10) {
        attempts++;
        daemon = await connectDaemon(`ws://127.0.0.1:${port}`, { origin, token: TOKEN }).catch(() => undefined);
        if (!daemon) await sleep(500);
      }
      expect(daemon).toBeDefined();
      expect(attempts).toBeLessThanOrEqual(3);
      expect(relay.stats().daemons).toBe(1);
      daemon!.ws.terminate();
    } finally {
      stop = true;
      for (const c of clients.splice(0)) c.destroy();
    }
  }, 20_000);

  test("a socket that keeps sending /health is closed: responses carry Connection: close, and a hard lifetime backs it", async () => {
    relay = createRelay({ admission: openAdmission(), limits: { headersTimeoutMs: 500, registerTimeoutMs: 500 } });
    const { port } = await relay.listen({ port: 0, host: "127.0.0.1" });
    const health = dial("127.0.0.1", port, "GET /health HTTP/1.1\r\nHost: relay.test\r\n\r\n");
    let response = "";
    health.socket.on("data", (chunk: Buffer) => {
      response += chunk.toString("latin1");
    });
    const tick = setInterval(() => {
      if (!health.closed()) health.socket.write("GET /health HTTP/1.1\r\nHost: relay.test\r\n\r\n");
    }, 400);
    try {
      await until(() => health.closed(), 1_500); // lifetime here: headersTimeoutMs + registerTimeoutMs = 1 s
      expect(response).toMatch(/^HTTP\/1\.1 200/);
      expect(response.toLowerCase()).toContain("connection: close");
      await until(() => pending(relay!) === 0);
    } finally {
      clearInterval(tick);
    }
  });

  test("a socket that never finishes its headers is closed after headersTimeoutMs; a prompt request is answered", async () => {
    relay = createRelay({ admission: openAdmission(), limits: { headersTimeoutMs: 300 } });
    const { port } = await relay.listen({ port: 0, host: "127.0.0.1" });
    const silent = dial("127.0.0.1", port);
    const half = dial("127.0.0.1", port, HALF_REQUEST);
    await until(() => silent.closed() && half.closed(), 5_000);
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    await until(() => pending(relay!) === 0); // no keep-alive: the response closed the socket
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

  test("evicted sockets: the metric counts every one, the log writes one line per IP key per window", async () => {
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
    const counters = () => (relay as unknown as { counters: Map<string, number> }).counters;
    dial("127.0.0.1", port, HALF_REQUEST);
    await until(() => pending(relay!) === 1);
    const N = 40;
    for (let i = 0; i < N; i++) {
      // One at a time, so each newcomer evicts the one before it.
      const next = dial("127.0.0.1", port);
      await new Promise((resolve) => next.socket.once("connect", resolve));
      await until(() => counters().get('relay_sockets_evicted_total{reason="cap_ip"}') === i + 1);
    }
    expect(pending(relay)).toBe(1);
    const refusedLines = () => lines.filter((l) => l.message === "socket_evicted");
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

  test("evicts the oldest per IP key (IPv6 /64) and in total, exempts trusted proxies per IP, releases on close and settle", () => {
    const evicted: string[] = [];
    const guard = new SocketGuard({
      maxPendingPerIp: 2,
      maxPending: 5,
      lifetimeMs: 60_000,
      exempt: (ip) => ip === "10.0.0.9",
      evicted: (reason) => evicted.push(reason),
    });
    const a1 = fake("2001:db8::1", 1);
    const a2 = fake("2001:db8::2", 2);
    const a3 = fake("2001:db8:0:0:ffff::3", 3); // same /64
    expect(guard.admit(a1)).toBe(true);
    expect(guard.admit(a2)).toBe(true);
    expect(guard.admit(a3)).toBe(true); // the newcomer gets in; the /64's oldest goes
    expect([a1.destroyed, a2.destroyed, a3.destroyed]).toEqual([true, false, false]);
    expect(evicted).toEqual(["cap_ip"]);
    expect(guard.pending).toBe(2);
    // A trusted proxy carries many clients: no per-IP cap, but the total still binds.
    const p = [fake("10.0.0.9", 4), fake("10.0.0.9", 5), fake("10.0.0.9", 6)];
    for (const s of p) expect(guard.admit(s)).toBe(true);
    expect(guard.pending).toBe(5);
    expect(evicted).toEqual(["cap_ip"]);
    const b = fake("192.0.2.1", 7);
    expect(guard.admit(b)).toBe(true); // total full: the oldest anywhere (a2) goes
    expect(a2.destroyed).toBe(true);
    expect(evicted).toEqual(["cap_ip", "cap_total"]);
    expect(guard.pending).toBe(5);
    // Settling (became a session) and closing both free a slot exactly once; a settled socket is never evicted.
    guard.settle(a3);
    a3.emit("close");
    expect(guard.pending).toBe(4);
    expect(guard.admit(fake("2001:db8::4", 8))).toBe(true);
    expect(guard.pending).toBe(5);
    (p[1] as unknown as { destroy(): void }).destroy();
    expect(guard.pending).toBe(4);
    expect(a3.destroyed).toBe(false);
    expect(evicted).toEqual(["cap_ip", "cap_total"]);
  });

  test("a pending socket is destroyed at the end of its lifetime; a settled one is not", () => {
    vi.useFakeTimers();
    try {
      const evicted: string[] = [];
      const guard = new SocketGuard({
        maxPendingPerIp: 16,
        maxPending: 512,
        lifetimeMs: 1_000,
        exempt: () => false,
        evicted: (reason) => evicted.push(reason),
      });
      const idle = fake("192.0.2.1", 1);
      const settled = fake("192.0.2.1", 2);
      guard.admit(idle);
      guard.admit(settled);
      guard.settle(settled);
      vi.advanceTimersByTime(999);
      expect(idle.destroyed).toBe(false);
      vi.advanceTimersByTime(1);
      expect([idle.destroyed, settled.destroyed]).toEqual([true, false]);
      expect(evicted).toEqual(["lifetime"]);
      expect(guard.pending).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
