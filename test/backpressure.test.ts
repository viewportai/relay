import type { Socket } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import type { WebSocket } from "ws";
import { CLOSE } from "../src/errors.js";
import { OffenderTable } from "../src/limits.js";
import { OP, type TestRelay, testRelay } from "../src/testing/index.js";
import { ADMIN_TOKEN, raw, sleep, until } from "./helpers.js";

let r: TestRelay;
afterEach(async () => {
  await r?.close();
});

const socket = (ws: WebSocket) => (ws as unknown as { _socket: Socket })._socket;
const FRAME = 65_600 + 5;

/** The relay's own daemon socket buffer, read off its sessions (independent of any metric). */
function daemonBuffered(): number {
  const sessions = (r.relay as unknown as { sessions: Set<{ kind: string; ws: WebSocket }> }).sessions;
  let total = 0;
  for (const s of sessions) if (s.kind === "daemon") total += s.ws.bufferedAmount;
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

describe("daemon socket hard cap (round 4 H-R1)", () => {
  // The reviewer's probe: the daemon stops reading; a viewer floods until cut (4013), reconnects and floods again.
  // Before the cap, cut bytes went to `retired` and stopped counting, so every cycle added another full budget.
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

describe("backoff after a cut (round 4 H-R1)", () => {
  test("a viewer cut for not reading waits, doubling per cut; honest reconnects are never delayed", async () => {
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
      for (let i = 0; i < 400 && code === undefined; i++) {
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

    await cutOnce();
    expect(await refused()).toBe(1_000);
    now += 1_000;
    await cutOnce();
    expect(await refused()).toBe(2_000);
    now += 2_000;
    const ok = await r.viewer(daemon.hub);
    await ok.online();
    const m = await metrics();
    expect(m.get('relay_cuts_total{reason="slow_consumer"}')).toBe(2);
    expect(m.get("relay_backoffs_total")).toBe(2);
    expect(m.get('relay_upgrades_total{role="viewer",result="backoff"}')).toBe(2);
    expect(m.get('relay_offenders{key="ip"}')).toBe(1);
  }, 60_000);

  test("the offender table doubles, caps, forgives a token's first cuts, expires and stays bounded", () => {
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
    const tokens = new OffenderTable({ baseMs: 100, graceStrikes: 2 });
    expect(tokens.strike("tok", 0)).toBe(0);
    expect(tokens.strike("tok", 0)).toBe(0);
    expect(tokens.strike("tok", 0)).toBe(100);
  });
});
