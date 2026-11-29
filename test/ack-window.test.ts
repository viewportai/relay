// The daemon outbox's acked window, driven by hand: fake sockets, a fake clock, no timers, no real network. Each
// test steps simulated time and checks what the relay wrote, pinged and cut.
import { afterEach, describe, expect, test } from "vitest";
import { openAdmission } from "../src/admission.js";
import { createRelay, type Relay } from "../src/relay.js";

const KIB = 1024;
const WINDOW = 64 * KIB; // SEND_WINDOW
const MAX_UNACKED = 1024 * KIB;

interface Internals {
  forward(daemon: unknown, viewer: unknown, data: Buffer): void;
  onViewerMessage(viewer: unknown, data: Buffer, isBinary: boolean): void;
  pump(daemon: unknown): void;
  onAck(daemon: unknown, data: Buffer): void;
  checkPressure(daemon: unknown): void;
  holding(session: unknown): number;
}

/** A daemon socket: `drainPerStep` bytes leave its buffer per step; pongs come back `rttSteps` steps after a ping. */
function fakeDaemonSocket(opts: { drainPerStep: number; rttSteps: number; pong: boolean }) {
  const writes: { bytes: number; done: () => void }[] = [];
  const pings: { data: Buffer; due: number }[] = [];
  let step = 0;
  let pinged = 0;
  const ws = {
    bufferedAmount: 0,
    closedWith: undefined as number | undefined,
    send(frame: Buffer, _opts: unknown, done: () => void) {
      ws.bufferedAmount += frame.byteLength;
      writes.push({ bytes: frame.byteLength, done });
    },
    ping(data: Buffer) {
      pinged++;
      pings.push({ data: Buffer.from(data), due: step + opts.rttSteps });
    },
    terminate() {},
    close(code: number) {
      ws.closedWith ??= code;
    },
    on() {},
  };
  return {
    ws,
    get pinged() {
      return pinged;
    },
    /** One step: the socket drains what it can (send callbacks fire), then due pongs arrive. */
    tick(onPong: (data: Buffer) => void) {
      step++;
      let budget = opts.drainPerStep;
      while (writes.length > 0 && budget >= writes[0]!.bytes) {
        const w = writes.shift()!;
        budget -= w.bytes;
        ws.bufferedAmount -= w.bytes;
        w.done();
      }
      while (opts.pong && pings.length > 0 && pings[0]!.due <= step) onPong(pings.shift()!.data);
    },
  };
}

function setup(sock: ReturnType<typeof fakeDaemonSocket>, clock: { now: number }) {
  relay = createRelay({ admission: openAdmission(), clock: { now: () => clock.now } });
  const internals = relay as unknown as Internals;
  const hub = { id: "vpd_test", daemon: undefined as unknown, viewers: new Set<unknown>() };
  const daemon = {
    kind: "daemon",
    ws: sock.ws,
    ip: "127.0.0.1",
    alive: true,
    done: false,
    challenge: undefined,
    timer: undefined,
    hub,
    name: undefined,
    nextConn: 2,
    conns: new Map<number, unknown>(),
    retired: 0,
    gatedSince: undefined as number | undefined,
    drainMark: 0,
    drainedAt: 0,
    probedAt: 0,
    outbox: [] as unknown[],
    outboxBytes: 0,
    socketBytes: 0,
    socketItems: 0,
    written: 0,
    acked: 0,
    acks: [] as unknown[],
    beats: [] as Buffer[],
    stalledSince: undefined as number | undefined,
    stallTimer: undefined as NodeJS.Timeout | undefined,
    gateTimer: undefined as NodeJS.Timeout | undefined,
  };
  hub.daemon = daemon;
  made.push(daemon);
  const viewerWs = {
    isPaused: false,
    bufferedAmount: 0,
    closedWith: undefined as number | undefined,
    pause() {
      viewerWs.isPaused = true;
    },
    resume() {
      viewerWs.isPaused = false;
    },
    send() {},
    close(code: number) {
      viewerWs.closedWith ??= code;
    },
    terminate() {},
  };
  const viewer = {
    kind: "viewer",
    ws: viewerWs,
    ip: "127.0.0.2",
    alive: true,
    done: false,
    hub,
    ipHash: "0",
    conn: 1,
    queued: 0,
    retiredOn: undefined,
    held: [],
    heldBytes: 0,
    outBytes: 0,
    outItems: 0,
    outbox: [],
    socketItems: 0,
    socketBytes: 0,
  };
  hub.viewers.add(viewer);
  daemon.conns.set(1, viewer);
  return { internals, daemon, viewer, onPong: (data: Buffer) => internals.onAck(daemon, data) };
}

let relay: Relay | undefined;
/** Fake daemons made by `setup`: their stall and gate timers are stopped after each test. */
const made: { done: boolean; stallTimer?: NodeJS.Timeout; gateTimer?: NodeJS.Timeout }[] = [];
afterEach(async () => {
  for (const d of made.splice(0)) {
    d.done = true;
    clearTimeout(d.stallTimer);
    clearInterval(d.gateTimer);
  }
  await relay?.close();
  relay = undefined;
});

describe("acked write window", () => {
  // TLS, or the kernel, as the bottleneck: the socket's own buffer holds the pump back, not the acks. Small frames
  // give one send callback each; the relay must still ping once per window, never once per callback.
  test("blocked on the socket, it pings once per window and the ack list stays small", () => {
    const clock = { now: 0 };
    const sock = fakeDaemonSocket({ drainPerStep: 32 * KIB, rttSteps: 1, pong: true });
    const { internals, daemon, onPong } = setup(sock, clock);
    const total = 8 * 1024 * KIB;
    for (let sent = 0; sent < total; sent += KIB) {
      (daemon.outbox as { frame: Buffer; done: undefined }[]).push({ frame: Buffer.alloc(KIB), done: undefined });
      daemon.outboxBytes += KIB;
    }
    internals.pump(daemon);
    let maxAcks = 0;
    for (let i = 0; i < 10_000 && (daemon.outbox.length > 0 || sock.ws.bufferedAmount > 0); i++) {
      clock.now += 10;
      sock.tick(onPong);
      maxAcks = Math.max(maxAcks, daemon.acks.length);
    }
    expect(daemon.written).toBe(total);
    expect(sock.pinged).toBeLessThanOrEqual(total / WINDOW + 1);
    expect(maxAcks).toBeLessThanOrEqual(3);
  });

  // A daemon that never pongs gets at most the window, a bounded number of pings, and nothing more.
  test("without pongs, writing stops at the window and pings stop with it", () => {
    const clock = { now: 0 };
    const sock = fakeDaemonSocket({ drainPerStep: 1024 * KIB, rttSteps: 1, pong: false });
    const { internals, daemon, onPong } = setup(sock, clock);
    for (let i = 0; i < 4 * 1024; i++) {
      (daemon.outbox as { frame: Buffer; done: undefined }[]).push({ frame: Buffer.alloc(KIB), done: undefined });
      daemon.outboxBytes += KIB;
    }
    internals.pump(daemon);
    for (let i = 0; i < 1_000; i++) {
      clock.now += 10;
      sock.tick(onPong);
    }
    expect(daemon.written).toBe(MAX_UNACKED);
    expect(sock.pinged).toBe(MAX_UNACKED / WINDOW);
    expect(daemon.acks.length).toBe(MAX_UNACKED / WINDOW);
  });

  // Pongs carry a random nonce: a pong the relay never asked for acks nothing.
  test("a pong with an unknown or forged payload acks nothing", () => {
    const clock = { now: 0 };
    const sock = fakeDaemonSocket({ drainPerStep: 1024 * KIB, rttSteps: 1, pong: false });
    const { internals, daemon, onPong } = setup(sock, clock);
    for (let i = 0; i < 2 * 1024; i++) {
      (daemon.outbox as { frame: Buffer; done: undefined }[]).push({ frame: Buffer.alloc(KIB), done: undefined });
      daemon.outboxBytes += KIB;
    }
    internals.pump(daemon);
    for (let i = 0; i < 100; i++) sock.tick(onPong);
    expect(daemon.written).toBe(MAX_UNACKED);
    for (let tag = 0; tag < 64; tag++) {
      const forged = Buffer.alloc(9);
      forged[0] = 0x61;
      forged.writeUInt32BE(tag, 5);
      internals.onAck(daemon, forged);
    }
    internals.onAck(daemon, Buffer.alloc(0)); // a heartbeat pong
    expect(daemon.acked).toBe(0);
    expect(daemon.written).toBe(MAX_UNACKED);
  });

  // One honest viewer uploading 4 MB/s to a daemon 200 ms away (pongs return a round trip after each ping): the
  // window keeps up, its queue stays far under the 4 MiB budget, and it is never cut.
  test("a viewer uploading 4 MB/s over a 200 ms round trip is not cut", () => {
    const clock = { now: 0 };
    const sock = fakeDaemonSocket({ drainPerStep: Number.MAX_SAFE_INTEGER, rttSteps: 20, pong: true });
    const { internals, daemon, viewer, onPong } = setup(sock, clock);
    const message = 40_000; // per 10 ms step: 4 MB/s
    let sent = 0;
    let maxQueued = 0;
    for (let i = 0; i < 2_000; i++) {
      clock.now += 10; // 20 s in all
      internals.forward(daemon, viewer, Buffer.alloc(message));
      sent += message + 5;
      sock.tick(onPong);
      maxQueued = Math.max(maxQueued, daemon.outboxBytes + sock.ws.bufferedAmount);
    }
    expect(viewer.done).toBe(false);
    expect(daemon.done).toBe(false);
    expect(daemon.gatedSince).toBeUndefined();
    expect(maxQueued).toBeLessThan(1024 * KIB);
    expect(daemon.written).toBeGreaterThan(sent - MAX_UNACKED - 2 * WINDOW);
  });

  // A daemon that never pongs a nonce it was sent, whatever pongs of its own it sends, is closed once its window
  // has been full for slowDaemonMs, even with nothing held back (wire 6.3).
  test("a full window with only unsolicited pongs is closed with 4013 at slowDaemonMs, gated or not", () => {
    const clock = { now: 0 };
    const sock = fakeDaemonSocket({ drainPerStep: 1024 * KIB, rttSteps: 1, pong: false });
    const { internals, daemon, viewer, onPong } = setup(sock, clock);
    for (let i = 0; i < 1_100; i++) internals.forward(daemon, viewer, Buffer.alloc(KIB));
    daemon.alive = false;
    const slowDaemonMs = 10_000;
    for (let t = 0; t < slowDaemonMs; t += 100) {
      sock.tick(onPong);
      onPong(Buffer.alloc(0));
      onPong(Buffer.concat([Buffer.of(0x61), Buffer.alloc(8, t % 256)]));
      onPong(Buffer.concat([Buffer.of(0x68), Buffer.alloc(8, t % 256)]));
      internals.checkPressure(daemon);
      expect(sock.ws.closedWith).toBeUndefined();
      clock.now += 100;
    }
    expect(daemon.written - daemon.acked).toBeGreaterThanOrEqual(MAX_UNACKED);
    expect(daemon.gatedSince).toBeUndefined();
    expect(daemon.alive).toBe(false);
    internals.checkPressure(daemon);
    expect(sock.ws.closedWith).toBe(4013);
    expect(daemon.done).toBe(true);
  });

  // Ack progress restarts the stall clock: a daemon that acks within slowDaemonMs each time is never closed for it.
  test("an ack within slowDaemonMs restarts the stall clock", () => {
    const clock = { now: 0 };
    const sock = fakeDaemonSocket({ drainPerStep: 1024 * KIB, rttSteps: 1, pong: false });
    const { internals, daemon, viewer, onPong } = setup(sock, clock);
    for (let i = 0; i < 2_000; i++) internals.forward(daemon, viewer, Buffer.alloc(KIB));
    sock.tick(onPong);
    for (let round = 0; round < 5; round++) {
      clock.now += 9_000;
      internals.checkPressure(daemon);
      expect(sock.ws.closedWith).toBeUndefined();
      const ack = (daemon.acks as { nonce: Buffer }[])[0]!;
      onPong(Buffer.concat([Buffer.of(0x61), ack.nonce]));
      sock.tick(onPong);
    }
    expect(daemon.done).toBe(false);
  });

  // The flood that crashed the relay: 1-byte messages to a daemon that reads nothing. Each frame is charged 1,024
  // bytes, so the frame cap gates the hub (8,192 frames) long before twice the byte budget, the paused viewer's held
  // messages overflow and it is cut, and every count the budgets use includes the per-frame charge.
  test("1-byte messages to a daemon that reads nothing are charged per frame, gated, and the flooder cut", () => {
    const clock = { now: 0 };
    const sock = fakeDaemonSocket({ drainPerStep: 0, rttSteps: 1, pong: false });
    const { internals, daemon, viewer } = setup(sock, clock);
    const one = Buffer.from([0x03]);
    let sent = 0;
    let peakItems = 0;
    let peakCharged = 0;
    while (!viewer.done && sent < 200_000) {
      internals.onViewerMessage(viewer, one, true);
      sent++;
      const items = daemon.outbox.length + daemon.socketItems;
      const charged = internals.holding(daemon) + internals.holding(viewer);
      expect(charged).toBeGreaterThanOrEqual(1_024 * (items + viewer.held.length));
      peakItems = Math.max(peakItems, items);
      peakCharged = Math.max(peakCharged, charged);
    }
    expect(daemon.gatedSince).toBeDefined();
    expect(viewer.done).toBe(true);
    expect(viewer.ws.closedWith).toBe(4013);
    expect(sent).toBeLessThan(10_000);
    // The frame that crossed the gate, then the close frame for the cut viewer.
    expect(peakItems).toBeLessThanOrEqual(8_192 + 2);
    // Two maximum messages of held traffic on top of the queue, and the queue at the frame cap's gate.
    expect(peakCharged).toBeLessThanOrEqual(1_024 * (8_192 + 2) + 2 * 65_600 + 1_024);
  });

  // A daemon socket never holds more than MAX_DAEMON_ITEMS frames: control frames queued while gated count too.
  test("past the frame cap the daemon is closed with 4013", () => {
    const clock = { now: 0 };
    const sock = fakeDaemonSocket({ drainPerStep: 0, rttSteps: 1, pong: false });
    const { internals, daemon, viewer } = setup(sock, clock);
    const send = (internals as unknown as { sendToDaemon(d: unknown, f: Buffer): void }).sendToDaemon.bind(internals);
    for (let i = 0; i < 16_385 && !daemon.done; i++) send(daemon, Buffer.alloc(5));
    internals.checkPressure(daemon);
    expect(sock.ws.closedWith).toBe(4013);
    expect(viewer.done).toBe(false);
  });
});
