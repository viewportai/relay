import { afterEach, describe, expect, test } from "vitest";
import { CLOSE } from "../src/errors.js";
import { LogLimiter } from "../src/loglimit.js";
import type { Logger } from "../src/relay.js";
import { daemonKey, type TestRelay, testRelay } from "../src/testing/index.js";
import { raw, until } from "./helpers.js";

let r: TestRelay | undefined;
afterEach(async () => {
  await r?.close();
  r = undefined;
});

describe("LogLimiter", () => {
  test("one line per (event, key) per window; the next line or the sweep carries the suppressed count", () => {
    const limiter = new LogLimiter(60_000);
    let written = 0;
    for (let i = 0; i < 1_000; i++) if (limiter.take("warn", "socket_refused", "198.51.100.1", 0)) written++;
    expect(written).toBe(1);
    // Another key and another event each get their own line.
    expect(limiter.take("warn", "socket_refused", "198.51.100.2", 0)).toEqual({ suppressed: 0 });
    expect(limiter.take("warn", "admission_error", "198.51.100.1", 0)).toEqual({ suppressed: 0 });
    // Past the window the next line reports what was dropped.
    expect(limiter.take("warn", "socket_refused", "198.51.100.1", 60_000)).toEqual({ suppressed: 999 });
    limiter.take("warn", "socket_refused", "198.51.100.1", 60_001, { ip: "198.51.100.1" });
    expect(limiter.sweep(119_999)).toEqual([]);
    expect(limiter.sweep(120_000)).toEqual([
      { level: "warn", event: "socket_refused", fields: { ip: "198.51.100.1", suppressed: 1 } },
    ]);
    expect(limiter.size).toBe(0);
  });

  test("a flood of distinct keys stays bounded: past maxKeys they share one overflow line per event", () => {
    const limiter = new LogLimiter(60_000, 8);
    let written = 0;
    for (let i = 0; i < 10_000; i++) if (limiter.take("warn", "socket_refused", `key-${i}`, 0)) written++;
    expect(written).toBe(9); // 8 keys plus the overflow key
    expect(limiter.size).toBe(9);
  });
});

describe("peer-triggered log lines", () => {
  test("failed admissions from one IP write one line per window; the metric counts each", async () => {
    const warns: string[] = [];
    const logger: Logger = { debug() {}, info() {}, warn: (m) => warns.push(m), error() {} };
    r = await testRelay({
      logger,
      admission: async () => {
        throw new Error("lookup down");
      },
    });
    const N = 20;
    for (let i = 0; i < N; i++) {
      const v = raw(`${r.url}/v1/viewer?hub=${daemonKey().hub}`);
      expect((await v.closed).code).toBe(CLOSE.internalError);
    }
    expect(warns.filter((m) => m === "admission_error")).toHaveLength(1);
    const counters = (r.relay as unknown as { counters: Map<string, number> }).counters;
    expect(counters.get('relay_upgrades_total{role="viewer",result="admission_error"}')).toBe(N);
  });

  test("a token holder flapping one hub writes one hub_online and one hub_offline per window; other hubs still log", async () => {
    const lines: { message: string; fields?: Record<string, unknown> }[] = [];
    const push = (message: string, fields?: Record<string, unknown>) => lines.push({ message, fields });
    const logger: Logger = { debug() {}, info: push, warn: push, error: push };
    let now = 1_000_000;
    r = await testRelay({ logger, clock: { now: () => now } });
    const key = daemonKey();
    const N = 10;
    for (let i = 0; i < N; i++) {
      const daemon = await r.daemon({ key });
      daemon.ws.terminate();
      await until(() => r!.relay.stats().daemons === 0);
    }
    const of = (message: string) => lines.filter((l) => l.message === message);
    expect(of("hub_online")).toHaveLength(1);
    expect(of("hub_offline")).toHaveLength(1);
    // Keyed per hub id: another hub's first line is still written in the same window.
    const other = await r.daemon();
    expect(of("hub_online")).toHaveLength(2);
    expect(of("hub_online")[1]!.fields).toMatchObject({ hub: other.hub });
    // The window closes: the heartbeat's sweep writes a summary per key, so the log still adds up.
    now += 60_000;
    (r.relay as unknown as { heartbeat(): void }).heartbeat();
    expect(of("hub_online").at(-1)!.fields).toMatchObject({ hub: key.hub, suppressed: N - 1 });
    expect(of("hub_offline").at(-1)!.fields).toMatchObject({ hub: key.hub, suppressed: N - 1 });
    other.ws.terminate();
  });
});
