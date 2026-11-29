import type { Socket } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import type { WebSocket } from "ws";
import { openAdmission } from "../src/admission.js";
import { CLOSE } from "../src/errors.js";
import {
  DEFAULT_LIMITS,
  FixedWindowRateLimiter,
  type OffenderTable,
  RecentTokens,
  resolveBackoff,
  resolveLimits,
} from "../src/limits.js";
import { createRelay } from "../src/relay.js";
import { daemonKey, decodeCloseBody, OP, type TestRelay, testRelay } from "../src/testing/index.js";
import { raw, sleep, until } from "./helpers.js";

let r: TestRelay;
afterEach(async () => {
  await r?.close();
});

const pause = (ws: WebSocket) => (ws as unknown as { _socket: Socket })._socket.pause();

describe("limits (wire 6.3)", () => {
  test("defaults are the contract's", () => {
    expect(DEFAULT_LIMITS).toEqual({
      maxMessageBytes: 65_600,
      maxBufferedBytes: 4 * 1024 * 1024,
      maxRelayBufferedBytes: 256 * 1024 * 1024,
      maxViewersPerHub: 64,
      maxConnections: 2000,
      maxConnectionsPerIp: 50,
      maxPendingSockets: 512,
      maxPendingSocketsPerIp: 16,
      headersTimeoutMs: 10_000,
      upgradesPerMinutePerIp: 120,
      pingIntervalMs: 30_000,
      registerTimeoutMs: 10_000,
    });
  });

  test("bad limit overrides are config errors", () => {
    expect(() => resolveLimits({ maxConnections: 0 })).toThrow(
      expect.objectContaining({ code: "relay.invalid_config" }),
    );
    expect(() => resolveLimits({ maxConnections: 1.5 })).toThrow();
    expect(() => resolveLimits({ nope: 1 } as never)).toThrow(/Unknown limit/);
    // Timer delays past 2^31 - 1 ms would fire after 1 ms in Node: refused.
    expect(resolveLimits({ registerTimeoutMs: 2_147_483_647 }).registerTimeoutMs).toBe(2_147_483_647);
    expect(() => resolveLimits({ registerTimeoutMs: 2_147_483_648 })).toThrow(/at most 2147483647/);
    // Pings at most every 30 s: a daemon drops a link silent for 75 s, so two must fit inside that.
    expect(resolveLimits({ pingIntervalMs: 30_000 }).pingIntervalMs).toBe(30_000);
    expect(() => resolveLimits({ pingIntervalMs: 30_001 })).toThrow(/pingIntervalMs.*at most 30000/);
    expect(() => resolveLimits({ registerTimeoutMs: 2 ** 40 })).toThrow(/registerTimeoutMs.*at most/);
    for (const name of ["constructor", "toString", "hasOwnProperty"]) {
      expect(() => resolveLimits({ [name]: 5 } as never)).toThrow(/Unknown limit/);
    }
    expect(resolveLimits({ maxConnections: undefined as never }).maxConnections).toBe(2000);
  });

  test("bad backoff options are config errors", () => {
    const bad = [
      { baseMs: Number.NaN },
      { maxMs: -1 },
      { ttlMs: 1.5 },
      { maxEntries: 0 },
      { graceStrikes: -1 },
      { graceStrikes: 0.5 },
      { baseMs: "5" as never },
      { nope: 1 } as never,
    ];
    for (const backoff of bad) {
      expect(() => resolveBackoff(backoff)).toThrow(expect.objectContaining({ code: "relay.invalid_config" }));
      expect(() => createRelay({ admission: openAdmission(), backoff }).close()).toThrow(/[Bb]ackoff option/);
    }
    expect(resolveBackoff({ graceStrikes: 0, baseMs: 10 })).toMatchObject({ graceStrikes: 0, baseMs: 10 });
    // The relay forgives one cut by default, also when graceStrikes is passed as undefined.
    const offenders = (relay: unknown) => (relay as { offenders: OffenderTable }).offenders.options.graceStrikes;
    const relay = createRelay({ admission: openAdmission(), backoff: { graceStrikes: undefined } });
    expect(offenders(relay)).toBe(1);
    void relay.close();
  });

  test("an oversize viewer message closes it with 1009 and the daemon hears it", async () => {
    r = await testRelay({ limits: { maxMessageBytes: 1024 } });
    const daemon = await r.daemon();
    const viewer = await r.viewer(daemon.hub);
    await viewer.online();
    const { conn } = await daemon.nextOpen();
    viewer.send(Buffer.alloc(1024)); // exactly the limit passes
    expect((await daemon.nextFrame()).body.byteLength).toBe(1024);
    viewer.send(Buffer.alloc(1025));
    expect((await viewer.closed).code).toBe(CLOSE.messageTooLarge);
    const frame = await daemon.nextFrame();
    expect(frame).toMatchObject({ op: OP.close, conn });
    expect(decodeCloseBody(frame.body)?.code).toBe(CLOSE.messageTooLarge);
  });

  test("an oversize daemon frame closes the daemon with 1009; viewers hear hub_offline", async () => {
    r = await testRelay({ limits: { maxMessageBytes: 1024 } });
    const daemon = await r.daemon();
    const viewer = await r.viewer(daemon.hub);
    await viewer.online();
    const { conn } = await daemon.nextOpen();
    daemon.send(conn, Buffer.alloc(1024)); // body at the limit, frame = limit + 5
    expect((await viewer.next()).byteLength).toBe(1024);
    daemon.send(conn, Buffer.alloc(1025));
    expect((await daemon.closed).code).toBe(CLOSE.messageTooLarge);
    expect(await viewer.nextStatus()).toBe("relay.hub_offline");
  });

  test("a viewer that stops reading is closed with relay.slow_consumer; the daemon hears 4013", async () => {
    r = await testRelay({ limits: { maxBufferedBytes: 64 * 1024 } });
    const daemon = await r.daemon();
    const viewer = await r.viewer(daemon.hub);
    await viewer.online();
    const { conn } = await daemon.nextOpen();
    pause(viewer.ws);
    const chunk = Buffer.alloc(64 * 1024, 7);
    let closeFrame: { op: number; conn: number; body: Buffer } | undefined;
    const watch = (async () => {
      closeFrame = await daemon.nextFrame(15_000);
    })();
    for (let i = 0; i < 400 && !closeFrame; i++) {
      daemon.send(conn, chunk);
      await sleep(2);
    }
    await watch;
    expect(closeFrame).toMatchObject({ op: OP.close, conn });
    expect(decodeCloseBody(closeFrame!.body)?.code).toBe(CLOSE.slowConsumer);
    await until(() => r.relay.stats().viewers === 0);
    expect(r.relay.stats().hubs).toBe(1); // the daemon is fine
  });

  // These budgets sit above the two-frame floor (131 KB), so the shed cuts the flooder before the 2x hard cap gates
  // the hub; under the floor the gate holds the flood back instead (see the hard cap tests in backpressure.test.ts).
  test("a viewer that floods a slow daemon socket is cut off with 4013; the daemon and other viewers stay", async () => {
    r = await testRelay({ limits: { maxBufferedBytes: 512 * 1024 } });
    const daemon = await r.daemon();
    const flooder = await r.viewer(daemon.hub);
    await flooder.online();
    await daemon.nextOpen();
    const quiet = await r.viewer(daemon.hub);
    await quiet.online();
    const { conn: quietConn } = await daemon.nextOpen();
    pause(daemon.ws);
    const chunk = Buffer.alloc(64 * 1024, 7); // under the 65,600-byte message limit
    let cut: number | undefined;
    void flooder.closed.then((c) => {
      cut = c.code;
    });
    for (let i = 0; i < 400 && cut === undefined; i++) {
      flooder.send(chunk);
      await sleep(2);
    }
    await until(() => cut !== undefined, 15_000);
    expect(cut).toBe(CLOSE.slowConsumer);
    expect(r.relay.stats().hubs).toBe(1); // the daemon stays registered
    expect(r.relay.stats().daemons).toBe(1);
    expect(r.relay.stats().viewers).toBe(1); // the quiet viewer is still attached
    (daemon.ws as unknown as { _socket: Socket })._socket.resume();
    daemon.send(quietConn, Buffer.from("still here"));
    expect((await quiet.next()).toString()).toBe("still here");
  });

  test("a flooder and an honest viewer share a slow daemon socket: only the flooder is cut", async () => {
    r = await testRelay({ limits: { maxBufferedBytes: 512 * 1024 } });
    const daemon = await r.daemon();
    const flooder = await r.viewer(daemon.hub);
    await flooder.online();
    await daemon.nextOpen();
    const honest = await r.viewer(daemon.hub);
    await honest.online();
    const { conn: honestConn } = await daemon.nextOpen();
    pause(daemon.ws);
    let flooderCut: number | undefined;
    let honestCut: number | undefined;
    void flooder.closed.then((c) => {
      flooderCut = c.code;
    });
    void honest.closed.then((c) => {
      honestCut = c.code;
    });
    const chunk = Buffer.alloc(64 * 1024, 7);
    const small = Buffer.alloc(256, 1);
    // Both send while the daemon reads nothing; the honest viewer keeps sending after the flooder is gone.
    for (let i = 0; i < 400 && flooderCut === undefined; i++) {
      flooder.send(chunk);
      honest.send(small);
      await sleep(2);
    }
    await until(() => flooderCut !== undefined, 15_000);
    for (let i = 0; i < 20; i++) {
      honest.send(small);
      await sleep(5);
    }
    await sleep(100);
    expect(flooderCut).toBe(CLOSE.slowConsumer);
    expect(honestCut).toBeUndefined();
    expect(r.relay.stats().viewers).toBe(1);
    (daemon.ws as unknown as { _socket: Socket })._socket.resume();
    daemon.send(honestConn, Buffer.from("still here"));
    expect((await honest.next()).toString()).toBe("still here");
  });

  // After the flooder is cut, its frames still sit in the daemon socket's buffer. They must not make an
  // honest viewer "heaviest", and no viewer's share may be smaller than two of the largest frames.
  for (const [label, limits, idle, honestBytes] of [
    [
      "a flooder, 14 idle viewers and an honest 8 KiB frame (512 KiB budget)",
      { maxBufferedBytes: 512 * 1024 },
      14,
      8 * 1024,
    ],
    [
      "a flooder, 63 idle viewers and an honest full-size frame (default budget, fair share 64 KiB)",
      { maxViewersPerHub: 65, maxConnectionsPerIp: 100, upgradesPerMinutePerIp: 1_000 },
      63,
      DEFAULT_LIMITS.maxMessageBytes,
    ],
  ] as const) {
    test(`${label}: only the flooder is cut`, async () => {
      r = await testRelay({ limits });
      const daemon = await r.daemon();
      const flooder = await r.viewer(daemon.hub);
      await flooder.online();
      await daemon.nextOpen();
      const others = [];
      for (let i = 0; i < idle + 1; i++) {
        const v = await r.viewer(daemon.hub);
        await v.online();
        others.push({ v, conn: (await daemon.nextOpen()).conn });
      }
      const honest = others.at(-1)!;
      const cuts: number[] = [];
      for (const { v } of others) void v.closed.then((c) => cuts.push(c.code));
      let flooderCut: number | undefined;
      void flooder.closed.then((c) => {
        flooderCut = c.code;
      });
      pause(daemon.ws);
      const chunk = Buffer.alloc(64 * 1024, 7);
      for (let i = 0; i < 2_000 && flooderCut === undefined; i++) {
        flooder.send(chunk);
        if (i % 8 === 7) await sleep(1);
      }
      await until(() => flooderCut !== undefined, 20_000);
      expect(flooderCut).toBe(CLOSE.slowConsumer);
      // The flooder's bytes are still buffered (the daemon reads nothing). The honest viewer sends now.
      honest.v.send(Buffer.alloc(honestBytes, 1));
      honest.v.send(Buffer.alloc(256, 2));
      await sleep(200);
      expect(cuts).toEqual([]);
      expect(r.relay.stats().viewers).toBe(idle + 1);
      (daemon.ws as unknown as { _socket: Socket })._socket.resume();
      daemon.send(honest.conn, Buffer.from("still here"));
      expect((await honest.v.next()).toString()).toBe("still here");
    }, 30_000);
  }

  // A viewer's unflushed frames are retired however its channel ends. When the daemon closed the channel (4100) they
  // used to stay counted as owned, so the next honest viewer looked over budget and was cut with a backoff strike.
  for (const how of ["the daemon closes A's channel", "A disconnects itself"] as const) {
    test(`budget 400 KiB, daemon paused, A queues 250 KiB, ${how}: B's 200 KiB is not cut`, async () => {
      const budget = 400 * 1024;
      r = await testRelay({ limits: { maxBufferedBytes: budget } });
      const daemon = await r.daemon();
      const viewers = [];
      for (let i = 0; i < 3; i++) {
        const v = await r.viewer(daemon.hub);
        await v.online();
        viewers.push({ v, conn: (await daemon.nextOpen()).conn });
      }
      const [a, b] = viewers as [(typeof viewers)[0], (typeof viewers)[0]];
      const cuts: number[] = [];
      void b.v.closed.then((c) => cuts.push(c.code));
      const sessions = (r.relay as unknown as { sessions: Set<{ kind: string; conn?: number; queued?: number }> })
        .sessions;
      const queuedOf = (conn: number) => [...sessions].find((s) => s.kind === "viewer" && s.conn === conn)?.queued ?? 0;
      pause(daemon.ws);
      // Fill the kernel and the 1 MiB unacked window first; then A's frames queue in the relay.
      const chunk = Buffer.alloc(32 * 1024, 7);
      for (let i = 0; i < 2_000 && queuedOf(a.conn) < 250 * 1024; i++) {
        a.v.send(chunk);
        await sleep(2);
      }
      expect(queuedOf(a.conn)).toBeGreaterThanOrEqual(250 * 1024);
      expect(queuedOf(a.conn)).toBeLessThan(budget);
      if (how === "A disconnects itself") a.v.close();
      else daemon.closeConn(a.conn, 4100, "daemon.closed");
      if (how !== "A disconnects itself") expect((await a.v.closed).code).toBe(CLOSE.channelClosed);
      await until(() => r.relay.stats().viewers === 2);
      for (let i = 0; i < 4; i++) {
        b.v.send(Buffer.alloc(50 * 1024, 1)); // 200 KiB in all: over its fair share only with A's bytes counted
        await sleep(5);
      }
      await sleep(200);
      expect(cuts).toEqual([]);
      expect(r.relay.stats().viewers).toBe(2);
      (daemon.ws as unknown as { _socket: Socket })._socket.resume();
      daemon.send(b.conn, Buffer.from("still here"));
      expect((await b.v.next()).toString()).toBe("still here");
    }, 30_000);
  }

  // A replaced daemon socket still holds a viewer's unflushed frames. They are retired on the old socket, so the
  // viewer starts the new one at zero, and their late write callbacks never push its count below zero.
  test("on hub replacement each viewer's queued bytes are retired on the old socket and start at zero", async () => {
    r = await testRelay({ limits: { maxBufferedBytes: 400 * 1024 } });
    const key = daemonKey();
    const first = await r.daemon({ key });
    const viewer = await r.viewer(key.hub);
    await viewer.online();
    const { conn } = await first.nextOpen();
    const sessions = (
      r.relay as unknown as {
        sessions: Set<{ kind: string; conn?: number; queued?: number; retired?: number; hub?: unknown }>;
      }
    ).sessions;
    const viewerSession = () => [...sessions].find((s) => s.kind === "viewer")!;
    pause(first.ws);
    const chunk = Buffer.alloc(32 * 1024, 7);
    for (let i = 0; i < 2_000 && (viewerSession().conn !== conn || viewerSession().queued! < 150 * 1024); i++) {
      viewer.send(chunk);
      await sleep(2);
    }
    const before = viewerSession().queued!;
    expect(before).toBeGreaterThanOrEqual(150 * 1024);
    const second = await r.daemon({ key });
    expect(await viewer.nextStatus()).toBe("relay.hub_offline");
    expect(await viewer.nextStatus()).toBe("relay.hub_online");
    await second.nextOpen();
    expect(viewerSession().queued).toBe(0);
    first.ws.terminate(); // the old socket's pending writes now fail and settle
    await until(() => r.relay.stats().daemons === 1 && r.relay.stats().connections === 2);
    await sleep(50);
    expect(viewerSession().queued).toBe(0);
    viewer.send(Buffer.from("after"));
    expect((await second.nextFrame()).body.toString()).toBe("after");
    expect(viewerSession().queued).toBeGreaterThanOrEqual(0);
  }, 30_000);

  // A relay-wide budget across every socket: one token holder must not be able to grow the relay's memory without
  // bound by opening many hubs and viewers that never read.
  test("relay-wide budget: the largest viewer holder is cut with 4013; the others stay", async () => {
    // Per-socket budget far above the relay-wide one, so only the relay-wide budget can cut here.
    r = await testRelay({
      limits: { maxBufferedBytes: 64 * 1024 * 1024, maxRelayBufferedBytes: 256 * 1024 },
      adminToken: "admin-token-0123456789abcdef",
    });
    const daemon = await r.daemon();
    const big = await r.viewer(daemon.hub);
    await big.online();
    const { conn: bigConn } = await daemon.nextOpen();
    const small = await r.viewer(daemon.hub);
    await small.online();
    const { conn: smallConn } = await daemon.nextOpen();
    pause(big.ws);
    pause(small.ws);
    daemon.send(smallConn, Buffer.alloc(1024, 1));
    const chunk = Buffer.alloc(64 * 1024, 7);
    let closeFrame: { op: number; conn: number; body: Buffer } | undefined;
    const watch = (async () => {
      closeFrame = await daemon.nextFrame(15_000);
    })();
    for (let i = 0; i < 400 && !closeFrame; i++) {
      daemon.send(bigConn, chunk);
      await sleep(2);
    }
    await watch;
    expect(closeFrame).toMatchObject({ op: OP.close, conn: bigConn });
    expect(decodeCloseBody(closeFrame!.body)?.code).toBe(CLOSE.slowConsumer);
    await until(() => r.relay.stats().viewers === 1);
    expect(r.relay.stats().daemons).toBe(1);
    const res = await fetch(`${r.url.replace("ws://", "http://")}/metrics`, {
      headers: { authorization: "Bearer admin-token-0123456789abcdef" },
    });
    const text = await res.text();
    expect(text).toContain(`relay_buffered_bytes_budget ${256 * 1024}`);
    expect(text).toMatch(/^relay_buffered_bytes \d+$/m);
    expect(text).toContain('relay_memory_sheds_total{role="viewer"} 1');
    // A relay-wide shed is not the viewer's fault: no backoff strike, so it may reattach at once.
    expect(text).toContain('relay_offenders{key="ip_hub"} 0');
    expect(text).not.toContain("relay_cuts_total");
    const again = await r.viewer(daemon.hub);
    expect(await again.nextStatus()).toBe("relay.hub_online");
  }, 30_000);

  test("relay-wide budget: a daemon socket that is the largest holder is closed; its viewers hear hub_offline", async () => {
    r = await testRelay({ limits: { maxBufferedBytes: 64 * 1024 * 1024, maxRelayBufferedBytes: 256 * 1024 } });
    const daemon = await r.daemon();
    const viewers = [];
    for (let i = 0; i < 4; i++) {
      const v = await r.viewer(daemon.hub);
      await v.online();
      await daemon.nextOpen();
      viewers.push(v);
    }
    pause(daemon.ws);
    const chunk = Buffer.alloc(32 * 1024, 7);
    for (let i = 0; i < 400 && r.relay.stats().daemons === 1; i++) {
      for (const v of viewers) v.send(chunk);
      await sleep(5);
    }
    await until(() => r.relay.stats().daemons === 0, 15_000);
    expect(await viewers[0]!.nextStatus()).toBe("relay.hub_offline");
    expect(r.relay.stats().viewers).toBe(4);
  }, 30_000);

  test("relay-wide budget: while over it, new upgrades are refused with 4008", async () => {
    r = await testRelay({ limits: { maxRelayBufferedBytes: 1024 } });
    (r.relay as unknown as { bufferedTotal(): number }).bufferedTotal = () => 2048;
    const refused = raw(`${r.url}/v1/viewer?hub=${daemonKey().hub}`);
    expect(JSON.parse((await refused.next()) as string)).toMatchObject({ code: "relay.rate_limited" });
    expect((await refused.closed).code).toBe(CLOSE.rateLimited);
    (r.relay as unknown as { bufferedTotal(): number }).bufferedTotal = () => 0;
    const admitted = await r.viewer(daemonKey().hub);
    expect(await admitted.nextStatus()).toBe("relay.hub_offline");
  });

  test("per-IP cap: the next socket hears rate_limited with retry_after_ms, then 4008", async () => {
    r = await testRelay({ limits: { maxConnectionsPerIp: 2 } });
    const hub = daemonKey().hub;
    await r.viewer(hub);
    await r.viewer(hub);
    const third = raw(`${r.url}/v1/viewer?hub=${hub}`);
    expect(JSON.parse((await third.next()) as string)).toEqual({
      type: "status",
      code: "relay.rate_limited",
      retry_after_ms: 5000,
    });
    expect(await third.closed).toEqual({ code: CLOSE.rateLimited, reason: "relay.rate_limited" });
    expect(r.relay.stats().connections).toBe(2);
  });

  test("total cap counts daemons and viewers together", async () => {
    r = await testRelay({ limits: { maxConnections: 2 } });
    const daemon = await r.daemon();
    await r.viewer(daemon.hub);
    const third = raw(`${r.url}/v1/daemon`);
    expect((await third.closed).code).toBe(CLOSE.rateLimited);
    expect(third.messages[0]).toContain("relay.rate_limited");
  });

  test("viewers per hub cap", async () => {
    r = await testRelay({ limits: { maxViewersPerHub: 1 } });
    const daemon = await r.daemon();
    const first = await r.viewer(daemon.hub);
    await first.online();
    const second = raw(`${r.url}/v1/viewer?hub=${daemon.hub}`);
    expect((await second.closed).code).toBe(CLOSE.rateLimited);
    const otherHub = await r.viewer(daemonKey().hub); // a different hub is unaffected
    expect(await otherHub.nextStatus()).toBe("relay.hub_offline");
  });

  test("upgrade rate per IP: rate_limited with retry_after_ms and 4008, then plain HTTP 429", async () => {
    r = await testRelay({ limits: { upgradesPerMinutePerIp: 2 } });
    const hub = daemonKey().hub;
    await r.viewer(hub);
    await r.viewer(hub);
    const limited = raw(`${r.url}/v1/viewer?hub=${hub}`);
    const status = JSON.parse((await limited.next()) as string) as { code: string; retry_after_ms: number };
    expect(status.code).toBe("relay.rate_limited");
    expect(status.retry_after_ms).toBeGreaterThan(0);
    expect(status.retry_after_ms).toBeLessThanOrEqual(60_000);
    expect((await limited.closed).code).toBe(CLOSE.rateLimited);
    await (async () => {
      const again = raw(`${r.url}/v1/daemon`);
      expect((await again.closed).code).toBe(CLOSE.rateLimited); // both paths share the IP's budget
    })();
    const hard = raw(`${r.url}/v1/viewer?hub=${hub}`);
    await expect(hard.opened).rejects.toThrow("HTTP 429");
  });

  // A ping queues behind the viewer's backlog, so a viewer reading steadily on a slow link pongs late. Drain progress
  // counts as alive: it is cut only past its buffer budget (wire 6.3), never by the heartbeat while it reads.
  test("heartbeat: a viewer draining slowly through a backlog stays; one that reads nothing and never pongs goes", async () => {
    // Heartbeats below are called by hand. The slow viewer's backlog must outlast the window even when the kernel
    // takes several MiB of it (Linux autotunes loopback buffers far past macOS): bytes the kernel holds are bytes
    // the relay can no longer watch drain. Hence a 32 MiB budget and a 20 MiB backlog read at about 1.6 MB/s.
    r = await testRelay({ limits: { pingIntervalMs: 30_000, maxBufferedBytes: 32 * 1024 * 1024 } });
    const heartbeat = () => (r.relay as unknown as { heartbeat(): void }).heartbeat();
    const daemon = await r.daemon();
    const slow = await r.viewer(daemon.hub);
    await slow.online();
    const { conn: slowConn } = await daemon.nextOpen();
    const dead = await r.viewer(daemon.hub);
    await dead.online();
    const { conn: deadConn } = await daemon.nextOpen();
    const codes = new Map<string, number>();
    void slow.closed.then((c) => codes.set("slow", c.code));
    void dead.closed.then((c) => codes.set("dead", c.code));
    // Both stop reading on their own; the slow one then reads by hand.
    // Pausing only the raw socket is not enough: ws resumes it itself once its receiver drains (and then reads the
    // ping and pongs). Pause through ws and stub `resume` so neither ever reads until the test says so.
    const hold = (ws: WebSocket) => {
      const socket = (ws as unknown as { _socket: Socket })._socket;
      const resume = socket.resume.bind(socket);
      socket.resume = () => socket;
      ws.pause();
      socket.pause();
      const release = () => {
        socket.resume = resume;
        ws.resume();
        socket.resume();
      };
      return { socket, release };
    };
    const slowHold = hold(slow.ws);
    const slowSocket = slowHold.socket;
    const deadHold = hold(dead.ws);
    const chunk = Buffer.alloc(64 * 1024, 3);
    const slowChunks = 320; // 20 MiB, under the 32 MiB budget
    for (let i = 0; i < slowChunks; i++) daemon.send(slowConn, chunk);
    for (let i = 0; i < 16; i++) daemon.send(deadConn, chunk); // 1 MiB; the kernel may take it all, it never reads
    const reader = setInterval(() => slowSocket.read(Math.min(64 * 1024, slowSocket.readableLength) || 0), 40);
    try {
      await sleep(500); // the backlog builds; the dead viewer's kernel buffers fill and stop
      heartbeat(); // both were alive: now pinged, pongs pending behind each backlog
      await sleep(1_000);
      heartbeat(); // no pong from either; the slow one drained meanwhile, the dead one did not
      await sleep(1_000);
      heartbeat();
      // The relay terminated the dead one. On failure, say which viewer is still there.
      await until(() => r.relay.stats().viewers === 1, 5_000).catch(() => {
        throw new Error(`viewers=${r.relay.stats().viewers} closed=${JSON.stringify([...codes])}`);
      });
      expect(codes.has("slow")).toBe(false);
      deadHold.release(); // now it can read the end of its socket
      await until(() => codes.has("dead"), 5_000);
      expect(codes.get("dead")).toBe(1006);
    } finally {
      clearInterval(reader);
      deadHold.release();
      slowHold.release();
    }
    let got = 0;
    while (got < slowChunks * chunk.byteLength) got += (await slow.next(10_000)).byteLength;
    expect(got).toBe(slowChunks * chunk.byteLength);
    expect(codes.has("slow")).toBe(false);
  }, 30_000);

  test("ping every interval; a peer that never answers is terminated", async () => {
    r = await testRelay({ limits: { pingIntervalMs: 40 } });
    const hub = daemonKey().hub;
    const answering = raw(`${r.url}/v1/viewer?hub=${hub}`);
    let pings = 0;
    answering.ws.on("ping", () => pings++);
    const silent = raw(`${r.url}/v1/viewer?hub=${hub}`, { autoPong: false });
    await silent.opened;
    expect((await silent.closed).code).toBe(1006);
    expect(pings).toBeGreaterThanOrEqual(2);
    expect(answering.ws.readyState).toBe(answering.ws.OPEN);
    answering.ws.terminate();
  });
});

describe("FixedWindowRateLimiter", () => {
  test("counts per key per window and reports retry_after_ms", () => {
    const limiter = new FixedWindowRateLimiter(2, 1000, 2);
    expect(limiter.hit("a", 0)).toEqual({ allowed: true });
    expect(limiter.hit("a", 100)).toEqual({ allowed: true });
    expect(limiter.hit("a", 400)).toEqual({ allowed: false, retryAfterMs: 600, overBy: 1 });
    expect(limiter.hit("a", 1000)).toEqual({ allowed: true });
    limiter.hit("b", 1000);
    limiter.hit("c", 1000); // evicts the least recently used
    expect(limiter.size).toBe(2);
    limiter.sweep(5000);
    expect(limiter.size).toBe(0);
  });

  test("peek reports what a hit would get without counting", () => {
    const limiter = new FixedWindowRateLimiter(1, 1000);
    expect(limiter.peek("a", 0)).toEqual({ allowed: true });
    limiter.hit("a", 0);
    expect(limiter.peek("a", 100)).toEqual({ allowed: false, retryAfterMs: 900, overBy: 0 });
    expect(limiter.peek("a", 100)).toEqual({ allowed: false, retryAfterMs: 900, overBy: 0 });
    expect(limiter.peek("a", 1000)).toEqual({ allowed: true });
  });
});

describe("RecentTokens", () => {
  test("remembers a few digests per key and a bounded number of keys", () => {
    const tokens = new RecentTokens(2, 2);
    tokens.remember("a", "d1");
    tokens.remember("a", "d2");
    tokens.remember("a", "d3"); // drops d1
    expect([tokens.has("a", "d1"), tokens.has("a", "d2"), tokens.has("a", "d3")]).toEqual([false, true, true]);
    expect(tokens.has("b", "d2")).toBe(false);
    tokens.remember("b", "d1");
    tokens.remember("c", "d1"); // evicts a, the least recently admitted
    expect(tokens.size).toBe(2);
    expect(tokens.has("a", "d2")).toBe(false);
    expect(tokens.has("c", "d1")).toBe(true);
  });
});
