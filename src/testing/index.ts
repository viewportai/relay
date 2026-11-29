import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { type ClientOptions, type RawData, WebSocket } from "ws";
import { type Admission, openAdmission } from "../admission.js";
import { decodeFrame, encodeCloseBody, encodeFrame, OP } from "../frames.js";
import { decodeB64Url, hubIdOf, rawPublicKey, registerProof, x25519PrivateKey } from "../register.js";
import { createRelay, type Relay, type RelayOptions } from "../relay.js";

export { decodeCloseBody, decodeFrame, encodeCloseBody, encodeFrame, OP } from "../frames.js";
export { REGISTER_SALT, rawPublicKey, registerProof, x25519PrivateKey } from "../register.js";

export interface Closed {
  code: number;
  reason: string;
}

/** Buffers every message from a socket so tests can await them in order. */
class Inbox<T> {
  private readonly items: T[] = [];
  private readonly waiters: { resolve: (v: T) => void; reject: (e: Error) => void }[] = [];
  private ended: Error | undefined;

  push(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(item);
    else this.items.push(item);
  }

  end(error: Error): void {
    this.ended = error;
    for (const w of this.waiters.splice(0)) w.reject(error);
  }

  next(timeoutMs = 5_000): Promise<T> {
    const item = this.items.shift();
    if (item !== undefined) return Promise.resolve(item);
    if (this.ended) return Promise.reject(this.ended);
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (v: T) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e: Error) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`No message within ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  /** Messages received and not yet taken. */
  pending(): T[] {
    return [...this.items];
  }
}

type Message = { text: string } | { bytes: Buffer };

function open(url: string, options: ClientOptions & { protocols?: string[] }) {
  const { protocols, ...rest } = options;
  const ws = new WebSocket(url, protocols ?? [], rest);
  const inbox = new Inbox<Message>();
  const closed = new Promise<Closed>((resolve) => {
    ws.on("close", (code, reason) => {
      inbox.end(new Error(`socket closed (${code} ${reason.toString()})`));
      resolve({ code, reason: reason.toString() });
    });
  });
  ws.on("error", () => {});
  ws.on("message", (data: RawData, isBinary) => {
    const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
    inbox.push(isBinary ? { bytes } : { text: bytes.toString("utf8") });
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("close", (code, reason) => reject(new Error(`closed before open (${code} ${reason.toString()})`)));
    ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
  return { ws, inbox, closed, opened };
}

export interface AuthOptions {
  token?: string;
  /** Send the token as `Sec-WebSocket-Protocol: viewport.relay.v1, auth.<token>` (the browser form). */
  tokenIn?: "header" | "protocol";
}

function authOptions(auth: AuthOptions): ClientOptions & { protocols?: string[] } {
  if (auth.token === undefined) return {};
  if (auth.tokenIn === "protocol") return { protocols: ["viewport.relay.v1", `auth.${auth.token}`] };
  return { headers: { authorization: `Bearer ${auth.token}` } };
}

/** A daemon's X25519 identity. Pass a raw 32-byte private key for a fixed one. */
export interface DaemonKey {
  privateKey: KeyObject;
  publicKey: Buffer;
  hub: string;
}

export function daemonKey(rawPrivate?: Uint8Array): DaemonKey {
  const privateKey = rawPrivate ? x25519PrivateKey(rawPrivate) : generateKeyPairSync("x25519").privateKey;
  const publicKey = rawPublicKey(privateKey);
  return { privateKey, publicKey, hub: hubIdOf(publicKey) };
}

export interface TestDaemon {
  readonly hub: string;
  readonly key: DaemonKey;
  readonly ws: WebSocket;
  /** Resolves when the relay closes the socket. */
  readonly closed: Promise<Closed>;
  /** The next binary frame from the relay (open, data or close), decoded. */
  nextFrame(timeoutMs?: number): Promise<{ op: number; conn: number; body: Buffer }>;
  /** The next `open`: a new viewer channel. */
  nextOpen(timeoutMs?: number): Promise<{ conn: number; ipHash: string }>;
  send(conn: number, body: Uint8Array): void;
  closeConn(conn: number, code?: number, reason?: string): void;
  close(): void;
}

export interface ConnectDaemonOptions extends AuthOptions {
  /** The relay origin the daemon dialed; the proof is bound to it. */
  origin: string;
  key?: DaemonKey;
  name?: string;
}

/**
 * A fake daemon: dials `/v1/daemon`, answers the challenge with a real proof (wire 6.1) and waits for `registered`.
 * Rejects when the relay refuses it.
 */
export async function connectDaemon(relayUrl: string, options: ConnectDaemonOptions): Promise<TestDaemon> {
  const key = options.key ?? daemonKey();
  const { ws, inbox, closed, opened } = open(`${relayUrl}/v1/daemon`, authOptions(options));
  await opened;
  const challenge = await inbox.next();
  if (!("text" in challenge)) throw new Error("expected a challenge text frame");
  const c = JSON.parse(challenge.text) as { type?: string; code?: string; relay_key_b64: string; nonce_b64: string };
  if (c.type !== "challenge") {
    // A refusal: the relay sends a status (relay.rate_limited) before its close frame instead of a challenge.
    ws.terminate();
    if (c.type === "status") throw new Error(`relay refused the daemon: ${c.code ?? "unknown status"}`);
    throw new Error(`expected a challenge, got ${challenge.text}`);
  }
  const relayKey = decodeB64Url(c.relay_key_b64, 32)!;
  const nonce = decodeB64Url(c.nonce_b64, 32)!;
  const proof = registerProof(key.privateKey, relayKey, {
    nonce,
    relayKey,
    daemonKey: key.publicKey,
    origin: options.origin,
  })!;
  ws.send(
    JSON.stringify({
      type: "register",
      daemon_key_b64: key.publicKey.toString("base64url"),
      proof_b64: proof.toString("base64url"),
      ...(options.name ? { name: options.name } : {}),
    }),
  );
  const registered = await inbox.next();
  if (!("text" in registered)) throw new Error("expected registered");
  const r = JSON.parse(registered.text) as { type: string; hub: string };
  if (r.type !== "registered" || r.hub !== key.hub) throw new Error(`unexpected registration reply ${registered.text}`);
  const nextFrame = async (timeoutMs?: number) => {
    for (;;) {
      const m = await inbox.next(timeoutMs);
      if ("bytes" in m) {
        const frame = decodeFrame(m.bytes);
        if (frame) return frame;
      }
    }
  };
  return {
    hub: key.hub,
    key,
    ws,
    closed,
    nextFrame,
    async nextOpen(timeoutMs) {
      const frame = await nextFrame(timeoutMs);
      if (frame.op !== OP.open) throw new Error(`expected open, got op 0x${frame.op.toString(16)}`);
      const body = JSON.parse(frame.body.toString("utf8")) as { ip_hash: string };
      return { conn: frame.conn, ipHash: body.ip_hash };
    },
    send: (conn, body) => ws.send(encodeFrame(OP.data, conn, body)),
    closeConn: (conn, code = 1000, reason = "") => ws.send(encodeFrame(OP.close, conn, encodeCloseBody(code, reason))),
    close: () => ws.close(1000),
  };
}

export interface TestViewer {
  readonly ws: WebSocket;
  readonly closed: Promise<Closed>;
  /** The subprotocol the relay echoed. */
  readonly protocol: string;
  /** The next status code (`relay.hub_online`, ...), skipping nothing: binary first means an error. */
  nextStatus(timeoutMs?: number): Promise<string>;
  /** Wait until a `relay.hub_online` arrives. */
  online(timeoutMs?: number): Promise<void>;
  /** The next binary message (one L2 channel message). */
  next(timeoutMs?: number): Promise<Buffer>;
  send(bytes: Uint8Array): void;
  close(code?: number): void;
}

/** A fake viewer on `/v1/viewer?hub=`. Resolves once the socket is open (before any status). */
export async function connectViewer(relayUrl: string, hub: string, options: AuthOptions = {}): Promise<TestViewer> {
  const { ws, inbox, closed, opened } = open(
    `${relayUrl}/v1/viewer?hub=${encodeURIComponent(hub)}`,
    authOptions(options),
  );
  await opened;
  const nextStatus = async (timeoutMs?: number) => {
    const m = await inbox.next(timeoutMs);
    if (!("text" in m)) throw new Error("expected a status text frame, got binary");
    return (JSON.parse(m.text) as { code: string }).code;
  };
  return {
    ws,
    closed,
    protocol: ws.protocol,
    nextStatus,
    async online(timeoutMs) {
      while ((await nextStatus(timeoutMs)) !== "relay.hub_online") {}
    },
    async next(timeoutMs) {
      const m = await inbox.next(timeoutMs);
      if (!("bytes" in m)) throw new Error(`expected binary, got ${m.text}`);
      return m.bytes;
    },
    send: (bytes) => ws.send(bytes),
    close: (code = 1000) => ws.close(code),
  };
}

export interface TestRelay {
  readonly relay: Relay;
  /** `ws://127.0.0.1:<port>`. */
  readonly url: string;
  /** The origin daemons bind their proof to (equals `url` unless `publicUrl` was given). */
  readonly origin: string;
  /** Register a fake daemon (fresh key unless given). */
  daemon(options?: Partial<ConnectDaemonOptions>): Promise<TestDaemon>;
  /** Attach a fake viewer to a hub. */
  viewer(hub: string, options?: AuthOptions): Promise<TestViewer>;
  close(): Promise<void>;
}

/**
 * An in-process relay on loopback with an ephemeral port, `openAdmission()` unless you pass another admission,
 * plus fake daemons and viewers that speak wire 6. For your tests and as a relay stand-in.
 */
export async function testRelay(options: RelayOptions & { admission?: Admission } = {}): Promise<TestRelay> {
  // `admission: undefined` passed explicitly still means open admission here, never the token default.
  const relay = createRelay({ ...options, admission: options.admission ?? openAdmission() });
  const { url, origin } = await relay.listen({ port: 0, host: "127.0.0.1" });
  const sockets = new Set<WebSocket>();
  const keep = <T extends { ws: WebSocket }>(x: T) => {
    sockets.add(x.ws);
    return x;
  };
  return {
    relay,
    url,
    origin,
    daemon: async (o = {}) => keep(await connectDaemon(url, { origin, ...o })),
    viewer: async (hub, o = {}) => keep(await connectViewer(url, hub, o)),
    async close() {
      for (const ws of sockets) ws.terminate();
      await relay.close();
    },
  };
}
