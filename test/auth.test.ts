import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, test } from "vitest";
import { isOpenAdmission, lowEntropyToken } from "../src/admission.js";
import { CLOSE } from "../src/errors.js";
import { createRelay, openAdmission, type Relay, tokenAdmission } from "../src/index.js";
import { connectDaemon, connectViewer, daemonKey, type TestRelay, testRelay } from "../src/testing/index.js";
import { parseUpgradeAuth } from "../src/upgrade.js";
import { DAEMON_TOKEN, raw, TOKEN, until, VIEWER_TOKEN } from "./helpers.js";

let r: TestRelay | undefined;
afterEach(async () => {
  await r?.close();
  r = undefined;
});

describe("token auth forms (wire 6.1)", () => {
  test("bearer header and the Sec-WebSocket-Protocol form both work; only viewport.relay.v1 is echoed", async () => {
    r = await testRelay({ admission: tokenAdmission({ token: TOKEN }) });
    const byHeader = await r.daemon({ token: TOKEN });
    const byProtocol = await r.daemon({ token: TOKEN, tokenIn: "protocol" });
    expect(byHeader.ws.protocol).toBe("");
    expect(byProtocol.ws.protocol).toBe("viewport.relay.v1");
    const viewer = await r.viewer(byProtocol.hub, { token: TOKEN, tokenIn: "protocol" });
    expect(viewer.protocol).toBe("viewport.relay.v1");
    expect(await viewer.nextStatus()).toBe("relay.hub_online");
  });

  test("missing, wrong or malformed tokens close with 4001", async () => {
    r = await testRelay({ admission: tokenAdmission({ token: TOKEN }) });
    const hub = daemonKey().hub;
    const cases = [
      {},
      { headers: { authorization: "Bearer wrong-token-0123456789" } },
      { headers: { authorization: `Basic ${TOKEN}` } },
      { headers: { authorization: `Bearer ${TOKEN} extra` } },
      { protocols: ["viewport.relay.v1", "auth.wrong-token-0123456789"] },
      { protocols: ["viewport.relay.v1", `auth.${TOKEN}`, `auth.${TOKEN}2`] },
      { protocols: ["viewport.relay.v1", `auth.${TOKEN}`], headers: { authorization: `Bearer ${DAEMON_TOKEN}` } },
    ];
    for (const options of cases) {
      const socket = raw(`${r.url}/v1/viewer?hub=${hub}`, options);
      expect(await socket.closed).toEqual({ code: CLOSE.unauthorized, reason: "relay.unauthorized" });
    }
  });

  test("an auth. entry without viewport.relay.v1 never yields an open socket", async () => {
    r = await testRelay({ admission: tokenAdmission({ token: TOKEN }) });
    const socket = raw(`${r.url}/v1/viewer?hub=${daemonKey().hub}`, { protocols: [`auth.${TOKEN}`] });
    await expect(socket.opened).rejects.toThrow();
    expect(socket.messages).toEqual([]);
  });

  test("header and protocol carrying the same token is fine", async () => {
    r = await testRelay({ admission: tokenAdmission({ token: TOKEN }) });
    const socket = raw(`${r.url}/v1/viewer?hub=${daemonKey().hub}`, {
      protocols: ["viewport.relay.v1", `auth.${TOKEN}`],
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(await socket.next()).toContain("relay.hub_offline");
    socket.ws.terminate();
  });

  test("separate daemon and viewer lists: a token for the other role gets 4003", async () => {
    r = await testRelay({ admission: tokenAdmission({ daemons: [DAEMON_TOKEN], viewers: [VIEWER_TOKEN] }) });
    const daemon = await r.daemon({ token: DAEMON_TOKEN });
    const viewer = await r.viewer(daemon.hub, { token: VIEWER_TOKEN });
    expect(await viewer.nextStatus()).toBe("relay.hub_online");

    const viewerAsDaemon = raw(`${r.url}/v1/daemon`, { headers: { authorization: `Bearer ${VIEWER_TOKEN}` } });
    expect(await viewerAsDaemon.closed).toEqual({ code: CLOSE.forbidden, reason: "relay.forbidden" });
    const daemonAsViewer = raw(`${r.url}/v1/viewer?hub=${daemon.hub}`, {
      protocols: ["viewport.relay.v1", `auth.${DAEMON_TOKEN}`],
    });
    expect((await daemonAsViewer.closed).code).toBe(CLOSE.forbidden);
  });

  test("a malformed or missing hub id closes with 4004 (after auth)", async () => {
    r = await testRelay({ admission: tokenAdmission({ token: TOKEN }) });
    const auth = { headers: { authorization: `Bearer ${TOKEN}` } };
    for (const query of ["", "?hub=", "?hub=vpd_short", `?hub=VPD_${"a".repeat(26)}`, `?hub=vpd_${"a".repeat(25)}1`]) {
      const socket = raw(`${r.url}/v1/viewer${query}`, auth);
      expect(await socket.closed).toEqual({ code: CLOSE.hubUnknown, reason: "relay.hub_unknown" });
    }
    const hub = daemonKey().hub;
    const twice = raw(`${r.url}/v1/viewer?hub=${hub}&hub=${hub}`, auth);
    expect((await twice.closed).code).toBe(CLOSE.hubUnknown);
    const unauthenticated = raw(`${r.url}/v1/viewer?hub=nope`);
    expect((await unauthenticated.closed).code).toBe(CLOSE.unauthorized);
  });

  test("unknown paths are 404 before any WebSocket handshake", async () => {
    r = await testRelay();
    const socket = raw(`${r.url}/ws`);
    await expect(socket.opened).rejects.toThrow("HTTP 404");
  });

  test("a throwing admission fails closed with 1011", async () => {
    r = await testRelay({
      admission: async () => {
        throw new Error("backend down");
      },
    });
    const socket = raw(`${r.url}/v1/daemon`);
    expect((await socket.closed).code).toBe(CLOSE.internalError);
  });

  test("admission that does not answer within registerTimeoutMs is refused with 1011 and its signal aborts", async () => {
    const signals: AbortSignal[] = [];
    r = await testRelay({
      limits: { registerTimeoutMs: 100 },
      admission: ({ signal }) => {
        if (signal) signals.push(signal);
        return new Promise(() => {});
      },
    });
    const socket = raw(`${r.url}/v1/viewer?hub=${daemonKey().hub}`);
    expect((await socket.closed).code).toBe(CLOSE.internalError);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
  });

  test("upgrades waiting on admission count toward maxConnections", async () => {
    const waiting: (() => void)[] = [];
    r = await testRelay({
      limits: { maxConnections: 2, registerTimeoutMs: 5_000 },
      admission: () =>
        new Promise((resolve) => {
          waiting.push(() => resolve({ ok: true }));
        }),
    });
    const hub = daemonKey().hub;
    const first = raw(`${r.url}/v1/viewer?hub=${hub}`);
    const second = raw(`${r.url}/v1/viewer?hub=${hub}`);
    await until(() => waiting.length === 2);
    const third = raw(`${r.url}/v1/viewer?hub=${hub}`);
    expect(JSON.parse((await third.next()) as string)).toMatchObject({ code: "relay.rate_limited" });
    expect((await third.closed).code).toBe(CLOSE.rateLimited);
    expect(waiting).toHaveLength(2); // refused before admission was asked
    for (const go of waiting) go();
    await first.opened;
    await second.opened;
    expect(r.relay.stats().connections).toBe(2);
    first.ws.close();
    second.ws.close();
  });

  test("a custom admission sees role, token, hub and ip", async () => {
    const seen: unknown[] = [];
    r = await testRelay({
      admission: async (request) => {
        seen.push(request);
        return { ok: true };
      },
    });
    const daemon = await r.daemon({ token: TOKEN });
    await connectViewer(r.url, daemon.hub);
    expect(seen).toEqual([
      { role: "daemon", token: TOKEN, ip: "127.0.0.1", forwarded: false, signal: expect.any(AbortSignal) },
      {
        role: "viewer",
        token: undefined,
        hub: daemon.hub,
        ip: "127.0.0.1",
        forwarded: false,
        signal: expect.any(AbortSignal),
      },
    ]);
  });
});

describe("parseUpgradeAuth", () => {
  test.each([
    [undefined, undefined, { ok: true, token: undefined }],
    [`Bearer ${TOKEN}`, undefined, { ok: true, token: TOKEN }],
    [`bearer ${TOKEN}`, undefined, { ok: true, token: TOKEN }],
    [undefined, `viewport.relay.v1, auth.${TOKEN}`, { ok: true, token: TOKEN }],
    [undefined, `auth.${TOKEN},viewport.relay.v1`, { ok: true, token: TOKEN }],
    [undefined, "viewport.relay.v1", { ok: true, token: undefined }],
    [undefined, "viewport.relay.v1, auth.", { ok: false }],
    [undefined, "viewport.relay.v1, auth.a b", { ok: false }],
    ["Bearer ", undefined, { ok: false }],
    ["Bearer aé", undefined, { ok: false }],
  ])("%s | %s", (authorization, protocol, expected) => {
    expect(parseUpgradeAuth(authorization, protocol)).toEqual(expected);
  });
});

describe("tokenAdmission and openAdmission", () => {
  test("tokens too regular to be random are refused; random hex tokens of 16 and 64 characters pass", () => {
    for (const bad of ["aaaaaaaaaaaaaaaa", "abababababababababababab", "abcdefghijklmnopqrst", "zyxwvutsrqponmlk"]) {
      expect(lowEntropyToken(bad)).toBe(true);
      expect(() => tokenAdmission({ token: bad })).toThrow(/too regular/);
    }
    for (let i = 0; i < 2_000; i++) {
      expect(lowEntropyToken(randomBytes(8).toString("hex"))).toBe(false);
      expect(lowEntropyToken(randomBytes(32).toString("hex"))).toBe(false);
    }
    expect(() => tokenAdmission({ viewers: ["qqqqqqqqqqqqqqqqqqqq"] })).toThrow(/^viewer token: .*too regular/);
  });

  test("a run of consecutive hex digits half the token or longer is refused; a shorter run beside random text passes", () => {
    for (const bad of [
      "0123456789abcdef",
      "fedcba9876543210",
      "0123456789ABCDEF",
      "token-0123456789abcdef",
      "x7-3456789abcdef",
      "relay-tok3n-0123456789abcdef",
    ]) {
      expect(lowEntropyToken(bad), bad).toBe(true);
      expect(() => tokenAdmission({ token: bad }), bad).toThrow(/too regular/);
    }
    // A 10-character run in a 31-character token, and runs broken by a non-hex character or a change of direction.
    for (const ok of ["t0ken-for-both-roles-0123456789", "01234-56789abcd-k3q9xz", "0123454321fedcbA9x"]) {
      expect(lowEntropyToken(ok), ok).toBe(false);
    }
  });

  test("reads VIEWPORT_RELAY_TOKEN by default and refuses to run without a token", async () => {
    const saved = process.env.VIEWPORT_RELAY_TOKEN;
    try {
      process.env.VIEWPORT_RELAY_TOKEN = TOKEN;
      const admission = tokenAdmission();
      expect(await admission({ role: "daemon", token: TOKEN, ip: "1.2.3.4" })).toEqual({
        ok: true,
        principal: "daemon-token:0",
      });
      expect(await admission({ role: "viewer", token: undefined, ip: "1.2.3.4" })).toEqual({
        ok: false,
        code: "relay.unauthorized",
      });
      expect(await admission({ role: "viewer", token: "bad token", ip: "1.2.3.4" })).toMatchObject({ ok: false });
      delete process.env.VIEWPORT_RELAY_TOKEN;
      expect(() => tokenAdmission()).toThrow(expect.objectContaining({ code: "relay.invalid_config" }));
      expect(() => createRelay()).toThrow(/No relay token/);
    } finally {
      if (saved === undefined) delete process.env.VIEWPORT_RELAY_TOKEN;
      else process.env.VIEWPORT_RELAY_TOKEN = saved;
    }
  });

  test("tokens must be RFC 7230 token characters and long enough", () => {
    expect(() => tokenAdmission({ token: "has space in it 0123456789" })).toThrow(/^token: .*token characters/);
    expect(() => tokenAdmission({ daemons: ["short"] })).toThrow(/^daemon token: .*at least 16/);
    expect(() => tokenAdmission({ viewers: ["ok-token-0123456789", "é".repeat(20)] })).toThrow();
    const saved = process.env.VIEWPORT_RELAY_TOKEN;
    process.env.VIEWPORT_RELAY_TOKEN = "short";
    try {
      expect(() => tokenAdmission()).toThrow(/^VIEWPORT_RELAY_TOKEN: /);
    } finally {
      if (saved === undefined) delete process.env.VIEWPORT_RELAY_TOKEN;
      else process.env.VIEWPORT_RELAY_TOKEN = saved;
    }
  });

  test("openAdmission admits loopback only, and the relay refuses to expose it", async () => {
    const open = openAdmission();
    expect(isOpenAdmission(open)).toBe(true);
    expect(isOpenAdmission(tokenAdmission({ token: TOKEN }))).toBe(false);
    for (const ip of ["127.0.0.1", "127.8.8.8", "::1", "::ffff:127.0.0.1"]) {
      expect(await open({ role: "viewer", token: undefined, ip })).toEqual({ ok: true, principal: "open" });
    }
    expect(await open({ role: "viewer", token: undefined, ip: "10.0.0.1" })).toEqual({
      ok: false,
      code: "relay.forbidden",
    });
    expect(() => createRelay({ admission: open, publicUrl: "wss://relay.example" })).toThrow(/non-loopback publicUrl/);
    const relay: Relay = createRelay({ admission: open, publicUrl: "ws://127.0.0.1:7072" });
    await expect(relay.listen({ host: "0.0.0.0", port: 0 })).rejects.toThrow(/only listens on loopback/);
    await relay.close();
    expect(() => createRelay({ admission: open, trustedProxies: ["10.0.0.1"] })).toThrow(/trustedProxies/);
  });

  test("openAdmission refuses proxied requests: X-Forwarded-For, Forwarded or X-Real-IP", async () => {
    const open = openAdmission();
    expect(await open({ role: "viewer", token: undefined, ip: "127.0.0.1", forwarded: true })).toEqual({
      ok: false,
      code: "relay.forbidden",
    });
    r = await testRelay();
    const hub = daemonKey().hub;
    const proxies: Record<string, string>[] = [
      { "x-forwarded-for": "203.0.113.9" },
      { forwarded: "for=203.0.113.9" },
      { "x-real-ip": "203.0.113.9" },
    ];
    for (const headers of proxies) {
      const proxied = raw(`${r.url}/v1/viewer?hub=${hub}`, { headers });
      expect((await proxied.closed).code).toBe(CLOSE.forbidden);
    }
    const direct = await r.viewer(hub);
    expect(direct).toBeDefined();
  });

  test("openAdmission refuses a non-loopback Origin, so a web page cannot use it; loopback origins pass", async () => {
    const open = openAdmission();
    const ask = (origin: string) => open({ role: "viewer", token: undefined, ip: "127.0.0.1", origin });
    for (const origin of ["https://evil.example", "http://127.0.0.1.evil.example", "null", "garbage"]) {
      expect(await ask(origin)).toEqual({ ok: false, code: "relay.forbidden" });
    }
    for (const origin of ["http://localhost:3000", "http://127.0.0.1:5173", "http://[::1]:8080"]) {
      expect(await ask(origin)).toEqual({ ok: true, principal: "open" });
    }
    r = await testRelay();
    const hub = daemonKey().hub;
    for (const origin of ["https://evil.example", "null"]) {
      const page = raw(`${r.url}/v1/viewer?hub=${hub}`, { origin });
      expect((await page.closed).code).toBe(CLOSE.forbidden);
      const daemonFromPage = raw(`${r.url}/v1/daemon`, { origin });
      expect((await daemonFromPage.closed).code).toBe(CLOSE.forbidden);
    }
    const local = raw(`${r.url}/v1/viewer?hub=${hub}`, { origin: "http://localhost:3000" });
    expect(JSON.parse((await local.next()) as string)).toEqual({ type: "status", code: "relay.hub_offline" });
    local.ws.close();
  });

  test("a custom admission sees the Origin header", async () => {
    const origins: (string | undefined)[] = [];
    r = await testRelay({
      admission: async ({ origin }) => {
        origins.push(origin);
        return { ok: true };
      },
    });
    const page = raw(`${r.url}/v1/viewer?hub=${daemonKey().hub}`, { origin: "https://app.example" });
    await page.next();
    page.ws.close();
    expect(origins).toEqual(["https://app.example"]);
  });

  test("testRelay with admission: undefined still uses open admission, not the token default", async () => {
    const saved = process.env.VIEWPORT_RELAY_TOKEN;
    delete process.env.VIEWPORT_RELAY_TOKEN;
    try {
      r = await testRelay({ admission: undefined });
      const viewer = await r.viewer(daemonKey().hub); // no token: only open admission lets it in
      expect(await viewer.nextStatus()).toBe("relay.hub_offline");
    } finally {
      if (saved !== undefined) process.env.VIEWPORT_RELAY_TOKEN = saved;
    }
  });

  test("listening off loopback needs publicUrl", async () => {
    const relay = createRelay({ admission: tokenAdmission({ token: TOKEN }) });
    await expect(relay.listen({ host: "0.0.0.0", port: 0 })).rejects.toThrow(/publicUrl/);
    await relay.close();
    expect(() => createRelay({ admission: openAdmission(), publicUrl: "https://relay.example" })).toThrow(
      expect.objectContaining({ code: "relay.invalid_config" }),
    );
  });

  test("connectDaemon against a token relay rejects without a token", async () => {
    r = await testRelay({ admission: tokenAdmission({ token: TOKEN }) });
    await expect(connectDaemon(r.url, { origin: r.origin })).rejects.toThrow(/4001|closed/);
  });
});
