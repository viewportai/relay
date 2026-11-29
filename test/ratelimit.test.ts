import { afterEach, describe, expect, test } from "vitest";
import { tokenAdmission } from "../src/admission.js";
import { CLOSE } from "../src/errors.js";
import { daemonKey, type TestRelay, testRelay } from "../src/testing/index.js";
import { raw, TOKEN, VIEWER_TOKEN } from "./helpers.js";

let r: TestRelay | undefined;
afterEach(async () => {
  await r?.close();
  r = undefined;
});

const WRONG = "wrong-token-0123456789abcdef";

/** One viewer upgrade from 127.0.0.1: the first status code it hears, its close code, or "HTTP 429". */
async function attempt(url: string, hub: string, token?: string): Promise<string | number> {
  const v = raw(`${url}/v1/viewer?hub=${hub}`, token ? { headers: { authorization: `Bearer ${token}` } } : {});
  try {
    await v.opened;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("HTTP")) return error.message;
    return (await v.closed).code;
  }
  try {
    const first = JSON.parse((await v.next()) as string) as { code: string };
    if (first.code === "relay.rate_limited") return (await v.closed).code;
    v.ws.terminate();
    return first.code;
  } catch {
    return (await v.closed).code;
  }
}

describe("upgrade rate: failed and admitted upgrades have separate per-IP budgets", () => {
  test("a tokenless flood from an IP never locks out a token holder on the same IP", async () => {
    r = await testRelay({ admission: tokenAdmission({ token: TOKEN }) }); // default: 120 a minute per IP
    const hub = daemonKey().hub;
    for (let i = 0; i < 119; i++) expect(await attempt(r.url, hub)).toBe(CLOSE.unauthorized);
    expect(await attempt(r.url, hub, TOKEN)).toBe("relay.hub_offline");
    // Well past the failed budget (4008, then a plain 429 past twice it), the token holder still connects.
    const codes = new Set<string | number>();
    for (let i = 0; i < 125; i++) codes.add(await attempt(r.url, hub));
    expect(codes).toEqual(new Set([CLOSE.unauthorized, CLOSE.rateLimited, "HTTP 429"]));
    expect(await attempt(r.url, hub)).toBe("HTTP 429");
    expect(await attempt(r.url, hub, TOKEN)).toBe("relay.hub_offline");
    const counters = (r.relay as unknown as { counters: Map<string, number> }).counters;
    expect(counters.get('relay_upgrades_total{role="viewer",result="accepted"}')).toBe(2);
    expect(counters.get('relay_upgrades_total{role="viewer",result="unauthorized"}')).toBe(120);
  });

  test("the failed budget still limits: tokenless and guessed tokens are refused past it, apart from each other", async () => {
    r = await testRelay({
      admission: tokenAdmission({ token: TOKEN, viewers: [VIEWER_TOKEN] }),
      limits: { upgradesPerMinutePerIp: 3 },
    });
    const hub = daemonKey().hub;
    expect(await attempt(r.url, hub, TOKEN)).toBe("relay.hub_offline"); // admitted 1
    for (let i = 0; i < 3; i++) expect(await attempt(r.url, hub)).toBe(CLOSE.unauthorized);
    expect(await attempt(r.url, hub)).toBe(CLOSE.rateLimited); // tokenless budget spent
    // A tokenless flood leaves upgrades with a token alone, new tokens included.
    for (let i = 0; i < 3; i++) expect(await attempt(r.url, hub, WRONG)).toBe(CLOSE.unauthorized);
    expect(await attempt(r.url, hub, WRONG)).toBe(CLOSE.rateLimited); // guessing budget spent: no more guesses
    // Past the guessing budget only tokens already admitted from this IP reach admission.
    expect(await attempt(r.url, hub, TOKEN)).toBe("relay.hub_offline"); // admitted 2
    expect(await attempt(r.url, hub, VIEWER_TOKEN)).toBe(CLOSE.rateLimited);
    expect(await attempt(r.url, hub, TOKEN)).toBe("relay.hub_offline"); // admitted 3
    // The admitted budget still binds token holders.
    expect(await attempt(r.url, hub, TOKEN)).toBe(CLOSE.rateLimited);
    const counters = (r.relay as unknown as { counters: Map<string, number> }).counters;
    expect(counters.get('relay_upgrades_total{role="viewer",result="rate_limited_failed"}')).toBe(3);
    expect(counters.get('relay_upgrades_total{role="viewer",result="rate_limited"}')).toBe(1);
  });
});
