import { afterEach, describe, expect, test } from "vitest";
import { createRelay, openAdmission, type Relay } from "../src/index.js";
import { type TestRelay, testRelay } from "../src/testing/index.js";
import { ADMIN_TOKEN, raw, until } from "./helpers.js";

let r: TestRelay | undefined;
afterEach(async () => {
  await r?.close();
  r = undefined;
});
const http = (url: string) => url.replace(/^ws/, "http");

describe("HTTP (wire 6.4)", () => {
  test("GET /health returns { ok: true }", async () => {
    r = await testRelay();
    const res = await fetch(`${http(r.url)}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect((await fetch(`${http(r.url)}/health`, { method: "POST" })).status).toBe(405);
  });

  test("/metrics needs the admin token, and does not exist without one", async () => {
    r = await testRelay();
    expect((await fetch(`${http(r.url)}/metrics`)).status).toBe(404);
    await r.close();

    r = await testRelay({ adminToken: ADMIN_TOKEN });
    const base = http(r.url);
    expect((await fetch(`${base}/metrics`)).status).toBe(401);
    expect(
      (await fetch(`${base}/metrics`, { headers: { authorization: "Bearer wrong-admin-token-000" } })).status,
    ).toBe(401);
    expect((await fetch(`${base}/metrics`, { method: "DELETE" })).status).toBe(405);
    const daemon = await r.daemon();
    const viewer = await r.viewer(daemon.hub);
    await viewer.online();
    viewer.send(Buffer.from("x"));
    await daemon.nextOpen();
    await daemon.nextFrame();
    const res = await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    const text = await res.text();
    expect(text).toContain("relay_hubs 1");
    expect(text).toContain("relay_viewers 1");
    expect(text).toContain('relay_registrations_total{result="ok"} 1');
    expect(text).toContain('relay_frames_total{direction="to_daemon"} 1');
    expect(text).toContain('relay_upgrades_total{role="viewer",result="accepted"} 1');
    expect(text).not.toContain(daemon.hub); // no hub ids in metrics
  });

  test("relay paths without an upgrade answer 426; everything else 404", async () => {
    r = await testRelay();
    expect((await fetch(`${http(r.url)}/v1/daemon`)).status).toBe(426);
    expect((await fetch(`${http(r.url)}/v1/viewer?hub=x`)).status).toBe(426);
    expect((await fetch(`${http(r.url)}/state`)).status).toBe(404);
  });

  test("short admin tokens are refused; listen twice and after close are errors", async () => {
    expect(() => createRelay({ admission: openAdmission(), adminToken: "short" })).toThrow(/adminToken/);
    // The same RFC 7230 rule as relay tokens: it travels in an Authorization header.
    expect(() => createRelay({ admission: openAdmission(), adminToken: "admin token with spaces" })).toThrow(
      /adminToken: tokens must be RFC 7230/,
    );
    const relay: Relay = createRelay({ admission: openAdmission() });
    const { url, origin, port } = await relay.listen({ port: 0 });
    expect(url).toBe(`ws://127.0.0.1:${port}`);
    expect(origin).toBe(url);
    expect(relay.origin).toBe(origin);
    await expect(relay.listen({ port: 0 })).rejects.toThrow(/already listening/);
    await relay.close();
    await relay.close();
    const closed = createRelay({ admission: openAdmission() });
    await closed.close();
    await expect(closed.listen({ port: 0 })).rejects.toThrow(/closed/);
  });

  test("listen on IPv6 loopback brackets the host; a busy port rejects", async () => {
    const relay = createRelay({ admission: openAdmission() });
    const { url, port } = await relay.listen({ port: 0, host: "::1" });
    expect(url).toBe(`ws://[::1]:${port}`);
    const second = createRelay({ admission: openAdmission() });
    await expect(second.listen({ port, host: "::1" })).rejects.toThrow(/EADDRINUSE/);
    await second.close();
    await relay.close();
  });

  test("close() does not wait for a slow admission: pending upgrades are destroyed and admission is aborted", async () => {
    let signal: AbortSignal | undefined;
    const relay = createRelay({
      admission: (request) => {
        signal = request.signal;
        return new Promise(() => {}); // never answers
      },
    });
    const { url } = await relay.listen({ port: 0 });
    const pending = raw(`${url}/v1/viewer?hub=vpd_aaaaaaaaaaaaaaaaaaaaaaaaaa`);
    await until(() => signal !== undefined);
    const started = Date.now();
    await relay.close();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(signal?.aborted).toBe(true);
    await expect(pending.opened).rejects.toThrow();
  });

  test("a server error after listen is logged, not thrown", async () => {
    const errors: unknown[] = [];
    const relay = createRelay({
      admission: openAdmission(),
      logger: { debug() {}, info() {}, warn() {}, error: (message, fields) => errors.push({ message, fields }) },
    });
    await relay.listen({ port: 0 });
    const server = (relay as unknown as { server: import("node:http").Server }).server;
    server.emit("error", Object.assign(new Error("too many open files"), { code: "EMFILE" }));
    expect(errors).toEqual([{ message: "server_error", fields: { code: "EMFILE", error: "too many open files" } }]);
    await relay.close();
  });
});
