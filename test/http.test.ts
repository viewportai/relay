import { createServer, type Server } from "node:http";
import net from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { requestPath } from "../src/http.js";
import { createRelay, openAdmission, type Relay, tokenAdmission } from "../src/index.js";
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

  test("listening on a host name without publicUrl warns that the origin is that literal name", async () => {
    const warns: { message: string; fields?: Record<string, unknown> }[] = [];
    const logger = {
      debug() {},
      info() {},
      error() {},
      warn: (message: string, fields?: Record<string, unknown>) => warns.push({ message, fields }),
    };
    const named = createRelay({ admission: openAdmission(), logger });
    const { port } = await named.listen({ port: 0, host: "localhost" });
    expect(named.origin).toBe(`ws://localhost:${port}`);
    expect(warns).toEqual([
      expect.objectContaining({
        message: "origin_from_hostname",
        fields: expect.objectContaining({ host: "localhost" }),
      }),
    ]);
    await named.close();
    warns.length = 0;
    for (const options of [{ host: "127.0.0.1" }, { host: "::1" }]) {
      const relay = createRelay({ admission: openAdmission(), logger });
      await relay.listen({ port: 0, ...options });
      await relay.close();
    }
    const withUrl = createRelay({ admission: openAdmission(), logger, publicUrl: "ws://localhost:7999" });
    await withUrl.listen({ port: 0, host: "localhost" });
    await withUrl.close();
    expect(warns).toEqual([]);
  });

  test("a plain ws:// public URL off loopback warns that tokens travel in cleartext; wss:// and loopback do not", async () => {
    const warns: string[] = [];
    const logger = { debug() {}, info() {}, error() {}, warn: (message: string) => warns.push(message) };
    const admission = tokenAdmission({ token: "test-token-not-a-secret-0123" });
    for (const publicUrl of ["ws://relay.example", "wss://relay.example", "ws://127.0.0.1:7999", "ws://[::1]:7999"]) {
      const relay = createRelay({ admission, logger, publicUrl });
      await relay.listen({ port: 0, host: "127.0.0.1" });
      await relay.close();
    }
    expect(warns).toEqual(["cleartext_public_url"]);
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

/** Send raw bytes and resolve with the status line of the answer (or "" if the socket just closes). */
function rawRequest(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let data = "";
    socket.setTimeout(5_000, () => {
      socket.destroy();
      reject(new Error("timeout"));
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
    });
    socket.on("error", () => {});
    socket.on("close", () => resolve(data.split("\r\n")[0] ?? ""));
    socket.write(request);
  });
}

const BAD_TARGETS = ["//x:99999", "//[", "//%zz", "//a b"];
const upgradeHeaders =
  "Host: a\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n" +
  "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Protocol: viewport.relay.v1\r\n";

describe("request targets that do not parse", () => {
  test("requestPath parses or returns undefined, never throws", () => {
    expect(requestPath("/health?x=1")).toBe("/health");
    expect(requestPath(undefined)).toBe("/");
    for (const target of BAD_TARGETS) expect(requestPath(target)).toBeUndefined();
  });

  test("HTTP and upgrade requests with each target get 400 and the relay stays up", async () => {
    r = await testRelay();
    const port = Number(new URL(r.url).port);
    for (const target of BAD_TARGETS) {
      expect(await rawRequest(port, `GET ${target} HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n`)).toMatch(
        /^HTTP\/1\.1 400 /,
      );
      expect(await rawRequest(port, `GET ${target} HTTP/1.1\r\n${upgradeHeaders}\r\n`)).toMatch(/^HTTP\/1\.1 400 /);
    }
    expect((await fetch(`${http(r.url)}/health`)).status).toBe(200);
  });

  test("handleRequest and handleUpgrade on an embedder's server answer 400 too", async () => {
    const relay = createRelay({ admission: openAdmission(), publicUrl: "ws://127.0.0.1:1" });
    const server: Server = createServer((req, res) => relay.handleRequest(req, res));
    server.on("upgrade", (req, socket, head) => relay.handleUpgrade(req, socket, head));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      for (const target of ["//x:99999", "//[", "//%zz"]) {
        expect(await rawRequest(port, `GET ${target} HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n`)).toMatch(
          /^HTTP\/1\.1 400 /,
        );
        expect(await rawRequest(port, `GET ${target} HTTP/1.1\r\n${upgradeHeaders}\r\n`)).toMatch(/^HTTP\/1\.1 400 /);
      }
    } finally {
      await relay.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("a handler that throws anyway becomes a 500, not a crash", async () => {
    const errors: string[] = [];
    const relay = createRelay({
      admission: openAdmission(),
      logger: { debug() {}, info() {}, warn() {}, error: (m) => errors.push(m) },
    });
    const req = { url: "/health", method: "GET", headers: {} } as never;
    let status = 0;
    let body = "";
    const res = {
      headersSent: false,
      writeHead(code: number) {
        if (code === 200) throw new Error("boom");
        status = code;
        return this;
      },
      end(text: string) {
        body = text;
      },
    } as never;
    relay.handleRequest(req, res);
    expect(status).toBe(500);
    expect(body).toBe('{"ok":false}');
    expect(errors).toEqual(["request_failed"]);
    await relay.close();
  });
});
