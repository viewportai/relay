// Run by test/item-cost.test.ts, bundled to CommonJS, as `node --expose-gc --max-old-space-size=512`. Measures what one queued
// 1-byte message really costs the relay (V8 heap plus Buffer memory) in each direction, and prints JSON.
import { type TestRelay, testRelay } from "../../src/testing/index.js";

interface Internal {
  kind: string;
  conn?: number;
  outItems: number;
  outbox: unknown[];
  socketItems: number;
  held: unknown[];
}

const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error("run with --expose-gc");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const one = Buffer.from([0x07]);
const big = Buffer.alloc(60_000, 3);

function memory(): number {
  gc!();
  gc!();
  const m = process.memoryUsage();
  const total = m.heapUsed + m.arrayBuffers;
  gc!();
  return total;
}

const SAMPLES = 5;

/** Run a case several times and keep the median cost per item, so one GC-noisy sample cannot decide it. */
async function median(run: () => Promise<{ items: number; bytes: number }>) {
  const samples: { items: number; bytes: number }[] = [];
  for (let i = 0; i < SAMPLES; i++) samples.push(await run());
  samples.sort((a, b) => a.bytes - b.bytes);
  const mid = samples[SAMPLES >> 1]!;
  return { items: Math.min(...samples.map((s) => s.items)), bytes: Math.max(0, mid.bytes) };
}

/** Wait until `count()` stops changing and `flushed()` holds. */
async function settle(count: () => number, flushed: () => boolean): Promise<void> {
  let last = -1;
  for (;;) {
    await sleep(50);
    const now = count();
    if (flushed() && now === last) return;
    last = now;
  }
}

/** Bytes per item between two points, so fixed costs cancel out. */
async function perItem(count: () => number, flushed: () => boolean, send: (n: number) => Promise<void>, n: number) {
  await send(n / 4);
  await settle(count, flushed);
  const m1 = memory();
  const i1 = count();
  await send(n);
  await settle(count, flushed);
  const m2 = memory();
  const items = count() - i1;
  return { items, bytes: (m2 - m1) / items };
}

const sessions = (r: TestRelay) => [...(r.relay as unknown as { sessions: Set<Internal> }).sessions];
const relayOptions = {
  slowDaemonMs: 120_000,
  limits: { maxBufferedBytes: 256 * 1024 * 1024, maxRelayBufferedBytes: 1024 * 1024 * 1024 },
};

/** Messages from the daemon to a viewer that reads nothing; its kernel buffers are filled first. */
async function towardViewer() {
  const r = await testRelay(relayOptions);
  const d = await r.daemon();
  const v = await r.viewer(d.hub);
  await v.online();
  v.send(one);
  const { conn } = await d.nextOpen();
  (v.ws as unknown as { _socket: { pause(): void } })._socket.pause();
  const viewer = sessions(r).find((s) => s.kind === "viewer")!;
  const count = () => viewer.outItems;
  const flushed = () => d.ws.bufferedAmount === 0;
  for (let i = 0; i < 400 && viewer.outItems < 16; i += 20) {
    for (let k = 0; k < 20; k++) d.send(conn, big);
    await settle(count, flushed);
  }
  const result = await perItem(
    count,
    flushed,
    async (n) => {
      for (let i = 0; i < n; i++) {
        d.send(conn, one);
        if (i % 1_000 === 999) await sleep(1);
      }
    },
    8_000,
  );
  await r.close();
  return result;
}

/** Messages from a viewer to a daemon that reads nothing (its unacked window fills, the rest queues). */
async function towardDaemon() {
  const r = await testRelay(relayOptions);
  const d = await r.daemon();
  const v = await r.viewer(d.hub);
  await v.online();
  v.send(one);
  await d.nextOpen();
  await d.nextFrame();
  (d.ws as unknown as { _socket: { pause(): void } })._socket.pause();
  const all = sessions(r);
  const daemon = all.find((s) => s.kind === "daemon")!;
  const viewer = all.find((s) => s.kind === "viewer")!;
  const count = () => daemon.outbox.length + daemon.socketItems + viewer.held.length;
  const flushed = () => v.ws.bufferedAmount === 0;
  const result = await perItem(
    count,
    flushed,
    async (n) => {
      for (let i = 0; i < n; i++) {
        v.send(one);
        if (i % 500 === 499) await sleep(1);
      }
    },
    3_000,
  );
  await r.close();
  return result;
}

/**
 * Each 1-byte message to a stalled viewer interleaved with traffic to a reading one: `filler` large messages share
 * the socket read chunk with it (ws hands messages over as views into that chunk), or many tiny ones share Node's
 * Buffer pool slab with the frame header ws allocates for it.
 */
async function interleaved(fillers: number, fillerBytes: number, n: number) {
  const r = await testRelay(relayOptions);
  const d = await r.daemon();
  const slow = await r.viewer(d.hub);
  await slow.online();
  slow.send(one);
  const a = (await d.nextOpen()).conn;
  await d.nextFrame();
  const fast = await r.viewer(d.hub);
  await fast.online();
  fast.send(one);
  const b = (await d.nextOpen()).conn;
  await d.nextFrame();
  fast.ws.removeAllListeners("message");
  (slow.ws as unknown as { _socket: { pause(): void } })._socket.pause();
  const viewer = sessions(r).find((s) => s.kind === "viewer" && s.conn === a)!;
  const count = () => viewer.outItems;
  const flushed = () => d.ws.bufferedAmount === 0 && fast.ws.bufferedAmount === 0;
  for (let i = 0; i < 400 && viewer.outItems < 16; i += 20) {
    for (let k = 0; k < 20; k++) d.send(a, big);
    await settle(count, flushed);
  }
  const filler = Buffer.alloc(fillerBytes, 5);
  const result = await perItem(
    count,
    flushed,
    async (m) => {
      for (let i = 0; i < m; i++) {
        d.send(a, one);
        for (let k = 0; k < fillers; k++) d.send(b, filler);
        await sleep(0);
      }
    },
    n,
  );
  await r.close();
  return result;
}

async function main() {
  const results = {
    towardViewer: await median(towardViewer),
    towardDaemon: await median(towardDaemon),
    sharedChunk: await median(() => interleaved(1, 30_000, 1_600)),
    sharedPoolSlab: await median(() => interleaved(1_024, 1, 400)),
  };
  console.log(JSON.stringify(results));
}

void main();
