import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { WebSocket } from "ws";
import { openAdmission, tokenAdmission } from "../src/admission.js";
import { CLOSE } from "../src/errors.js";
import { OffenderTable } from "../src/limits.js";
import { createRelay, MAX_VIEWER_ITEMS } from "../src/relay.js";
import { connectDaemon, connectViewer, decodeCloseBody, OP, type TestRelay, testRelay } from "../src/testing/index.js";
import { ADMIN_TOKEN, raw, sleep, until } from "./helpers.js";

let r: TestRelay;
afterEach(async () => {
  await r?.close();
});

const socket = (ws: WebSocket) => (ws as unknown as { _socket: Socket })._socket;
const FRAME = 65_600 + 5;

/** Bytes the relay has not yet handed to the kernel on `ws` (what it writes advances libuv's queue, byte by byte). */
function unwritten(ws: WebSocket): number {
  const k = (
    ws as unknown as { _socket: Socket & { _writableState: { writelen: number }; _handle: { writeQueueSize: number } } }
  )._socket;
  return (
    Math.max(0, ws.bufferedAmount - k.writableLength) +
    Math.max(0, k.writableLength - k._writableState.writelen) +
    k._handle.writeQueueSize
  );
}

/** The relay's own daemon socket buffer, read off its sessions (independent of any metric). */
function daemonBuffered(): number {
  const sessions = (
    r.relay as unknown as {
      sessions: Set<{ kind: string; ws: WebSocket; outboxBytes?: number; socketBytes?: number }>;
    }
  ).sessions;
  let total = 0;
  for (const s of sessions) {
    if (s.kind === "daemon") total += (s.outboxBytes ?? 0) + Math.max(s.ws.bufferedAmount, s.socketBytes ?? 0);
  }
  return total;
}

async function metrics(): Promise<Map<string, number>> {
  const res = await fetch(`${r.url.replace("ws://", "http://")}/metrics`, {
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  const out = new Map<string, number>();
  for (const line of (await res.text()).split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const at = line.lastIndexOf(" ");
    out.set(line.slice(0, at), Number(line.slice(at + 1)));
  }
  return out;
}

describe("daemon socket hard cap", () => {
  // The daemon stops reading; a viewer floods until cut (4013), reconnects and floods again. Cut bytes go to
  // `retired` and count against no viewer, so without the cap every cycle would add another full budget.
  test("the flood, cut, reconnect cycle cannot grow the daemon socket's buffer; the honest viewer stays", async () => {
    const budget = 256 * 1024;
    r = await testRelay({
      limits: { maxBufferedBytes: budget, upgradesPerMinutePerIp: 10_000, maxConnectionsPerIp: 1_000 },
      adminToken: ADMIN_TOKEN,
      // Backoff off in effect (1 ms), as if each cycle came from a fresh IP: the cap alone must bound memory.
      backoff: { baseMs: 1, maxMs: 1 },
      slowDaemonMs: 120_000,
    });
    const daemon = await r.daemon();
    const honest = await r.viewer(daemon.hub);
    await honest.online();
    await daemon.nextOpen();
    let honestClosed = false;
    void honest.closed.then(() => {
      honestClosed = true;
    });
    socket(daemon.ws).pause();
    const chunk = Buffer.alloc(64 * 1024, 7);
    let peak = 0;
    for (let cycle = 0; cycle < 40; cycle++) {
      await sleep(2);
      const flooder = await r.viewer(daemon.hub);
      let cut = false;
      void flooder.closed.then(() => {
        cut = true;
      });
      for (let i = 0; i < 64 && !cut; i++) {
        flooder.send(chunk);
        if (i % 8 === 7) await sleep(1);
      }
      await sleep(20);
      peak = Math.max(peak, daemonBuffered());
      flooder.ws.terminate();
    }
    expect(peak).toBeGreaterThan(budget); // the flood did reach the daemon socket
    // Twice the budget, plus the one frame that crossed it and a little for open/close frames.
    expect(peak).toBeLessThanOrEqual(2 * budget + FRAME + 16 * 1024);
    expect(honestClosed).toBe(false);
    expect(r.relay.stats().daemons).toBe(1);
    const m = await metrics();
    expect(m.get("relay_daemon_buffered_bytes")).toBe(daemonBuffered());
    expect(m.get("relay_gated_total")).toBeGreaterThanOrEqual(1);
    expect(m.get('relay_cuts_total{reason="slow_consumer"}')).toBeGreaterThanOrEqual(1);
  }, 60_000);

  // An honest daemon that stalls and catches up: viewers are paused, nothing is cut or lost, order is kept.
  test("an honest slow daemon gates its viewers, then drains: every frame arrives in order and nobody is cut", async () => {
    // Under the two-frame floor, so no viewer is ever over its fair share: only the cap can hold the traffic back.
    r = await testRelay({ limits: { maxBufferedBytes: 64 * 1024 }, adminToken: ADMIN_TOKEN, slowDaemonMs: 20_000 });
    const daemon = await r.daemon();
    const viewers = [];
    for (let i = 0; i < 2; i++) {
      const v = await r.viewer(daemon.hub);
      await v.online();
      viewers.push({ v, conn: (await daemon.nextOpen()).conn });
    }
    const cuts: number[] = [];
    for (const { v } of viewers) void v.closed.then((c) => cuts.push(c.code));
    socket(daemon.ws).pause();
    const count = 128;
    for (let n = 0; n < count; n++) {
      for (const [i, { v }] of viewers.entries()) {
        const msg = Buffer.alloc(16 * 1024, n % 256);
        msg.writeUInt32BE(n, 0);
        msg.writeUInt8(i, 4);
        v.send(msg);
      }
      if (n % 8 === 7) await sleep(1);
    }
    // Let the relay fill up to its cap and gate.
    const deadline = Date.now() + 10_000;
    while (((await metrics()).get("relay_gated_total") ?? 0) < 1 && Date.now() < deadline) await sleep(20);
    expect((await metrics()).get("relay_gated_total")).toBeGreaterThanOrEqual(1);
    socket(daemon.ws).resume();
    const seen = new Map<number, number>(viewers.map(({ conn }) => [conn, 0]));
    for (let k = 0; k < count * viewers.length; k++) {
      const frame = await daemon.nextFrame(10_000);
      expect(frame.op).toBe(OP.data);
      const expected = seen.get(frame.conn)!;
      expect(frame.body.readUInt32BE(0)).toBe(expected);
      expect(frame.body.byteLength).toBe(16 * 1024);
      seen.set(frame.conn, expected + 1);
    }
    expect(cuts).toEqual([]);
    expect(r.relay.stats().daemons).toBe(1);
    expect(r.relay.stats().viewers).toBe(2);
    // Gate lifted: new traffic flows straight through.
    viewers[0]!.v.send(Buffer.from("after"));
    expect((await daemon.nextFrame()).body.toString()).toBe("after");
  }, 60_000);

  // Viewer traffic is held back from twice the budget, so four times is reached in one step: one message larger than
  // twice the budget (a budget under half of maxMessageBytes) landing while the daemon socket is backed up.
  test("a daemon socket past four times the budget is closed with 4013 at once", async () => {
    const budget = 16 * 1024;
    r = await testRelay({ limits: { maxBufferedBytes: budget }, adminToken: ADMIN_TOKEN, slowDaemonMs: 120_000 });
    const daemon = await r.daemon();
    const viewer = await r.viewer(daemon.hub);
    await viewer.online();
    await daemon.nextOpen();
    socket(daemon.ws).pause();
    let daemonCode: number | undefined;
    void daemon.closed.then((c) => {
      daemonCode = c.code;
    });
    // Fill the paused daemon's kernel buffers with small frames until the relay itself holds a little.
    const fill = Date.now() + 10_000;
    while (daemonBuffered() === 0 && Date.now() < fill) {
      viewer.send(Buffer.alloc(1024, 1));
      await sleep(1);
    }
    expect(daemonBuffered()).toBeGreaterThan(0);
    expect(daemonBuffered()).toBeLessThan(2 * budget);
    viewer.send(Buffer.alloc(65_600, 2)); // one maximum message: over 4 * budget in one step
    const deadline = Date.now() + 5_000;
    while (((await metrics()).get("relay_slow_daemons_total") ?? 0) < 1 && Date.now() < deadline) await sleep(5);
    expect((await metrics()).get("relay_slow_daemons_total")).toBe(1);
    expect((await metrics()).get("relay_gated_total") ?? 0).toBe(0); // closed by the cap, not the slow-drain timer
    socket(daemon.ws).resume();
    await until(() => daemonCode !== undefined, 5_000);
    expect(daemonCode).toBe(CLOSE.slowConsumer);
    expect(r.relay.stats()).toMatchObject({ daemons: 0, viewers: 1 });
  }, 30_000);

  test("a daemon that stays over the cap past slowDaemonMs is closed with 4013; viewers stay and hear hub_offline", async () => {
    r = await testRelay({ limits: { maxBufferedBytes: 64 * 1024 }, adminToken: ADMIN_TOKEN, slowDaemonMs: 300 });
    const daemon = await r.daemon();
    const viewers = [];
    for (let i = 0; i < 2; i++) {
      const v = await r.viewer(daemon.hub);
      await v.online();
      await daemon.nextOpen();
      viewers.push(v);
    }
    socket(daemon.ws).pause();
    let daemonCode: number | undefined;
    void daemon.closed.then((c) => {
      daemonCode = c.code;
    });
    const deadline = Date.now() + 10_000;
    while (((await metrics()).get("relay_slow_daemons_total") ?? 0) < 1 && Date.now() < deadline) {
      for (const v of viewers) v.send(Buffer.alloc(16 * 1024, 1));
      await sleep(2);
    }
    socket(daemon.ws).resume(); // so the test daemon reads its close frame
    await until(() => daemonCode !== undefined, 10_000);
    expect(daemonCode).toBe(CLOSE.slowConsumer);
    expect((await metrics()).get("relay_slow_daemons_total")).toBe(1);
    expect(r.relay.stats().viewers).toBe(2);
    for (const v of viewers) {
      let status: string;
      do status = await v.nextStatus();
      while (status !== "relay.hub_offline");
    }
    // The viewers' sockets were resumed: a new daemon brings them back online.
    const again = await r.daemon({ key: daemon.key });
    for (const v of viewers) await v.online();
    const { conn } = await again.nextOpen();
    expect(conn).toBeGreaterThan(0);
  }, 30_000);
});

describe("backoff after a cut", () => {
  test("a viewer cut for not reading waits after its forgiven first cut, doubling; honest reconnects are never delayed", async () => {
    let now = 1_000_000;
    r = await testRelay({
      limits: { maxBufferedBytes: 64 * 1024 },
      adminToken: ADMIN_TOKEN,
      clock: { now: () => now },
      backoff: { baseMs: 1_000 },
    });
    const daemon = await r.daemon();
    // An honest viewer leaves and comes straight back: accepted.
    const blip = await r.viewer(daemon.hub);
    await blip.online();
    await daemon.nextOpen();
    blip.close();
    await blip.closed;
    expect((await daemon.nextFrame()).op).toBe(OP.close);
    const back = await r.viewer(daemon.hub);
    await back.online();
    await daemon.nextOpen();
    back.close();
    await back.closed;
    expect((await daemon.nextFrame()).op).toBe(OP.close);

    const cutOnce = async () => {
      const v = await r.viewer(daemon.hub);
      await v.online();
      let open = await daemon.nextFrame(); // skips the previous cut's close frame
      while (open.op !== OP.open) open = await daemon.nextFrame();
      const { conn } = open;
      socket(v.ws).pause();
      let code: number | undefined;
      void v.closed.then((c) => {
        code = c.code;
      });
      // The client is paused and cannot see its close yet: watch the relay drop it.
      const attached = r.relay.stats().viewers;
      for (let i = 0; i < 400 && r.relay.stats().viewers === attached; i++) {
        daemon.send(conn, Buffer.alloc(64 * 1024, 7));
        await sleep(2);
      }
      socket(v.ws).resume();
      await until(() => code !== undefined, 15_000);
      expect(code).toBe(CLOSE.slowConsumer);
    };
    const refused = async () => {
      const s = raw(`${r.url}/v1/viewer?hub=${daemon.hub}`);
      const status = JSON.parse((await s.next()) as string) as { code: string; retry_after_ms: number };
      expect(status.code).toBe("relay.rate_limited");
      expect((await s.closed).code).toBe(CLOSE.rateLimited);
      return status.retry_after_ms;
    };

    await cutOnce(); // forgiven: the next attach is accepted at once
    await cutOnce();
    expect(await refused()).toBe(1_000);
    now += 1_000;
    await cutOnce();
    expect(await refused()).toBe(2_000);
    now += 2_000;
    const ok = await r.viewer(daemon.hub);
    await ok.online();
    const m = await metrics();
    expect(m.get('relay_cuts_total{reason="slow_consumer"}')).toBe(3);
    expect(m.get("relay_backoffs_total")).toBe(2);
    expect(m.get('relay_upgrades_total{role="viewer",result="backoff"}')).toBe(2);
    expect(m.get('relay_offenders{key="ip_hub"}')).toBe(1);
  }, 60_000);

  test("the offender table doubles, caps, honours grace strikes, expires and stays bounded", () => {
    const t = new OffenderTable({ baseMs: 100, maxMs: 1_000, ttlMs: 500, maxEntries: 3 });
    expect(t.strike("a", 0)).toBe(100);
    expect(t.strike("a", 0)).toBe(200);
    for (let i = 0; i < 10; i++) t.strike("a", 0);
    expect(t.retryAfter("a", 0)).toBe(1_000);
    expect(t.retryAfter("a", 400)).toBe(600);
    expect(t.retryAfter("a", 1_499)).toBe(0); // block over, still remembered
    expect(t.strike("a", 1_499)).toBe(1_000);
    expect(t.retryAfter("a", 2_499 + 500)).toBe(0);
    expect(t.size).toBe(0); // expired on read
    for (const k of ["a", "b", "c", "d"]) t.strike(k, 0);
    expect(t.size).toBe(3);
    expect(t.retryAfter("a", 0)).toBe(0); // least recently cut evicted
    t.sweep(10_000);
    expect(t.size).toBe(0);
    const graced = new OffenderTable({ baseMs: 100, graceStrikes: 2 });
    expect(graced.strike("203.0.113.1|vpd_a", 0)).toBe(0);
    expect(graced.strike("203.0.113.1|vpd_a", 0)).toBe(0);
    expect(graced.strike("203.0.113.1|vpd_a", 0)).toBe(100);
  });
});

/** A viewer from `ip` (via X-Forwarded-For) on `daemon`'s hub, cut for not reading. */
async function cutFrom(daemon: Awaited<ReturnType<TestRelay["daemon"]>>, ip: string, token: string): Promise<void> {
  // Frames left from earlier viewers (an open and close from a probe) must not be taken for this one's open.
  for (;;) {
    try {
      await daemon.nextFrame(100);
    } catch {
      break;
    }
  }
  const v = raw(`${r.url}/v1/viewer?hub=${daemon.hub}`, {
    headers: { authorization: `Bearer ${token}`, "x-forwarded-for": ip },
  });
  await v.opened;
  let open = await daemon.nextFrame();
  while (open.op !== OP.open) open = await daemon.nextFrame();
  await until(() => v.messages.includes(JSON.stringify({ type: "status", code: "relay.hub_online" })));
  socket(v.ws).pause();
  let code: number | undefined;
  void v.closed.then((c) => {
    code = c.code;
  });
  // The client is paused and cannot see its close yet: watch the relay drop it.
  const attached = r.relay.stats().viewers;
  for (let i = 0; i < 400 && r.relay.stats().viewers === attached; i++) {
    daemon.send(open.conn, Buffer.alloc(64 * 1024, 7));
    await sleep(2);
  }
  socket(v.ws).resume();
  await until(() => code !== undefined, 15_000);
  expect(code).toBe(CLOSE.slowConsumer);
}

/** The first status a fresh viewer hears. */
async function firstStatus(hub: string, headers: Record<string, string> = {}): Promise<string> {
  const v = raw(`${r.url}/v1/viewer?hub=${hub}`, { headers });
  const status = JSON.parse((await v.next()) as string) as { code: string };
  v.ws.terminate();
  return status.code;
}

describe("backoff keys: per (IP, hub), never per token or per IP alone", () => {
  const SHARED = "shared-viewer-token-0123456789";

  // tokenAdmission gives every viewer the same token. Cuts from three IPs on one slow hub must not lock a
  // fresh honest viewer out of a different, healthy hub (or out of the slow hub from a new IP).
  test("cuts on a slow hub from three IPs never lock out a fresh viewer sharing the token", async () => {
    r = await testRelay({
      admission: tokenAdmission({ token: SHARED }),
      trustedProxies: ["127.0.0.1"],
      limits: { maxBufferedBytes: 64 * 1024 },
      adminToken: ADMIN_TOKEN,
    });
    const slow = await r.daemon({ token: SHARED });
    const healthy = await r.daemon({ token: SHARED });
    for (const ip of ["203.0.113.1", "203.0.113.2", "203.0.113.3"]) await cutFrom(slow, ip, SHARED);
    const auth = { authorization: `Bearer ${SHARED}` };
    expect(await firstStatus(healthy.hub, { ...auth, "x-forwarded-for": "198.51.100.7" })).toBe("relay.hub_online");
    expect(await firstStatus(slow.hub, { ...auth, "x-forwarded-for": "198.51.100.8" })).toBe("relay.hub_online");
  }, 60_000);

  // One office or CGNAT address: A cut on one hub never touches another hub, and the first cut is forgiven.
  test("backoff is per (IP, hub) with one forgiven cut: a shared IP still reaches healthy hubs", async () => {
    r = await testRelay({
      admission: tokenAdmission({ token: SHARED }),
      trustedProxies: ["127.0.0.1"],
      limits: { maxBufferedBytes: 64 * 1024 },
      adminToken: ADMIN_TOKEN,
    });
    const slow = await r.daemon({ token: SHARED });
    const healthy = await r.daemon({ token: SHARED });
    const office = { authorization: `Bearer ${SHARED}`, "x-forwarded-for": "192.0.2.10" };
    await cutFrom(slow, "192.0.2.10", SHARED);
    expect(await firstStatus(slow.hub, office)).toBe("relay.hub_online"); // forgiven
    await cutFrom(slow, "192.0.2.10", SHARED);
    expect(await firstStatus(slow.hub, office)).toBe("relay.rate_limited");
    expect(await firstStatus(healthy.hub, office)).toBe("relay.hub_online");
  }, 60_000);
});

describe("gated hubs over time", () => {
  // A daemon that keeps draining, however slowly, is not shed for staying gated past slowDaemonMs. Served over
  // a unix socket (small fixed kernel buffers; loopback TCP autotuning swallows megabytes in one lump), and on a
  // fake clock, so the gate spans exactly two half periods with real drain progress between them.
  test("a daemon that keeps draining stays gated past slowDaemonMs and is not shed; every frame arrives", async () => {
    let now = 1_000_000;
    const budget = 512 * 1024;
    const token = "unix-relay-token-0123456789";
    const relay = createRelay({
      admission: tokenAdmission({ token }),
      publicUrl: "ws://relay.test",
      limits: { maxBufferedBytes: budget },
      slowDaemonMs: 1_000,
      clock: { now: () => now },
    });
    const sock = path.join(os.tmpdir(), `vpr-l1-${process.pid}-${Date.now()}.sock`);
    const server = createServer((req, res) => relay.handleRequest(req, res));
    server.on("upgrade", (req, sk, head) => relay.handleUpgrade(req, sk, head));
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    const clients: WebSocket[] = [];
    try {
      const url = `ws+unix://${sock}:`;
      const daemon = await connectDaemon(url, { token, origin: relay.origin! });
      clients.push(daemon.ws);
      const sessions = (
        relay as unknown as {
          sessions: Set<{ kind: string; ws: WebSocket; gatedSince?: number; outboxBytes?: number }>;
        }
      ).sessions;
      // The relay's session for the daemon, while the relay still holds it (undefined once shed).
      const relaySide = () => [...sessions].find((x) => x.kind === "daemon");
      const buffered = () => {
        const side = relaySide();
        return side ? (side.outboxBytes ?? 0) + side.ws.bufferedAmount : 0;
      };
      // Twelve viewers, each under its 131 KB floor, so none is shed and only the hard cap holds them back.
      const viewers = [];
      for (let i = 0; i < 12; i++) {
        const v = await connectViewer(url, daemon.hub, { token });
        clients.push(v.ws);
        await v.online();
        viewers.push({ v, conn: (await daemon.nextOpen()).conn, sent: 0 });
      }
      const cuts: number[] = [];
      for (const { v } of viewers) void v.closed.then((c) => cuts.push(c.code));
      let daemonClosed = false;
      void daemon.closed.then(() => {
        daemonClosed = true;
      });
      const s = socket(daemon.ws);
      // ws resumes its socket whenever its receiver drains; hold it paused so only the reads below take data.
      const resume = s.resume.bind(s);
      s.resume = () => s;
      s.pause();
      const fillDeadline = Date.now() + 20_000;
      while (relaySide() && relaySide()?.gatedSince === undefined && Date.now() < fillDeadline) {
        for (const x of viewers) {
          if (x.v.ws.bufferedAmount > 256 * 1024) continue;
          const msg = Buffer.alloc(8 * 1024, 5);
          msg.writeUInt32BE(x.sent++, 0);
          x.v.send(msg);
        }
        await sleep(2);
      }
      expect(relaySide()?.gatedSince).toBeDefined();
      for (let step = 0; step < 2; step++) {
        now += 500; // half the period, no progress yet
        await sleep(60);
        // Drain about 80 KiB to the kernel (more than the 64 KiB progress step), still over the budget.
        const level = () => {
          const side = relaySide();
          return side ? (side.outboxBytes ?? 0) + unwritten(side.ws) : 0;
        };
        const mark = level();
        while (mark - level() < 80 * 1024 && relaySide()) {
          resume(); // one tick of real reading, then paused again
          await new Promise((r) => setImmediate(r));
          s.pause();
          await sleep(5);
        }
        expect(relaySide()).toBeDefined(); // not shed
        expect(buffered()).toBeGreaterThan(budget);
        expect(relaySide()?.gatedSince).toBeDefined();
        await sleep(60); // the gate poll sees the progress
      }
      now += 400; // 1.4 periods since the gate, 0.9 since the last progress
      await sleep(100);
      expect(daemonClosed).toBe(false);
      expect(relay.stats().daemons).toBe(1);
      s.resume = resume;
      s.resume();
      const seen = new Map<number, number>(viewers.map(({ conn }) => [conn, 0]));
      const total = viewers.reduce((n, x) => n + x.sent, 0);
      for (let k = 0; k < total; k++) {
        const frame = await daemon.nextFrame(10_000);
        expect(frame.body.readUInt32BE(0)).toBe(seen.get(frame.conn));
        seen.set(frame.conn, seen.get(frame.conn)! + 1);
      }
      expect(cuts).toEqual([]);
      expect(daemonClosed).toBe(false);
    } finally {
      for (const ws of clients) ws.terminate();
      await relay.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(sock, { force: true });
    }
  }, 60_000);

  // On TLS, the socket's write queue only drops when Node's whole batched write completes, and on Linux a full socket
  // turns writable again only once a third of its send buffer (megabytes on loopback) is free: measured there, a wss
  // daemon draining steadily would look stuck and be shed. A real TLS relay, a daemon reading about 320 KB/s for over
  // three slow-daemon periods: it must stay connected and get every frame. The relay's acked window makes progress
  // show every 64 KiB read, so a 2.5 s period (shorter than the 10 s default) holds on macOS and Linux alike.
  test("a wss daemon draining slowly stays connected past slowDaemonMs; every frame arrives", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vpr-tls-"));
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
    const budget = 512 * 1024;
    const relay = createRelay({
      admission: openAdmission(),
      limits: { maxBufferedBytes: budget, maxConnectionsPerIp: 100 },
      slowDaemonMs: 2_500,
    });
    const { url, origin } = await relay.listen({
      port: 0,
      host: "127.0.0.1",
      tls: { cert: await fs.readFile(certFile), key: await fs.readFile(keyFile) },
    });
    const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // the self-signed test cert
    const clients: WebSocket[] = [];
    try {
      expect(url.startsWith("wss://")).toBe(true);
      const daemon = await connectDaemon(url, { origin });
      clients.push(daemon.ws);
      const sessions = (relay as unknown as { sessions: Set<{ kind: string; ws: WebSocket; outboxBytes?: number }> })
        .sessions;
      const relaySide = () => [...sessions].find((x) => x.kind === "daemon");
      const pending = () => {
        const side = relaySide();
        return side ? (side.outboxBytes ?? 0) + side.ws.bufferedAmount : 0;
      };
      const viewers = [];
      for (let i = 0; i < 12; i++) {
        const v = await connectViewer(url, daemon.hub);
        clients.push(v.ws);
        await v.online();
        viewers.push({ v, conn: (await daemon.nextOpen()).conn, sent: 0 });
      }
      let daemonClosed = false;
      void daemon.closed.then(() => {
        daemonClosed = true;
      });
      const s = socket(daemon.ws);
      const resume = s.resume.bind(s);
      s.resume = () => s; // ws resumes on its own; only the throttled reads below take data
      s.pause();
      // Fill the kernel buffers until the relay itself holds well over the budget, steadily.
      let steadySince = 0;
      const fillDeadline = Date.now() + 30_000;
      while (Date.now() < fillDeadline) {
        for (const x of viewers) {
          if (x.v.ws.bufferedAmount > 256 * 1024) continue;
          const msg = Buffer.alloc(8 * 1024, 6);
          msg.writeUInt32BE(x.sent++, 0);
          x.v.send(msg);
        }
        if (pending() > 1.5 * budget) {
          steadySince ||= Date.now();
          if (Date.now() - steadySince >= 300) break;
        } else steadySince = 0;
        await sleep(2);
      }
      expect(pending()).toBeGreaterThan(1.5 * budget);
      const stopAt = Date.now() + 8_000;
      while (Date.now() < stopAt && relaySide()) {
        s.read(Math.min(16 * 1024, s.readableLength) || 0);
        await sleep(50);
      }
      expect(relaySide()).toBeDefined(); // not shed
      expect(daemonClosed).toBe(false);
      s.resume = resume;
      s.resume();
      // Every viewer's frames arrive in order, up to a shed cut (4013) if the viewer was cut.
      const seen = new Map<number, number>(viewers.map(({ conn }) => [conn, 0]));
      const cut = new Set<number>();
      const sent = new Map<number, number>(viewers.map(({ conn, sent }) => [conn, sent]));
      const done = () => [...seen].every(([conn, n]) => cut.has(conn) || n === sent.get(conn));
      while (!done()) {
        const frame = await daemon.nextFrame(20_000);
        if (frame.op === OP.close) {
          expect(decodeCloseBody(frame.body)?.code).toBe(CLOSE.slowConsumer);
          cut.add(frame.conn);
          continue;
        }
        expect(frame.op).toBe(OP.data);
        expect(frame.body.readUInt32BE(0)).toBe(seen.get(frame.conn));
        seen.set(frame.conn, seen.get(frame.conn)! + 1);
      }
      // (Viewers here push about 5 MB at a daemon taking 320 KB/s: the shed may cut the heaviest of them, by design.
      // What this test holds is the daemon: never shed while it drains.)
      expect(relay.stats().daemons).toBe(1);
      expect(daemonClosed).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
      for (const ws of clients) ws.terminate();
      await relay.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 90_000);

  // A ping sent just before the gate is answered only after it (the pong waits behind the
  // pause or the backlog). When the gate lifts, the heartbeat must not count that against the daemon or the viewers.
  test("when the gate lifts, the daemon and its viewers count as alive for the next heartbeat", async () => {
    r = await testRelay({
      limits: { maxBufferedBytes: 64 * 1024, pingIntervalMs: 300 },
      adminToken: ADMIN_TOKEN,
      slowDaemonMs: 30_000,
    });
    const daemon = await r.daemon();
    const viewers = [];
    for (let i = 0; i < 2; i++) {
      const v = await r.viewer(daemon.hub);
      await v.online();
      await daemon.nextOpen();
      viewers.push(v);
    }
    const closed: string[] = [];
    void daemon.closed.then(() => closed.push("daemon"));
    for (const v of viewers) void v.closed.then(() => closed.push("viewer"));
    const sessions = (r.relay as unknown as { sessions: Set<{ alive: boolean; kind: string; gatedSince?: number }> })
      .sessions;
    const gated = () => [...sessions].some((x) => x.kind === "daemon" && x.gatedSince !== undefined);
    socket(daemon.ws).pause();
    const deadline = Date.now() + 10_000;
    while (!gated() && Date.now() < deadline) {
      for (const v of viewers) v.send(Buffer.alloc(16 * 1024, 1));
      await sleep(2);
    }
    expect(gated()).toBe(true);
    // As if a heartbeat had pinged everyone just before the gate: no pong can arrive while it holds.
    for (const x of sessions) x.alive = false;
    socket(daemon.ws).resume();
    await until(() => !gated(), 10_000);
    await sleep(700); // two heartbeats after the gate lifted
    expect(closed).toEqual([]);
    expect(r.relay.stats()).toMatchObject({ daemons: 1, viewers: 2 });
  }, 30_000);

  // Viewers paused by the gate still notice their peer is gone, so dead sockets do not hold the hub's slots.
  test("dead viewers paused by the gate are noticed and free their hub slots", async () => {
    r = await testRelay({
      limits: { maxBufferedBytes: 64 * 1024, maxViewersPerHub: 4 },
      adminToken: ADMIN_TOKEN,
      slowDaemonMs: 30_000,
    });
    const daemon = await r.daemon();
    const honest = [];
    for (let i = 0; i < 2; i++) {
      const v = await r.viewer(daemon.hub);
      await v.online();
      await daemon.nextOpen();
      honest.push(v);
    }
    socket(daemon.ws).pause();
    const deadline = Date.now() + 10_000;
    while (((await metrics()).get("relay_gated_total") ?? 0) < 1 && Date.now() < deadline) {
      for (const v of honest) v.send(Buffer.alloc(16 * 1024, 1));
      await sleep(2);
    }
    const attackers = [await r.viewer(daemon.hub), await r.viewer(daemon.hub)];
    await until(() => r.relay.stats().viewers === 4);
    expect(await firstStatus(daemon.hub)).toBe("relay.rate_limited"); // full
    // Each sends enough to fill the paused socket's read buffer, then a plain FIN (no RST): the EOF sits unread.
    for (const a of attackers) for (let i = 0; i < 6; i++) a.send(Buffer.alloc(16 * 1024, 9));
    await sleep(100);
    for (const a of attackers) socket(a.ws).destroySoon();
    await until(() => r.relay.stats().viewers === 2, 5_000);
    expect(r.relay.stats().daemons).toBe(1);
  }, 30_000);

  // A viewer the relay itself paused cannot answer pings; it must not be killed for that. The heartbeat rounds are
  // driven here, not by its timer: on a starved machine a 100 ms timer fires while the test is still filling the
  // socket (before any gate), and even a healthy peer misses a pong that tight.
  test("paused viewers and a gated daemon outlive missed pings while the gate holds", async () => {
    r = await testRelay({
      limits: { maxBufferedBytes: 64 * 1024, pingIntervalMs: 30_000 },
      adminToken: ADMIN_TOKEN,
      slowDaemonMs: 30_000,
    });
    const heartbeat = () => (r.relay as unknown as { heartbeat(): void }).heartbeat();
    const daemon = await r.daemon();
    const viewers = [];
    for (let i = 0; i < 2; i++) {
      const v = await r.viewer(daemon.hub);
      await v.online();
      viewers.push({ v, conn: (await daemon.nextOpen()).conn });
    }
    const closed: string[] = [];
    void daemon.closed.then(() => closed.push("daemon"));
    for (const { v } of viewers) void v.closed.then(() => closed.push("viewer"));
    socket(daemon.ws).pause();
    let sent = 0;
    const deadline = Date.now() + 10_000;
    while (((await metrics()).get("relay_gated_total") ?? 0) < 1 && Date.now() < deadline) {
      for (const { v } of viewers) v.send(Buffer.alloc(16 * 1024, 1));
      sent++;
      await sleep(2);
    }
    expect((await metrics()).get("relay_gated_total")).toBe(1);
    // Ten heartbeat rounds with the gate held, each with time for a pong (none can come) or a close to land.
    for (let round = 0; round < 10; round++) {
      heartbeat();
      await sleep(50);
    }
    expect(closed).toEqual([]);
    expect(r.relay.stats()).toMatchObject({ daemons: 1, viewers: 2 });
    socket(daemon.ws).resume();
    let frames = 0;
    while (frames < sent * viewers.length) {
      const frame = await daemon.nextFrame(10_000);
      if (frame.op === OP.data) frames++;
    }
    expect(closed).toEqual([]);
  }, 30_000);
});

// Each queued frame costs the relay a few hundred bytes of heap whatever its payload, so every budget charges it at
// least 1,024 bytes, a daemon socket holds a bounded number of frames, and only pongs echoing a nonce the relay sent
// prove a daemon alive. Before this, a token holder pairing a daemon that stopped reading (but sent pongs of its own)
// with its own viewer sending 1-byte messages grew the heap without limit while the counted bytes stayed small.
describe("tiny messages and unsolicited pongs", () => {
  interface Counted {
    kind: string;
    ws: WebSocket;
    outboxBytes?: number;
    socketBytes?: number;
    socketItems?: number;
    outbox?: unknown[];
  }
  const internals = () => r.relay as unknown as { sessions: Set<Counted>; bufferedTotal(): number; heartbeat(): void };
  const daemonItems = () => {
    let items = 0;
    for (const s of internals().sessions)
      if (s.kind === "daemon") items += (s.outbox?.length ?? 0) + (s.socketItems ?? 0);
    return items;
  };

  test("many 1-byte viewer messages to a daemon that stops reading are gated and shed; the counted buffer stays bounded", async () => {
    const budget = 4 * 1024 * 1024; // the default
    r = await testRelay({ adminToken: ADMIN_TOKEN, slowDaemonMs: 1_000 });
    const daemon = await r.daemon();
    const viewer = await r.viewer(daemon.hub);
    await viewer.online();
    await daemon.nextOpen();
    let daemonCode: number | undefined;
    void daemon.closed.then((c) => {
      daemonCode = c.code;
    });
    let viewerCut = false;
    void viewer.closed.then(() => {
      viewerCut = true;
    });
    socket(daemon.ws).pause();
    const one = Buffer.from([0x03]);
    let peakTotal = 0;
    let peakItems = 0;
    let chargedAtPeak = 0;
    for (let batch = 0; batch < 60 && !viewerCut && daemonCode === undefined; batch++) {
      for (let i = 0; i < 1_000; i++) viewer.send(one);
      await sleep(2);
      const items = daemonItems();
      if (items > peakItems) {
        peakItems = items;
        chargedAtPeak = daemonBuffered();
      }
      peakTotal = Math.max(peakTotal, internals().bufferedTotal());
    }
    const deadline = Date.now() + 10_000;
    while (((await metrics()).get("relay_slow_daemons_total") ?? 0) < 1 && Date.now() < deadline) {
      peakTotal = Math.max(peakTotal, internals().bufferedTotal());
      peakItems = Math.max(peakItems, daemonItems());
      await sleep(20);
    }
    const m = await metrics();
    // Held back at half the frame cap (8,192 frames), long before twice the byte budget, then shed for not draining.
    expect(m.get("relay_gated_total")).toBeGreaterThanOrEqual(1);
    expect(m.get("relay_slow_daemons_total")).toBe(1);
    expect(peakItems).toBeGreaterThan(4_096);
    expect(peakItems).toBeLessThanOrEqual(16_384);
    // Every queued frame was charged at least 1,024 bytes, and the relay-wide count stayed within the budget's bound.
    expect(chargedAtPeak).toBeGreaterThanOrEqual(1_024 * peakItems);
    expect(peakTotal).toBeLessThanOrEqual(2 * budget);
    socket(daemon.ws).resume();
    await until(() => daemonCode !== undefined, 10_000);
    expect(daemonCode).toBe(CLOSE.slowConsumer);
    expect(r.relay.stats().daemons).toBe(0);
    expect(internals().bufferedTotal()).toBeLessThan(64 * 1024);
  }, 60_000);

  test("a daemon that reads but sends only pongs of its own is closed with 4013 within slowDaemonMs of a full window, ungated", async () => {
    const slowDaemonMs = 400;
    r = await testRelay({ adminToken: ADMIN_TOKEN, slowDaemonMs });
    const daemon = await r.daemon();
    const viewer = await r.viewer(daemon.hub);
    await viewer.online();
    await daemon.nextOpen();
    // It keeps reading (so nothing backs up in the kernel) but never echoes a ping; it sends pongs nobody asked for.
    (daemon.ws as unknown as { _autoPong: boolean })._autoPong = false;
    const forgedAck = Buffer.concat([Buffer.of(0x61), randomBytes(8)]);
    const forgedBeat = Buffer.concat([Buffer.of(0x68), randomBytes(8)]);
    const pongs = setInterval(() => {
      daemon.ws.pong(Buffer.alloc(0));
      daemon.ws.pong(forgedAck);
      daemon.ws.pong(forgedBeat);
    }, 20);
    try {
      let daemonCode: number | undefined;
      void daemon.closed.then((c) => {
        daemonCode = c.code;
      });
      // 3,000 one-byte messages: charged 1,024 bytes each, they fill the 1 MiB unacked window (1,024 frames) but stay
      // under the 4 MiB budget, far under the gate (8,192 frames, twice the budget).
      const one = Buffer.from([0x03]);
      for (let i = 0; i < 3_000; i++) viewer.send(one);
      await until(() => daemonItems() > 0 && daemonItems() < 8_192, 5_000);
      const filled = Date.now();
      await until(() => daemonCode !== undefined, slowDaemonMs + 5_000);
      expect(daemonCode).toBe(CLOSE.slowConsumer);
      expect(Date.now() - filled).toBeLessThan(slowDaemonMs + 4_000);
      const m = await metrics();
      expect(m.get("relay_slow_daemons_total")).toBe(1);
      expect(m.get("relay_gated_total") ?? 0).toBe(0);
      expect(r.relay.stats()).toMatchObject({ daemons: 0, viewers: 1 });
    } finally {
      clearInterval(pongs);
    }
  }, 30_000);

  // The heartbeat rounds are driven by hand (see "paused viewers and a gated daemon outlive missed pings").
  test("a daemon that answers no heartbeat but sends pongs of its own is cut; one that echoes them stays", async () => {
    r = await testRelay({ adminToken: ADMIN_TOKEN, limits: { pingIntervalMs: 30_000 } });
    const silent = await r.daemon();
    const honest = await r.daemon();
    let silentGone = false;
    let honestGone = false;
    void silent.closed.then(() => {
      silentGone = true;
    });
    void honest.closed.then(() => {
      honestGone = true;
    });
    socket(silent.ws).pause(); // reads nothing, so it never sees a ping
    const forgedBeat = Buffer.concat([Buffer.of(0x68), randomBytes(8)]);
    const pongs = setInterval(() => {
      silent.ws.pong(Buffer.alloc(0));
      silent.ws.pong(forgedBeat);
    }, 10);
    try {
      for (let round = 0; round < 4 && !silentGone; round++) {
        internals().heartbeat();
        await sleep(100);
      }
      await until(() => r.relay.stats().daemons === 1, 5_000);
      expect(honestGone).toBe(false);
      for (let round = 0; round < 4; round++) {
        internals().heartbeat();
        await sleep(100);
      }
      expect(honestGone).toBe(false);
      expect(r.relay.stats().daemons).toBe(1);
    } finally {
      clearInterval(pongs);
      socket(silent.ws).resume();
    }
  }, 30_000);
  /** The relay's view of its only viewer session. */
  const viewerSession = () =>
    [...internals().sessions].find((s) => s.kind === "viewer") as unknown as
      | { outItems: number; outbox: unknown[]; socketItems: number }
      | undefined;

  test("a viewer that reads nothing is cut past MAX_VIEWER_ITEMS queued messages, under a byte budget it never reaches", async () => {
    r = await testRelay({ adminToken: ADMIN_TOKEN, limits: { maxBufferedBytes: 256 * 1024 * 1024 } });
    const daemon = await r.daemon();
    const viewer = await r.viewer(daemon.hub);
    await viewer.online();
    viewer.send(Buffer.of(1));
    const { conn } = await daemon.nextOpen();
    socket(viewer.ws).pause();
    // Fill the kernel buffers first: until then each tiny message leaves the relay at once.
    const big = Buffer.alloc(60_000, 7);
    for (let i = 0; i < 100; i++) daemon.send(conn, big);
    await until(() => (viewerSession()?.outbox.length ?? 0) > 0, 5_000);
    const one = Buffer.of(0x03);
    let peak = 0;
    for (let batch = 0; batch < 40 && r.relay.stats().viewers === 1; batch++) {
      for (let i = 0; i < 1_000; i++) daemon.send(conn, one);
      await sleep(5);
      peak = Math.max(peak, viewerSession()?.outItems ?? 0);
    }
    await until(() => r.relay.stats().viewers === 0, 5_000);
    expect(peak).toBeGreaterThan(MAX_VIEWER_ITEMS / 2);
    expect(peak).toBeLessThanOrEqual(MAX_VIEWER_ITEMS + 1);
    expect((await metrics()).get('relay_cuts_total{reason="slow_consumer"}')).toBe(1);
    expect(r.relay.stats().daemons).toBe(1);
    // The relay hands a viewer socket only a few messages at a time; the rest waits in its own queue.
    socket(viewer.ws).resume();
  }, 30_000);

  test("messages queued for a viewer still reach it, in order, ahead of the daemon's channel close", async () => {
    r = await testRelay({ limits: { maxBufferedBytes: 64 * 1024 * 1024 } });
    const daemon = await r.daemon();
    const viewer = await r.viewer(daemon.hub);
    await viewer.online();
    viewer.send(Buffer.of(1));
    const { conn } = await daemon.nextOpen();
    socket(viewer.ws).pause();
    // Fill the kernel buffers so the small messages after them wait in the relay's queue.
    const big = Buffer.alloc(60_000, 7);
    for (let i = 0; i < 100; i++) daemon.send(conn, big);
    for (let i = 0; i < 500; i++) daemon.send(conn, Buffer.from(`m${i}`));
    await until(() => (viewerSession()?.outbox.length ?? 0) > 0, 5_000);
    expect(viewerSession()!.socketItems).toBeLessThanOrEqual(8);
    daemon.closeConn(conn, 4321, "done here");
    await sleep(50);
    socket(viewer.ws).resume();
    for (let i = 0; i < 100; i++) expect((await viewer.next()).byteLength).toBe(60_000);
    for (let i = 0; i < 500; i++) expect((await viewer.next()).toString()).toBe(`m${i}`);
    expect(await viewer.closed).toMatchObject({ code: CLOSE.channelClosed, reason: "done here" });
  }, 30_000);
});
