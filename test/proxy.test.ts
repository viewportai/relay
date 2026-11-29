import { afterEach, describe, expect, test } from "vitest";
import { CLOSE } from "../src/errors.js";
import type { Logger } from "../src/relay.js";
import { limitKey } from "../src/security.js";
import { daemonKey, type TestRelay, testRelay } from "../src/testing/index.js";
import { raw } from "./helpers.js";

let r: TestRelay | undefined;
afterEach(async () => {
  await r?.close();
  r = undefined;
});

const admitAll = async () => ({ ok: true }) as const;

function recorder(): Logger & { warns: { message: string; fields?: Record<string, unknown> }[] } {
  const warns: { message: string; fields?: Record<string, unknown> }[] = [];
  return { warns, debug() {}, info() {}, warn: (message, fields) => warns.push({ message, fields }), error() {} };
}

/** Open a viewer with these headers; resolve with the first status code, or the close code if it never opens. */
async function attach(url: string, hub: string, headers: Record<string, string>): Promise<string | number> {
  const v = raw(`${url}/v1/viewer?hub=${hub}`, { headers });
  try {
    const first = JSON.parse((await v.next()) as string) as { code: string };
    if (first.code === "relay.rate_limited") return (await v.closed).code;
    return first.code;
  } catch {
    return (await v.closed).code;
  } finally {
    if (v.ws.readyState === v.ws.OPEN) v.ws.terminate();
  }
}

describe("proxy headers from an untrusted peer", () => {
  // This file runs in its own module scope, so the once-per-process flag starts unset here.
  test("a trusted proxy's headers raise no warning", async () => {
    const logger = recorder();
    r = await testRelay({ admission: admitAll, trustedProxies: ["127.0.0.1"], logger });
    expect(await attach(r.url, daemonKey().hub, { "x-forwarded-for": "203.0.113.9" })).toBe("relay.hub_offline");
    expect(logger.warns).toEqual([]);
  });

  test("X-Forwarded-For or X-Real-IP from an untrusted peer warns once per process", async () => {
    const logger = recorder();
    r = await testRelay({ admission: admitAll, trustedProxies: ["10.9.9.9"], logger });
    const hub = daemonKey().hub;
    await attach(r.url, hub, { "x-forwarded-for": "203.0.113.9" });
    await attach(r.url, hub, { "x-real-ip": "203.0.113.9" });
    await attach(r.url, hub, { "x-forwarded-for": "198.51.100.1" });
    expect(logger.warns.map((w) => w.message)).toEqual(["proxy_headers_untrusted"]);
    expect(logger.warns[0]!.fields).toMatchObject({ peer: "127.0.0.1" });
    await r.close();
    // A second relay in the same process stays quiet: the warning is per process.
    const again = recorder();
    r = await testRelay({ admission: admitAll, logger: again });
    await attach(r.url, hub, { "x-real-ip": "203.0.113.9" });
    expect(again.warns).toEqual([]);
  });
});

describe("IPv6 clients count per /64", () => {
  test("limitKey: IPv4 as is, IPv6 by its /64 in any spelling", () => {
    expect(limitKey("203.0.113.9")).toBe("203.0.113.9");
    expect(limitKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(limitKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(limitKey("2001:0DB8:0000:0000:ffff:1:2:3")).toBe("2001:db8:0:0::/64");
    expect(limitKey("2001:db8:0:1::1")).toBe("2001:db8:0:1::/64");
    expect(limitKey("fe80::1%en0")).toBe("fe80:0:0:0::/64");
    expect(limitKey("::1")).toBe("0:0:0:0::/64");
    expect(limitKey("64:ff9b::192.0.2.1")).toBe("64:ff9b:0:0::/64");
    expect(limitKey("1:2:3:4:5:6:192.0.2.1")).toBe("1:2:3:4::/64");
  });

  test("ip_hash is keyed by the /64 too: one IPv6 holder looks like one client to the daemon", async () => {
    r = await testRelay({ admission: admitAll, trustedProxies: ["127.0.0.1"] });
    const daemon = await r.daemon();
    const hashes: string[] = [];
    const open = [];
    for (const ip of ["2001:db8::1", "2001:db8::ffff", "2001:db8:0:1::1", "203.0.113.9", "203.0.113.10"]) {
      const v = raw(`${r.url}/v1/viewer?hub=${daemon.hub}`, { headers: { "x-forwarded-for": ip } });
      await v.next();
      hashes.push((await daemon.nextOpen()).ipHash);
      open.push(v);
    }
    for (const v of open) v.ws.terminate();
    expect(hashes[0]).toBe(hashes[1]); // same /64
    expect(new Set(hashes).size).toBe(4); // another /64 and each IPv4 address differ
  });

  test("the per-IP connection cap counts a /64 as one client", async () => {
    r = await testRelay({ admission: admitAll, trustedProxies: ["127.0.0.1"], limits: { maxConnectionsPerIp: 1 } });
    const hub = daemonKey().hub;
    const first = raw(`${r.url}/v1/viewer?hub=${hub}`, { headers: { "x-forwarded-for": "2001:db8::1" } });
    await first.next();
    expect(await attach(r.url, hub, { "x-forwarded-for": "2001:db8::2" })).toBe(CLOSE.rateLimited);
    expect(await attach(r.url, hub, { "x-forwarded-for": "2001:db8:0:1::1" })).toBe("relay.hub_offline");
    first.ws.terminate();
  });

  test("the upgrade rate counts a /64 as one client", async () => {
    r = await testRelay({
      admission: admitAll,
      trustedProxies: ["127.0.0.1"],
      limits: { upgradesPerMinutePerIp: 1 },
    });
    const hub = daemonKey().hub;
    expect(await attach(r.url, hub, { "x-forwarded-for": "2001:db8::1" })).toBe("relay.hub_offline");
    expect(await attach(r.url, hub, { "x-forwarded-for": "2001:db8::abcd" })).toBe(CLOSE.rateLimited);
    expect(await attach(r.url, hub, { "x-forwarded-for": "2001:db8:0:1::1" })).toBe("relay.hub_offline");
  });

  test("backoff after cuts covers the whole /64 for that hub", async () => {
    r = await testRelay({ admission: admitAll, trustedProxies: ["127.0.0.1"] });
    const hub = daemonKey().hub;
    const cut = (r.relay as unknown as { strike(v: { ip: string; hub: { id: string } }): void }).strike.bind(r.relay);
    cut({ ip: "2001:db8::1", hub: { id: hub } }); // forgiven
    cut({ ip: "2001:db8::1", hub: { id: hub } });
    expect(await attach(r.url, hub, { "x-forwarded-for": "2001:db8::77" })).toBe(CLOSE.rateLimited);
    expect(await attach(r.url, hub, { "x-forwarded-for": "2001:db8:0:1::1" })).toBe("relay.hub_offline");
  });
});
