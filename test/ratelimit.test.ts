import { afterEach, describe, expect, test } from "vitest";
import { tokenAdmission } from "../src/admission.js";
import { CLOSE } from "../src/errors.js";
import { daemonKey, type TestRelay, testRelay } from "../src/testing/index.js";
import { DAEMON_TOKEN, raw, TOKEN, VIEWER_TOKEN } from "./helpers.js";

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

describe("upgrade rate: refusals per IP, admitted upgrades per (IP, token)", () => {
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

  test("refusals and admitted upgrades have separate budgets; a correct token is always checked", async () => {
    r = await testRelay({
      admission: tokenAdmission({ token: TOKEN, viewers: [VIEWER_TOKEN] }),
      limits: { upgradesPerMinutePerIp: 3 },
    });
    const hub = daemonKey().hub;
    expect(await attempt(r.url, hub, TOKEN)).toBe("relay.hub_offline"); // TOKEN admitted 1
    for (let i = 0; i < 3; i++) expect(await attempt(r.url, hub)).toBe(CLOSE.unauthorized);
    expect(await attempt(r.url, hub)).toBe(CLOSE.rateLimited); // failed budget spent: refusals are rate-limited
    expect(await attempt(r.url, hub, WRONG)).toBe(CLOSE.rateLimited); // wrong tokens share it
    // A token never admitted from this IP before is still checked and admitted.
    expect(await attempt(r.url, hub, VIEWER_TOKEN)).toBe("relay.hub_offline");
    expect(await attempt(r.url, hub, TOKEN)).toBe("relay.hub_offline"); // TOKEN admitted 2
    expect(await attempt(r.url, hub, TOKEN)).toBe("relay.hub_offline"); // TOKEN admitted 3
    // The admitted budget binds per (IP, token): TOKEN is spent, VIEWER_TOKEN is not.
    expect(await attempt(r.url, hub, TOKEN)).toBe(CLOSE.rateLimited);
    expect(await attempt(r.url, hub, VIEWER_TOKEN)).toBe("relay.hub_offline");
    const counters = (r.relay as unknown as { counters: Map<string, number> }).counters;
    expect(counters.get('relay_upgrades_total{role="viewer",result="rate_limited_failed"}')).toBe(2);
    expect(counters.get('relay_upgrades_total{role="viewer",result="rate_limited"}')).toBe(1);
  });

  test("125 wrong-token dials, then a daemon whose token was never admitted (as after a restart) registers", async () => {
    r = await testRelay({ admission: tokenAdmission({ daemons: [DAEMON_TOKEN], viewers: [VIEWER_TOKEN] }) });
    const codes: (string | number)[] = [];
    for (let i = 0; i < 125; i++) codes.push(await attempt(r.url, daemonKey().hub, WRONG));
    expect(codes.slice(0, 120).every((c) => c === CLOSE.unauthorized)).toBe(true);
    expect(codes.slice(120).every((c) => c === CLOSE.rateLimited)).toBe(true);
    const daemon = await r.daemon({ token: DAEMON_TOKEN });
    expect(r.relay.stats().daemons).toBe(1);
    const viewer = await r.viewer(daemon.hub, { token: VIEWER_TOKEN });
    await viewer.online();
  });

  test("under openAdmission, 250 upgrades with a fresh token each share one admitted budget and get rate-limited", async () => {
    r = await testRelay(); // openAdmission: the token is never checked, so it cannot key the budget
    const hub = daemonKey().hub;
    const codes: (string | number)[] = [];
    for (let i = 0; i < 250; i++) codes.push(await attempt(r.url, hub, `fresh-token-${i}-0123456789abcdef`));
    expect(codes.slice(0, 120).every((c) => c === "relay.hub_offline")).toBe(true);
    expect(codes.slice(120, 240).every((c) => c === CLOSE.rateLimited)).toBe(true);
    expect(codes.slice(240).every((c) => c === "HTTP 429")).toBe(true);
  });

  test("a valid token whose upgrades keep being refused is rate-limited: 4008, then plain 429", async () => {
    r = await testRelay({ admission: tokenAdmission({ daemons: [DAEMON_TOKEN], viewers: [VIEWER_TOKEN] }) });
    /** Codes for `n` dials, run-length encoded: [[code, count], ...]. */
    const runs = async (dial: () => Promise<string | number>, n: number) => {
      const out: [string | number, number][] = [];
      for (let i = 0; i < n; i++) {
        const code = await dial();
        const last = out.at(-1);
        if (last && last[0] === code) last[1]++;
        else out.push([code, 1]);
      }
      return out;
    };
    // Admitted, then refused (no hub id): every dial spends the admitted budget of (IP, VIEWER_TOKEN).
    const noHub = async () => {
      const v = raw(`${r!.url}/v1/viewer`, { headers: { authorization: `Bearer ${VIEWER_TOKEN}` } });
      try {
        await v.opened;
      } catch (error) {
        return (error as Error).message;
      }
      return (await v.closed).code;
    };
    expect(await runs(noHub, 400)).toEqual([
      [CLOSE.hubUnknown, 120],
      [CLOSE.rateLimited, 120],
      ["HTTP 429", 160],
    ]);
    // Refused by admission (a viewer token on the daemon path): the failed budget, the same shape.
    const wrongRole = async () => {
      const v = raw(`${r!.url}/v1/daemon`, { headers: { authorization: `Bearer ${VIEWER_TOKEN}` } });
      try {
        await v.opened;
      } catch (error) {
        return (error as Error).message;
      }
      return (await v.closed).code;
    };
    expect(await runs(wrongRole, 400)).toEqual([
      [CLOSE.forbidden, 120],
      [CLOSE.rateLimited, 120],
      ["HTTP 429", 160],
    ]);
    // Neither budget is the daemon token's: it still registers from the same IP.
    await r.daemon({ token: DAEMON_TOKEN });
    expect(r.relay.stats().daemons).toBe(1);
  });
});
