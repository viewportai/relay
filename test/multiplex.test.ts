import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, test } from "vitest";
import { CLOSE } from "../src/errors.js";
import { decodeCloseBody, encodeFrame, OP, type TestRelay, testRelay } from "../src/testing/index.js";
import { ADMIN_TOKEN, raw, sleep, until } from "./helpers.js";

let r: TestRelay;
afterEach(async () => {
  await r?.close();
});

describe("multiplexing (wire 6.1)", () => {
  test("two viewers get distinct conn ids and their own traffic, both ways", async () => {
    r = await testRelay();
    const daemon = await r.daemon();
    const a = await r.viewer(daemon.hub);
    await a.online();
    const openA = await daemon.nextOpen();
    const b = await r.viewer(daemon.hub);
    await b.online();
    const openB = await daemon.nextOpen();
    expect(openA.conn).not.toBe(openB.conn);
    expect(openA.ipHash).toMatch(/^[0-9a-f]{64}$/);
    expect(openA.ipHash).toBe(openB.ipHash); // same IP, same hub
    expect(openA.ipHash).not.toContain("127.0.0.1"); // the raw address never leaks (a hex hash can contain "127" by chance)

    a.send(Buffer.from("from a"));
    b.send(Buffer.from("from b"));
    const frames = [await daemon.nextFrame(), await daemon.nextFrame()];
    expect(frames.map((f) => [f.op, f.conn, f.body.toString()]).sort()).toEqual(
      [
        [OP.data, openA.conn, "from a"],
        [OP.data, openB.conn, "from b"],
      ].sort(),
    );

    daemon.send(openB.conn, Buffer.from("to b"));
    daemon.send(openA.conn, Buffer.from("to a"));
    expect((await a.next()).toString()).toBe("to a");
    expect((await b.next()).toString()).toBe("to b");
  });

  test("conn ids are never reused on a daemon socket", async () => {
    r = await testRelay();
    const daemon = await r.daemon();
    const seen = new Set<number>();
    for (let i = 0; i < 5; i++) {
      const v = await r.viewer(daemon.hub);
      await v.online();
      const { conn } = await daemon.nextOpen();
      expect(seen.has(conn)).toBe(false);
      seen.add(conn);
      v.close();
      const closed = await daemon.nextFrame();
      expect(closed).toMatchObject({ op: OP.close, conn });
      expect(decodeCloseBody(closed.body)).toEqual({ code: 1000, reason: "" });
    }
  });

  test("ip_hash differs per hub, so daemons cannot correlate a viewer", async () => {
    r = await testRelay();
    const d1 = await r.daemon();
    const d2 = await r.daemon();
    await (await r.viewer(d1.hub)).online();
    await (await r.viewer(d2.hub)).online();
    expect((await d1.nextOpen()).ipHash).not.toBe((await d2.nextOpen()).ipHash);
  });

  test("the relay never inspects data bodies: arbitrary bytes pass through unchanged", async () => {
    r = await testRelay();
    const daemon = await r.daemon();
    const viewer = await r.viewer(daemon.hub);
    await viewer.online();
    const { conn } = await daemon.nextOpen();
    const bodies = [
      Buffer.from([0x00]), // one byte, not a known tag
      Buffer.from([0xff, 0x00, 0x10, 0x11, 0x12]), // unknown L2 tag, relay op bytes inside
      Buffer.from('{"type":"register"}'), // looks like relay control
      Buffer.from([0x01, ...Buffer.from('{"v":1,"mode":"session"}')]), // a preamble
      Buffer.from([0xc3, 0x28]), // invalid UTF-8
      randomBytes(64 * 1024),
    ];
    for (const body of bodies) {
      viewer.send(body);
      const frame = await daemon.nextFrame();
      expect(frame.op).toBe(OP.data);
      expect(frame.body.equals(body)).toBe(true);
      daemon.send(conn, body);
      expect((await viewer.next()).equals(body)).toBe(true);
    }
  });

  // Every L2 message starts with a one-byte tag (wire 4.1), so an empty one is never valid. It is dropped rather
  // than queued: forwarding it would cost the relay a queue entry for nothing.
  test("zero-length data messages are dropped in both directions, and the channel carries on", async () => {
    r = await testRelay({ adminToken: ADMIN_TOKEN });
    const daemon = await r.daemon();
    const viewer = await r.viewer(daemon.hub);
    await viewer.online();
    const { conn } = await daemon.nextOpen();
    for (let i = 0; i < 3; i++) viewer.send(Buffer.alloc(0));
    viewer.send(Buffer.from([0x03, 1]));
    const frame = await daemon.nextFrame();
    expect(frame.op).toBe(OP.data);
    expect(frame.body.equals(Buffer.from([0x03, 1]))).toBe(true);
    for (let i = 0; i < 3; i++) daemon.send(conn, Buffer.alloc(0));
    daemon.send(conn, Buffer.from([0x03, 2]));
    expect((await viewer.next()).equals(Buffer.from([0x03, 2]))).toBe(true);
    const res = await fetch(`${r.url.replace("ws://", "http://")}/metrics`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(await res.text()).toContain('relay_dropped_frames_total{reason="empty"} 6');
    expect(r.relay.stats()).toMatchObject({ daemons: 1, viewers: 1 });
  });

  test("a daemon close ends the viewer socket with 4100 and the daemon's reason", async () => {
    r = await testRelay();
    const daemon = await r.daemon();
    const viewer = await r.viewer(daemon.hub);
    await viewer.online();
    const { conn } = await daemon.nextOpen();
    daemon.closeConn(conn, 4100, "daemon.peer_unknown");
    expect(await viewer.closed).toEqual({ code: CLOSE.channelClosed, reason: "daemon.peer_unknown" });
    await until(() => r.relay.stats().viewers === 0);
    // Frames for the closed conn are dropped, not routed anywhere.
    daemon.send(conn, Buffer.from("late"));
    daemon.closeConn(conn);
  });

  test("long or invalid daemon close reasons are clipped or dropped", async () => {
    r = await testRelay();
    const daemon = await r.daemon();
    const v1 = await r.viewer(daemon.hub);
    await v1.online();
    const c1 = await daemon.nextOpen();
    daemon.closeConn(c1.conn, 4100, `daemon.${"é".repeat(100)}`);
    const closed = await v1.closed;
    expect(closed.code).toBe(CLOSE.channelClosed);
    expect(Buffer.byteLength(closed.reason)).toBeLessThanOrEqual(123);

    const v2 = await r.viewer(daemon.hub);
    await v2.online();
    const c2 = await daemon.nextOpen();
    daemon.ws.send(encodeFrame(OP.close, c2.conn, Buffer.from([0x0f, 0xa0, 0xc3, 0x28])));
    expect(await v2.closed).toEqual({ code: CLOSE.channelClosed, reason: "" });
  });

  test("malformed daemon frames, unknown ops and unknown conns are dropped; the hub stays up", async () => {
    r = await testRelay();
    const daemon = await r.daemon();
    const viewer = await r.viewer(daemon.hub);
    await viewer.online();
    const { conn } = await daemon.nextOpen();
    daemon.ws.send(Buffer.from([0x11, 0, 0])); // short
    daemon.ws.send(encodeFrame(OP.open, conn, Buffer.from("{}"))); // relay-to-daemon op
    daemon.ws.send(Buffer.concat([Buffer.from([0x7f, 0, 0, 0, conn]), Buffer.from("x")])); // unknown op
    daemon.send(conn + 1000, Buffer.from("nobody"));
    daemon.ws.send('{"type":"something_new"}'); // unknown control text: ignored
    daemon.send(conn, Buffer.from("ok"));
    expect((await viewer.next()).toString()).toBe("ok");
  });

  test("a text frame from a viewer closes it with 1003 and the daemon hears the close", async () => {
    r = await testRelay();
    const daemon = await r.daemon();
    const viewer = await r.viewer(daemon.hub);
    await viewer.online();
    const { conn } = await daemon.nextOpen();
    viewer.ws.send("hello");
    expect((await viewer.closed).code).toBe(1003);
    const frame = await daemon.nextFrame();
    expect(frame).toMatchObject({ op: OP.close, conn });
    expect(decodeCloseBody(frame.body)?.code).toBe(1003);
  });
});

describe("viewer side: offline and online (wire 6.2)", () => {
  test("a viewer of an absent hub hears hub_offline, then hub_online when the daemon registers", async () => {
    r = await testRelay();
    const { daemonKey } = await import("../src/testing/index.js");
    const key = daemonKey();
    const viewer = await r.viewer(key.hub);
    expect(await viewer.nextStatus()).toBe("relay.hub_offline");
    viewer.send(Buffer.from("dropped while offline"));
    await sleep(20);
    const daemon = await r.daemon({ key });
    expect(await viewer.nextStatus()).toBe("relay.hub_online");
    const { conn } = await daemon.nextOpen();
    viewer.send(Buffer.from("now"));
    const frame = await daemon.nextFrame();
    expect(frame).toMatchObject({ op: OP.data, conn });
    expect(frame.body.toString()).toBe("now"); // the offline frame never arrived
  });

  test("daemon drops: viewers hear hub_offline, stay open, and frames are dropped until it is back", async () => {
    r = await testRelay();
    const first = await r.daemon();
    const viewer = await r.viewer(first.hub);
    await viewer.online();
    const before = await first.nextOpen();
    first.close();
    expect(await viewer.nextStatus()).toBe("relay.hub_offline");
    viewer.send(Buffer.from("lost"));
    await sleep(20);
    expect(viewer.ws.readyState).toBe(viewer.ws.OPEN);
    expect(r.relay.stats()).toMatchObject({ hubs: 0, viewers: 1 });

    const again = await r.daemon({ key: first.key });
    expect(await viewer.nextStatus()).toBe("relay.hub_online");
    const after = await again.nextOpen();
    expect(after.conn).toBe(1); // a new socket has its own conn space
    expect(before.conn).toBe(1);
    viewer.send(Buffer.from("back"));
    expect((await again.nextFrame()).body.toString()).toBe("back");
  });

  test("status frames are exactly the contract's JSON", async () => {
    r = await testRelay();
    const { daemonKey } = await import("../src/testing/index.js");
    const key = daemonKey();
    const socket = raw(`${r.url}/v1/viewer?hub=${key.hub}`);
    expect(await socket.next()).toBe('{"type":"status","code":"relay.hub_offline"}');
    await r.daemon({ key });
    expect(await socket.next()).toBe('{"type":"status","code":"relay.hub_online"}');
    socket.ws.terminate();
  });
});
