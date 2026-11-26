import type { Socket } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import type { WebSocket } from "ws";
import { CLOSE } from "../src/errors.js";
import { DEFAULT_LIMITS, FixedWindowRateLimiter, resolveLimits } from "../src/limits.js";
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
      maxViewersPerHub: 64,
      maxConnections: 2000,
      maxConnectionsPerIp: 50,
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
    expect(resolveLimits({ maxConnections: undefined as never }).maxConnections).toBe(2000);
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

  test("a viewer that floods a slow daemon socket is cut off with 4013; the daemon and other viewers stay", async () => {
    r = await testRelay({ limits: { maxBufferedBytes: 64 * 1024 } });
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
});
