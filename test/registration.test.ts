import { afterEach, describe, expect, test } from "vitest";
import { CLOSE } from "../src/errors.js";
import { createRelay, openAdmission, type Relay, tokenAdmission } from "../src/index.js";
import { connectDaemon, daemonKey, registerProof, type TestRelay, testRelay } from "../src/testing/index.js";
import { raw, TOKEN, until } from "./helpers.js";

let relays: (TestRelay | Relay)[] = [];
afterEach(async () => {
  await Promise.all(relays.map((r) => r.close()));
  relays = [];
});
async function start(options: Parameters<typeof testRelay>[0] = {}) {
  const r = await testRelay(options);
  relays.push(r);
  return r;
}

/** Open a daemon socket and return the parsed challenge. */
async function challenged(url: string) {
  const socket = raw(`${url}/v1/daemon`);
  await socket.opened;
  const challenge = JSON.parse((await socket.next()) as string) as {
    type: string;
    relay_key_b64: string;
    nonce_b64: string;
  };
  return {
    socket,
    challenge,
    relayKey: Buffer.from(challenge.relay_key_b64, "base64url"),
    nonce: Buffer.from(challenge.nonce_b64, "base64url"),
  };
}

function registerMessage(key: ReturnType<typeof daemonKey>, relayKey: Buffer, nonce: Buffer, origin: string) {
  const proof = registerProof(key.privateKey, relayKey, { nonce, relayKey, daemonKey: key.publicKey, origin })!;
  return JSON.stringify({
    type: "register",
    daemon_key_b64: key.publicKey.toString("base64url"),
    proof_b64: proof.toString("base64url"),
  });
}

describe("daemon registration (wire 6.1)", () => {
  test("challenge, register, registered; the hub is the daemon_id", async () => {
    const r = await start({ name: "test-relay" });
    const { socket, challenge, relayKey, nonce } = await challenged(r.url);
    expect(challenge.type).toBe("challenge");
    expect(relayKey.byteLength).toBe(32);
    expect(nonce.byteLength).toBe(32);
    const key = daemonKey();
    socket.ws.send(registerMessage(key, relayKey, nonce, r.origin));
    expect(JSON.parse((await socket.next()) as string)).toEqual({
      type: "registered",
      hub: key.hub,
      relay: { name: "test-relay", version: "0.1.0" },
    });
    expect(r.relay.stats()).toMatchObject({ hubs: 1, daemons: 1, pendingDaemons: 0 });
  });

  test("each socket gets a fresh ephemeral key and nonce", async () => {
    const r = await start();
    const a = await challenged(r.url);
    const b = await challenged(r.url);
    expect(a.relayKey.equals(b.relayKey)).toBe(false);
    expect(a.nonce.equals(b.nonce)).toBe(false);
  });

  test("a proof bound to another origin closes with 4010", async () => {
    const r = await start();
    for (const origin of ["wss://relay.example", r.origin.replace("127.0.0.1", "localhost"), `${r.origin}/`]) {
      const { socket, relayKey, nonce } = await challenged(r.url);
      socket.ws.send(registerMessage(daemonKey(), relayKey, nonce, origin));
      expect(await socket.closed).toEqual({ code: CLOSE.registerFailed, reason: "relay.register_failed" });
    }
    expect(r.relay.stats().hubs).toBe(0);
  });

  test("a replayed register (old nonce) closes with 4010", async () => {
    const r = await start();
    const key = daemonKey();
    const first = await challenged(r.url);
    const message = registerMessage(key, first.relayKey, first.nonce, r.origin);
    first.socket.ws.send(message);
    await first.socket.next(); // registered
    first.socket.ws.close();
    await first.socket.closed;

    const second = await challenged(r.url);
    second.socket.ws.send(message);
    expect((await second.socket.closed).code).toBe(CLOSE.registerFailed);
  });

  test("a challenge answers one attempt: no retry on the same socket", async () => {
    const r = await start();
    const { socket, relayKey, nonce } = await challenged(r.url);
    socket.ws.send(JSON.stringify({ type: "register", daemon_key_b64: "x", proof_b64: "y" }));
    socket.ws.send(registerMessage(daemonKey(), relayKey, nonce, r.origin));
    expect((await socket.closed).code).toBe(CLOSE.protocolError); // the first, malformed attempt decided it
    expect(socket.messages).toHaveLength(1); // the challenge only
  });

  test("a challenge forwarded from another relay origin cannot register the daemon's hub here", async () => {
    // The attacker runs relay B (wss://evil.example). The honest daemon dials B, so it binds its proof to B's
    // origin. B forwards relay A's challenge to the daemon and replays the answer to A.
    const a = await start();
    const key = daemonKey();
    const atA = await challenged(a.url);
    const answeredForB = registerMessage(key, atA.relayKey, atA.nonce, "wss://evil.example");
    atA.socket.ws.send(answeredForB);
    expect((await atA.socket.closed).code).toBe(CLOSE.registerFailed);

    // Same with a real second relay on loopback.
    const b = await start();
    const atA2 = await challenged(a.url);
    atA2.socket.ws.send(registerMessage(key, atA2.relayKey, atA2.nonce, b.origin));
    expect((await atA2.socket.closed).code).toBe(CLOSE.registerFailed);
    expect(a.relay.stats().hubs).toBe(0);
  });

  test("non-canonical and low-order daemon keys are refused", async () => {
    const r = await start();
    const key = daemonKey();
    const bit255 = Buffer.from(key.publicKey);
    bit255[31] = bit255[31]! | 0x80; // same X25519 point, second encoding
    const p = Buffer.alloc(32, 0xff);
    p[0] = 0xed;
    p[31] = 0x7f;
    for (const daemonKeyBytes of [bit255, p, Buffer.alloc(32), Buffer.from(`01${"00".repeat(31)}`, "hex")]) {
      const { socket, relayKey, nonce } = await challenged(r.url);
      // A proof made with the real key over the alternate encoding: only canonicality stops it.
      const proof = registerProof(key.privateKey, relayKey, {
        nonce,
        relayKey,
        daemonKey: daemonKeyBytes,
        origin: r.origin,
      })!;
      socket.ws.send(
        JSON.stringify({
          type: "register",
          daemon_key_b64: daemonKeyBytes.toString("base64url"),
          proof_b64: proof.toString("base64url"),
        }),
      );
      expect((await socket.closed).code).toBe(CLOSE.registerFailed);
    }
    expect(r.relay.stats().hubs).toBe(0);
  });

  test("only a bad proof is 4010: binary is 1003, malformed is 1002, no answer is 1011 (a daemon retries those)", async () => {
    const r = await start({ limits: { registerTimeoutMs: 100 } });
    const bin = await challenged(r.url);
    bin.socket.ws.send(Buffer.from([0x11, 0, 0, 0, 1, 9]));
    expect((await bin.socket.closed).code).toBe(CLOSE.unsupportedData);

    const junk = await challenged(r.url);
    junk.socket.ws.send("{not json");
    expect((await junk.socket.closed).code).toBe(CLOSE.protocolError);

    const shape = await challenged(r.url);
    shape.socket.ws.send(JSON.stringify({ type: "register", daemon_key_b64: "short", proof_b64: "short" }));
    expect((await shape.socket.closed).code).toBe(CLOSE.protocolError);

    const silent = await challenged(r.url);
    expect((await silent.socket.closed).code).toBe(CLOSE.internalError);

    const wrong = await challenged(r.url);
    const key = daemonKey();
    wrong.socket.ws.send(registerMessage(key, wrong.relayKey, Buffer.alloc(32), r.origin)); // proof over another nonce
    expect(await wrong.socket.closed).toEqual({ code: CLOSE.registerFailed, reason: "relay.register_failed" });
    await until(() => r.relay.stats().connections === 0);
  });

  test("connectDaemon throws a clear refusal when the relay answers with a status instead of a challenge", async () => {
    const r = await start({ limits: { maxConnections: 1 } });
    await r.daemon();
    await expect(connectDaemon(r.url, { origin: r.origin })).rejects.toThrow(
      "relay refused the daemon: relay.rate_limited",
    );
  });

  test("re-registration with the same key replaces the hub; the old socket closes with 4009", async () => {
    const r = await start();
    const key = daemonKey();
    const first = await r.daemon({ key });
    const viewer = await r.viewer(key.hub);
    await viewer.online();
    const firstOpen = await first.nextOpen();

    const second = await r.daemon({ key });
    expect(await first.closed).toEqual({ code: CLOSE.hubReplaced, reason: "relay.hub_replaced" });
    // The viewer's channel died with the old socket; it hears offline then online, and the new socket gets an open.
    expect(await viewer.nextStatus()).toBe("relay.hub_offline");
    expect(await viewer.nextStatus()).toBe("relay.hub_online");
    const secondOpen = await second.nextOpen();
    expect(secondOpen.ipHash).toBe(firstOpen.ipHash);
    viewer.send(Buffer.from("after"));
    expect((await second.nextFrame()).body.toString()).toBe("after");
    expect(r.relay.stats()).toMatchObject({ hubs: 1, daemons: 1, viewers: 1 });
  });

  test("a different key cannot touch a live hub", async () => {
    const r = await start();
    const owner = await r.daemon();
    const other = await r.daemon();
    expect(other.hub).not.toBe(owner.hub);
    expect(owner.ws.readyState).toBe(owner.ws.OPEN);
    expect(r.relay.stats().hubs).toBe(2);
  });

  test("daemons are refused until the relay knows its origin", async () => {
    const relay = createRelay({ admission: openAdmission() });
    relays.push(relay);
    expect(relay.origin).toBeUndefined();
    const { createServer } = await import("node:http");
    const server = createServer();
    server.on("upgrade", (req, socket, head) => relay.handleUpgrade(req, socket, head));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const socket = raw(`ws://127.0.0.1:${port}/v1/daemon`);
    expect((await socket.closed).code).toBe(CLOSE.internalError);
    await new Promise((resolve) => server.close(resolve));
  });

  test("an external server with publicUrl registers daemons against that origin", async () => {
    // Token admission: openAdmission() refuses a public URL off loopback.
    const relay = createRelay({ admission: tokenAdmission({ token: TOKEN }), publicUrl: "wss://relay.example" });
    relays.push(relay);
    const { createServer } = await import("node:http");
    const server = createServer((req, res) => relay.handleRequest(req, res));
    server.on("upgrade", (req, socket, head) => relay.handleUpgrade(req, socket, head));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const daemon = await connectDaemon(`ws://127.0.0.1:${port}`, { origin: "wss://relay.example", token: TOKEN });
    expect(daemon.hub).toMatch(/^vpd_/);
    daemon.ws.terminate();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
});
