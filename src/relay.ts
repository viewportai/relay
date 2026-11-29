import { createHmac, randomBytes } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import { type Admission, checkToken, isOpenAdmission, type Role, tokenAdmission } from "./admission.js";
import { CLOSE, CLOSE_REASON, RelayError } from "./errors.js";
import {
  clipReason,
  decodeCloseBody,
  decodeFrame,
  encodeCloseBody,
  encodeFrame,
  FRAME_HEADER_BYTES,
  MAX_CONN,
  OP,
} from "./frames.js";
import { createHttpHandler } from "./http.js";
import {
  type BackoffOptions,
  FixedWindowRateLimiter,
  MAX_TIMER_MS,
  OffenderTable,
  type RelayLimits,
  resolveLimits,
} from "./limits.js";
import { type LimitedLevel, LOG_WINDOW_MS, LogLimiter } from "./loglimit.js";
import { type Challenge, createChallenge, relayOrigin, verifyRegister } from "./register.js";
import { isLoopbackHost, isLoopbackOrigin, limitKey, sha256, trustedProxyMatcher } from "./security.js";
import { SocketGuard } from "./sockets.js";
import { handleUpgrade, SUBPROTOCOL } from "./upgrade.js";
import { RELAY_VERSION } from "./version.js";

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface Clock {
  now(): number;
}

export interface RelayOptions {
  /** Who may use the relay. Default: `tokenAdmission()`, reading `VIEWPORT_RELAY_TOKEN`. */
  admission?: Admission;
  limits?: Partial<RelayLimits>;
  /** Peers whose `X-Forwarded-For` is honoured (IPs or CIDRs). */
  trustedProxies?: readonly string[];
  /** Enables `GET /metrics` with `Authorization: Bearer <adminToken>`. */
  adminToken?: string;
  /**
   * The URL daemons dial, e.g. `wss://relay.example`. Its origin binds every registration proof (wire 6.1).
   * Optional only on loopback, where it defaults to the listen address.
   */
  publicUrl?: string;
  /** Reported to daemons in `registered`. */
  name?: string;
  logger?: Logger;
  clock?: Clock;
  /**
   * How viewers cut for flooding or not reading are refused (4008) before they may attach to the same hub from the
   * same IP again. The first cut is forgiven unless `graceStrikes` says otherwise.
   */
  backoff?: Partial<BackoffOptions>;
  /**
   * A gated daemon socket (over twice its budget, viewer traffic held back) that drains less than
   * `min(64 KiB, budget / 4)` in this long, or a daemon whose 1 MiB unacked window stays full this long without an
   * ack, gated or not, is closed with `relay.slow_consumer`. Default 10 s.
   */
  slowDaemonMs?: number;
}

export interface ListenOptions {
  port?: number;
  host?: string;
  tls?: { cert: string | Buffer; key: string | Buffer };
}

export interface RelayStats {
  /** Hubs with a registered daemon. */
  hubs: number;
  daemons: number;
  /** Daemon sockets still answering the challenge. */
  pendingDaemons: number;
  viewers: number;
  connections: number;
}

export interface Relay {
  /** Listen on `host:port` (default `127.0.0.1:7072`). `url` is the local address; `origin` binds registrations. */
  listen(options?: ListenOptions): Promise<{ url: string; port: number; origin: string }>;
  /**
   * Attach to your own HTTP server's `upgrade` event. Needs `publicUrl` for daemons. The relay's session caps only
   * see sockets that reach the upgrade: on your own server, cap sockets per IP and in total from `connection`, and
   * set `headersTimeout`, `requestTimeout`, `maxConnections` and a TLS `handshakeTimeout` yourself (SECURITY.md).
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** `/health`, `/metrics`, 404: attach to your own server's `request` event. */
  handleRequest(req: IncomingMessage, res: ServerResponse): void;
  /** The origin registrations are bound to, once known. */
  readonly origin: string | undefined;
  stats(): RelayStats;
  close(): Promise<void>;
}

interface Session {
  ws: WebSocket;
  ip: string;
  alive: boolean;
  /**
   * Bytes this peer has drained: a viewer's bytes flushed to its socket, a daemon's bytes acked. A pong waits
   * behind the peer's backlog, so a peer reading steadily through a large backlog answers late; drain progress
   * since the last heartbeat counts as alive as well (wire 6.3: a reading peer is cut only past its buffer budget).
   */
  drained: number;
  /** `drained` at the last heartbeat. */
  drainedMark: number;
  /** Bytes not yet handed to the kernel at the last heartbeat (see `unflushed`). */
  unflushedMark: number;
  /** Set when the relay decided to close this socket; the close event then does nothing more. */
  done: boolean;
}

interface ViewerSession extends Session {
  kind: "viewer";
  hub: Hub;
  ipHash: string;
  /** The conn id on the hub's current daemon socket, while online. */
  conn: number | undefined;
  /**
   * Charged bytes (see `charge`) of this viewer's frames queued for `queuedOn` and not yet flushed: its share of
   * that socket's buffer.
   */
  queued: number;
  /**
   * The daemon socket `queued` counts against. Unset once the viewer is retired from it (cut, gone, channel closed,
   * hub replaced or offline): frames still flushing there are then subtracted from that daemon's `retired` instead.
   */
  queuedOn: DaemonSession | undefined;
  /** Messages read while the daemon socket was gated, sent in order once it drains. */
  held: Buffer[];
  /** Charged bytes of `held` (see `charge`). */
  heldBytes: number;
  /** Charged bytes of messages sent to this viewer and not yet handed to the kernel (see `charge`). */
  outBytes: number;
  /** Messages sent to this viewer and not yet handed to the kernel; past `MAX_VIEWER_ITEMS` it is cut. */
  outItems: number;
  /** Messages for this viewer not yet handed to its socket, in order (see `VIEWER_SOCKET_ITEMS`). */
  outbox: ViewerItem[];
  /** Messages and charged bytes handed to the socket whose writes have not completed. */
  socketItems: number;
  socketBytes: number;
}

interface ViewerItem {
  data: Buffer;
  text: boolean;
  cost: number;
  written: (() => void) | undefined;
}

interface DaemonSession extends Session {
  kind: "daemon";
  challenge: Challenge | undefined;
  timer: NodeJS.Timeout | undefined;
  hub: Hub | undefined;
  name: string | undefined;
  nextConn: number;
  conns: Map<number, ViewerSession>;
  /** Bytes still in this socket's buffer from viewers already cut off: nobody owns them, so they never count. */
  retired: number;
  /** When the socket went over its hard cap and viewer traffic stopped being forwarded to it. */
  gatedSince: number | undefined;
  gateTimer: NodeJS.Timeout | undefined;
  /** While gated: the buffered amount at the last drain progress, and when that was. */
  drainMark: number;
  drainedAt: number;
  /** While gated: when the paused viewers were last probed with a ping. */
  probedAt: number;
  /**
   * Frames waiting to be written, in order. At most `SEND_WINDOW` bytes sit in the socket at once, and at most
   * `MAX_UNACKED` bytes are written and not yet read by the daemon, so drain progress is visible at any rate.
   */
  outbox: { frame: Buffer; done: (() => void) | undefined }[];
  /** Charged bytes of `outbox` (see `charge`): every budget counts frames this way. */
  outboxBytes: number;
  /** Charged bytes and frames handed to the socket whose write has not completed yet. */
  socketBytes: number;
  socketItems: number;
  /** Charged outbox bytes handed to the socket, and of those, bytes the daemon has proven read (an ack pong). */
  written: number;
  acked: number;
  /** Ack pings in flight, oldest first: the random nonce each carries and `written` when it was sent. */
  acks: { nonce: Buffer; at: number }[];
  /** Nonces of the last heartbeat pings: only a pong echoing one (or an ack) proves the daemon alive. */
  beats: Buffer[];
  /** When the unacked window filled with no ack since; closed past `slowDaemonMs`, gated or not. */
  stalledSince: number | undefined;
  stallTimer: NodeJS.Timeout | undefined;
}

interface Hub {
  id: string;
  daemon: DaemonSession | undefined;
  viewers: Set<ViewerSession>;
}

/** Keys the session log limiter tracks per window before new ones share an overflow line. */
const SESSION_LOG_KEYS = 4096;
/** How often the relay-wide buffered total is checked against maxRelayBufferedBytes (upgrades also check it). */
const MEMORY_CHECK_MS = 250;
/** How often a gated daemon socket is checked for draining. */
const GATE_POLL_MS = 25;
const DEFAULT_SLOW_DAEMON_MS = 10_000;
/**
 * While gated, viewer sockets the relay paused are pinged this often. Nothing is read from them, but a write to a
 * peer that is gone fails, so a dead socket is noticed and frees its slot even though its EOF sits unread.
 */
const PROBE_MS = 1_000;
/** Bytes handed to a daemon socket at once; the rest waits in the relay's own queue (bounded by the hard cap). */
const SEND_WINDOW = 64 * 1024;
/**
 * Bytes written to a daemon socket and not yet proven read. Kernel buffers would otherwise swallow megabytes, and
 * Linux reports a full socket writable again only once a third of its send buffer is free: drain progress would
 * show in lumps of a megabyte or more, and a daemon reading steadily could look stuck past `slowDaemonMs`. A ping
 * follows each window; its pong (sent when the daemon reads it) proves everything before it was read. 1 MiB lets
 * one viewer upload about 5 MB/s over a 200 ms round trip before its queue nears the budget and `shed` cuts it.
 */
const MAX_UNACKED = 16 * SEND_WINDOW;
/** First byte of an ack ping's payload (then an 8-byte random nonce); heartbeat pings carry none. */
const ACK_TAG = 0x61;
const ACK_NONCE_BYTES = 8;
/**
 * Ack pings in flight at most. One goes out per window written, so at most `MAX_UNACKED / SEND_WINDOW` plus the
 * tail are ever outstanding; the cap only guards that invariant.
 */
const MAX_ACKS = 2 * (MAX_UNACKED / SEND_WINDOW);
/** First byte of a heartbeat ping's payload to a daemon (then an 8-byte random nonce). */
const BEAT_TAG = 0x68;
/**
 * The least a queued message is charged in every buffer budget, whatever its size: each one costs the relay a
 * Buffer, a queue entry and a write request, a few hundred bytes of heap even when its payload is one byte.
 * Charging the payload alone let a flood of tiny messages grow the heap far past the budgets it was counted against.
 * `test/item-cost.test.ts` measures the real cost (heap plus buffer memory per queued 1-byte message, in each
 * direction) in a child process and requires this to be at least that.
 */
export const ITEM_COST = 1024;
/**
 * Frames queued for one daemon socket (the relay's queue plus writes not yet completed) at most. Past half of it the
 * hub is gated as at twice the byte budget; past all of it the daemon is closed with relay.slow_consumer. Fixed, so
 * a large `maxBufferedBytes` cannot let millions of small frames pile up.
 */
export const MAX_DAEMON_ITEMS = 16_384;
/**
 * Messages queued for one viewer socket and not yet handed to the kernel at most; past it the viewer is closed with
 * relay.slow_consumer, as past `maxBufferedBytes`. Fixed for the same reason as `MAX_DAEMON_ITEMS`.
 */
export const MAX_VIEWER_ITEMS = 16_384;
/**
 * Messages handed to one viewer socket at once (and at most `SEND_WINDOW` charged bytes); the rest waits in the
 * relay's own queue. ws allocates each frame header from Node's shared 8 KiB pool and keeps it until the write
 * completes, so a message stuck in the socket can hold a whole pool slab; this bounds that to a few slabs a viewer.
 */
const VIEWER_SOCKET_ITEMS = 8;
/** Bytes a message of `n` bytes is charged against the buffer budgets. */
const charge = (n: number): number => Math.max(n, ITEM_COST);
/**
 * `data` in memory of its own. ws hands over messages as views into the socket's read chunk (up to 64 KiB) and
 * small Buffers come from Node's shared pool: a queued 1-byte view would keep that whole chunk or pool slab alive.
 */
const own = (data: Buffer): Buffer => {
  if (data.byteOffset === 0 && data.buffer.byteLength === data.byteLength) return data;
  const out = Buffer.allocUnsafeSlow(data.byteLength);
  data.copy(out);
  return out;
};
const ownText = (text: string): Buffer => {
  const out = Buffer.allocUnsafeSlow(Buffer.byteLength(text));
  out.write(text);
  return out;
};

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const status = (code: string) => JSON.stringify({ type: "status", code });
const toBuffer = (data: RawData): Buffer =>
  Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);

/** Create a relay (DESIGN 3). Nothing listens until `listen()`. */
export function createRelay(options: RelayOptions = {}): Relay {
  return new RelayServer(options);
}

class RelayServer implements Relay {
  private readonly limits: RelayLimits;
  private readonly admission: Admission;
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly isTrustedProxy: (ip: string) => boolean;
  /** Upgrades that passed admission, per (IP key, principal), refused later or not (DESIGN 6). */
  private readonly admitted: FixedWindowRateLimiter;
  /** Upgrades refused before or by admission, per IP key: past it refusals are 4008, then 429 (DESIGN 6). */
  private readonly failed: FixedWindowRateLimiter;
  /** Keyed by (IP, hub): never by token, which many viewers may share, nor by IP alone (offices, CGNAT). */
  private readonly offenders: OffenderTable;
  private readonly slowDaemonMs: number;
  private readonly wss: Record<Role, WebSocketServer>;
  private readonly hubs = new Map<string, Hub>();
  private readonly sessions = new Set<DaemonSession | ViewerSession>();
  private readonly perIp = new Map<string, number>();
  /** Viewer sessions per IP key (also counted in `perIp`): they may not take the daemon reserve. */
  private readonly perIpViewers = new Map<string, number>();
  private readonly counters = new Map<string, number>();
  private readonly ipSalt = randomBytes(32);
  private readonly requestHandler: (req: IncomingMessage, res: ServerResponse) => void;
  private readonly name: string;
  private publicOrigin: string | undefined;
  private server: Server | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private memoryTimer: NodeJS.Timeout | undefined;
  private closed = false;
  /** Upgrades waiting on admission, per IP key: at most maxPendingSocketsPerIp at once (DESIGN 6). */
  private readonly admitting = new Map<string, number>();
  /** Upgrade sockets not yet handed to a session (admission may still be running): destroyed on close. */
  private readonly upgrading = new Set<Duplex>();
  /** Aborted on close; passed to admission so a slow lookup can stop early. */
  private readonly closing = new AbortController();
  /** Sockets not yet a session, on the server `listen` creates. */
  private readonly guard: SocketGuard;
  /** Log lines any peer can trigger at will are limited per IP key and window; metrics stay exact. */
  private readonly logLimit = new LogLimiter();
  /**
   * Session lines a token holder can trigger at will (hub_online, hub_offline, daemon_slow_consumer per hub id;
   * viewer_cut, relay_memory_shed per IP key): one per key and window. Room for as many keys as a busy relay has
   * hubs, so normal operation still writes each hub's first line.
   */
  private readonly sessionLogLimit = new LogLimiter(LOG_WINDOW_MS, SESSION_LOG_KEYS);

  constructor(options: RelayOptions) {
    this.limits = resolveLimits(options.limits);
    this.admission = options.admission ?? tokenAdmission();
    this.logger = options.logger ?? silent;
    this.clock = options.clock ?? { now: () => Date.now() };
    this.name = options.name ?? "viewport-relay";
    const proxies = options.trustedProxies ?? [];
    if (isOpenAdmission(this.admission) && proxies.length > 0) {
      throw new RelayError(
        "relay.invalid_config",
        "openAdmission() cannot be combined with trustedProxies: it admits by loopback address only.",
      );
    }
    this.isTrustedProxy = trustedProxyMatcher(proxies);
    if (options.publicUrl !== undefined) this.publicOrigin = relayOrigin(options.publicUrl);
    if (isOpenAdmission(this.admission) && this.publicOrigin !== undefined && !isLoopbackOrigin(this.publicOrigin)) {
      // A public URL off loopback says daemons dial from elsewhere, which openAdmission() would refuse anyway.
      throw new RelayError(
        "relay.invalid_config",
        `openAdmission() cannot be combined with a non-loopback publicUrl ("${this.publicOrigin}"): it admits loopback clients only.`,
      );
    }
    this.admitted = new FixedWindowRateLimiter(this.limits.upgradesPerMinutePerIp, 60_000);
    this.failed = new FixedWindowRateLimiter(this.limits.upgradesPerMinutePerIp, 60_000);
    // The relay forgives one cut unless told otherwise; an explicit `graceStrikes: undefined` keeps that default.
    this.offenders = new OffenderTable({ graceStrikes: 1, ...definedOnly(options.backoff) });
    this.guard = new SocketGuard({
      maxPending: this.limits.maxPendingSockets,
      maxPendingPerIp: this.limits.maxPendingSocketsPerIp,
      // Headers, then admission, each get their own timeout; this backstops both (keep-alive, slow requests).
      lifetimeMs: Math.min(this.limits.headersTimeoutMs + this.limits.registerTimeoutMs, MAX_TIMER_MS),
      exempt: this.isTrustedProxy,
      evicted: (reason, ip) => {
        this.count("relay_sockets_evicted_total", { reason });
        // One line per IP key (or one for the global cap) per window: opening a socket costs a peer nothing.
        this.limitedLog("warn", "socket_evicted", reason === "cap_total" ? "*" : limitKey(ip), { reason, ip });
      },
    });
    this.slowDaemonMs = options.slowDaemonMs ?? DEFAULT_SLOW_DAEMON_MS;
    if (!Number.isSafeInteger(this.slowDaemonMs) || this.slowDaemonMs < 1) {
      throw new RelayError("relay.invalid_config", "slowDaemonMs must be a positive integer.");
    }
    const common = { noServer: true, perMessageDeflate: false, clientTracking: false } as const;
    const handleProtocols = (protocols: Set<string>) => (protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false);
    this.wss = {
      // A daemon frame carries a viewer's message plus the 5-byte header.
      daemon: new WebSocketServer({
        ...common,
        handleProtocols,
        maxPayload: this.limits.maxMessageBytes + FRAME_HEADER_BYTES,
      }),
      viewer: new WebSocketServer({ ...common, handleProtocols, maxPayload: this.limits.maxMessageBytes }),
    };
    if (options.adminToken !== undefined) checkToken(options.adminToken, "adminToken");
    this.requestHandler = createHttpHandler({
      adminDigest: options.adminToken === undefined ? undefined : sha256(options.adminToken),
      renderMetrics: () => this.renderMetrics(),
    });
    this.pingTimer = setInterval(() => this.heartbeat(), this.limits.pingIntervalMs);
    this.pingTimer.unref();
    this.memoryTimer = setInterval(() => this.checkMemory(), MEMORY_CHECK_MS);
    this.memoryTimer.unref();
  }

  get origin(): string | undefined {
    return this.publicOrigin;
  }

  async listen(options: ListenOptions = {}): Promise<{ url: string; port: number; origin: string }> {
    if (this.server) throw new RelayError("relay.invalid_request", "The relay is already listening.");
    if (this.closed) throw new RelayError("relay.invalid_request", "The relay is closed.");
    const host = options.host ?? "127.0.0.1";
    const loopback = isLoopbackHost(host);
    if (isOpenAdmission(this.admission) && !loopback) {
      throw new RelayError("relay.invalid_config", `openAdmission() only listens on loopback, not "${host}".`);
    }
    if (!this.publicOrigin && !loopback) {
      throw new RelayError(
        "relay.invalid_config",
        "Set the public URL daemons dial (publicUrl; on the CLI --public-url or VIEWPORT_RELAY_PUBLIC_URL) to listen off loopback.",
      );
    }
    // Sockets that never finish a request are closed after headersTimeoutMs (TLS: handshake too), and counted per IP
    // and in total until they become a session: the session caps never see them. Responses carry Connection: close,
    // and SocketGuard ends any socket still pending after headersTimeoutMs + registerTimeoutMs.
    const headersTimeout = this.limits.headersTimeoutMs;
    const timeouts = {
      headersTimeout,
      requestTimeout: Math.min(2 * headersTimeout, MAX_TIMER_MS),
      keepAliveTimeout: Math.min(5_000, headersTimeout),
      // Node checks the two timeouts above only this often (default 30 s).
      connectionsCheckingInterval: Math.max(10, Math.min(1_000, Math.floor(headersTimeout / 4))),
    };
    const server = options.tls
      ? createHttpsServer({
          ...timeouts,
          cert: options.tls.cert,
          key: options.tls.key,
          handshakeTimeout: headersTimeout,
        })
      : createHttpServer(timeouts);
    server.maxConnections = this.limits.maxConnections + this.limits.maxPendingSockets;
    // The TCP socket, before any TLS: a stalled handshake counts too. A TLS socket shares its address and port.
    server.on("connection", (socket: Socket) => {
      if (this.closed) socket.destroy();
      else this.guard.admit(socket);
    });
    // A plain request is answered and its socket closed: nothing left to protect, so a full cap evicts it first.
    server.on("request", (req, res) => {
      this.guard.finished(req.socket);
      this.handleRequest(req, res);
    });
    // A complete upgrade request: the pending caps stop evicting it (the lifetime and the pipeline bound it).
    server.on("upgrade", (req, socket, head) => {
      this.guard.requested(socket as Socket);
      this.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 7072, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    // After listen, a server error (EMFILE on accept, for one) is logged, never an uncaught exception.
    server.on("error", (error: Error & { code?: string }) => {
      this.limitedLog("error", "server_error", "*", { code: error.code, error: error.message });
    });
    this.server = server;
    const port = (server.address() as AddressInfo).port;
    const hostPart = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    const url = `${options.tls ? "wss" : "ws"}://${hostPart}:${port}`;
    if (this.publicOrigin === undefined && isIP(host.replace(/^\[|\]$/g, "")) === 0) {
      // The origin is the literal listen host: a daemon dialing 127.0.0.1 instead of "localhost" proves for another
      // origin and is refused (4010).
      this.logger.warn("origin_from_hostname", {
        host,
        origin: relayOrigin(url),
        hint: "daemons must dial exactly this origin; listen on 127.0.0.1 or set publicUrl",
      });
    }
    this.publicOrigin ??= relayOrigin(url);
    if (this.publicOrigin.startsWith("ws://") && !isLoopbackOrigin(this.publicOrigin)) {
      // Daemons and viewers dialing a plain ws:// URL across a network send their relay token in cleartext.
      this.logger.warn("cleartext_public_url", {
        origin: this.publicOrigin,
        hint: "tokens cross the network unencrypted; use a wss:// public URL (TLS here or at a terminator)",
      });
    }
    this.logger.info("listening", { url, origin: this.publicOrigin });
    return { url, port, origin: this.publicOrigin };
  }

  handleRequest(req: IncomingMessage, res: ServerResponse): void {
    // Never let a request take the process down: whatever slips through is a 500 and a log line.
    try {
      this.requestHandler(req, res);
    } catch (error) {
      this.limitedLog("error", "request_failed", "*", {
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent)
        res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
      res.end(JSON.stringify({ ok: false }));
    }
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    this.upgrading.add(socket);
    socket.once("close", () => this.upgrading.delete(socket));
    void handleUpgrade(
      {
        limits: this.limits,
        admission: this.admission,
        isTrustedProxy: this.isTrustedProxy,
        admitted: this.admitted,
        failed: this.failed,
        now: () => this.clock.now(),
        wss: this.wss,
        originKnown: () => this.publicOrigin !== undefined,
        // This upgrade is in `upgrading` itself; every other one in there holds a socket too.
        connectionCount: () => this.sessions.size + Math.max(0, this.upgrading.size - 1),
        overMemory: () => {
          const over = this.bufferedTotal() > this.limits.maxRelayBufferedBytes;
          if (over) this.checkMemory();
          return over;
        },
        ipCount: (ip, role) => (role === "viewer" ? this.perIpViewers : this.perIp).get(limitKey(ip)) ?? 0,
        hubViewerCount: (hub) => this.hubs.get(hub)?.viewers.size ?? 0,
        count: (metric, labels) => this.count(metric, labels),
        backoff: (ip, hub) => {
          const wait = this.offenders.retryAfter(offenderKey(ip, hub), this.clock.now());
          if (wait > 0) this.count("relay_backoffs_total");
          return wait;
        },
        warn: (message, fields) => this.logger.warn(message, fields),
        limitedWarn: (message, ip, fields) => this.limitedLog("warn", message, limitKey(ip), fields),
        signal: this.closing.signal,
        refused: () => {
          this.upgrading.delete(socket);
          this.guard.finished(socket as Socket);
        },
        admitting: this.admitting,
        accept: (role, ws, context) => {
          this.upgrading.delete(socket);
          this.guard.settle(socket as Socket);
          if (role === "daemon") this.acceptDaemon(ws, context.ip);
          else this.acceptViewer(ws, context.ip, context.hub!);
        },
      },
      req,
      socket,
      head,
    ).catch((error: unknown) => {
      this.limitedLog("error", "upgrade_failed", "*", {
        error: error instanceof Error ? error.message : String(error),
      });
      socket.destroy();
    });
  }

  stats(): RelayStats {
    let daemons = 0;
    let pending = 0;
    let viewers = 0;
    for (const s of this.sessions) {
      if (s.kind === "viewer") viewers++;
      else if (s.hub) daemons++;
      else pending++;
    }
    let hubs = 0;
    for (const hub of this.hubs.values()) if (hub.daemon) hubs++;
    return { hubs, daemons, pendingDaemons: pending, viewers, connections: this.sessions.size };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pingTimer);
    clearInterval(this.memoryTimer);
    this.closing.abort();
    // An upgrade still in admission (or refused and waiting out its close grace) would hold server.close open.
    for (const socket of this.upgrading) socket.destroy();
    this.upgrading.clear();
    for (const s of [...this.sessions]) {
      this.release(s);
      s.ws.close(CLOSE.goingAway, "relay shutting down");
      setTimeout(() => s.ws.terminate(), 1_000).unref();
    }
    this.wss.daemon.close();
    this.wss.viewer.close();
    const server = this.server;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  }

  // ── sessions ───────────────────────────────────────────────────────────────

  private track(session: DaemonSession | ViewerSession): void {
    this.sessions.add(session);
    const key = limitKey(session.ip);
    this.perIp.set(key, (this.perIp.get(key) ?? 0) + 1);
    if (session.kind === "viewer") this.perIpViewers.set(key, (this.perIpViewers.get(key) ?? 0) + 1);
    // A viewer's pong proves it alive. A daemon's only when it echoes a nonce the relay sent (`onAck`): a daemon that
    // stops reading but sends pongs of its own must not look alive.
    if (session.kind === "viewer") {
      session.ws.on("pong", () => {
        session.alive = true;
      });
    }
    session.ws.on("error", (error: Error & { code?: string }) => {
      if (session.done) return;
      // ws closes the socket itself on a protocol error; remember the code for the other side.
      const code = error.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH" ? CLOSE.messageTooLarge : CLOSE.protocolError;
      if (session.kind === "viewer") this.dropViewer(session, code);
      else this.dropDaemon(session);
    });
  }

  /** Remove from the counts exactly once. */
  private release(session: DaemonSession | ViewerSession): void {
    if (!this.sessions.delete(session)) return;
    const key = limitKey(session.ip);
    decrement(this.perIp, key);
    if (session.kind === "viewer") decrement(this.perIpViewers, key);
  }

  private closeSocket(session: DaemonSession | ViewerSession, code: number, reason?: string): void {
    if (session.kind === "viewer") {
      const viewer = session;
      // What the viewer was sent still reaches it ahead of the close frame, unless it is cut for not reading.
      if (code === CLOSE.slowConsumer) this.dropOutbox(viewer);
      else this.pumpViewer(viewer, true);
    }
    session.done = true;
    session.ws.close(code, clipReason(reason ?? CLOSE_REASON[code] ?? ""));
    // A slow or silent peer may never answer the close; do not hold its slot.
    setTimeout(() => session.ws.terminate(), 2_000).unref();
  }

  /** Forget a viewer's queued messages (not those already in its socket). */
  private dropOutbox(viewer: ViewerSession): void {
    for (const item of viewer.outbox) {
      viewer.outBytes -= item.cost;
      viewer.outItems--;
    }
    viewer.outbox = [];
  }

  private heartbeat(): void {
    const now = this.clock.now();
    for (const s of this.sessions) {
      // The gate owns these: a viewer the relay paused cannot read a ping, and a gated daemon's pong waits behind
      // its backlog. They are still pinged (a write to a dead peer fails); the drain rule sheds a stuck daemon.
      const pausedByGate = s.kind === "viewer" && s.ws.isPaused && s.hub.daemon?.gatedSince !== undefined;
      const draining = s.kind === "daemon" && s.gatedSince !== undefined && now - s.drainedAt < this.slowDaemonMs;
      if (pausedByGate || draining) {
        this.beat(s);
        continue;
      }
      // Write callbacks fire per batch (Node hands a backlog to the kernel as one writev), so a large backlog shows
      // no completed write for a long time while the kernel takes it steadily: count that too.
      const left = unflushed(s.ws);
      const progressed = s.drained !== s.drainedMark || left < s.unflushedMark;
      s.drainedMark = s.drained;
      s.unflushedMark = left;
      if (!s.alive && !progressed) {
        s.ws.terminate();
        continue;
      }
      s.alive = false;
      this.beat(s);
    }
    this.admitted.sweep(now);
    this.failed.sweep(now);
    for (const line of [...this.logLimit.sweep(now), ...this.sessionLogLimit.sweep(now)]) {
      this.logger[line.level](line.event, line.fields);
    }
    this.offenders.sweep(now);
  }

  /** A heartbeat ping. A daemon's carries a fresh random nonce, which its pong must echo to count. */
  private beat(s: DaemonSession | ViewerSession): void {
    try {
      if (s.kind === "viewer") {
        s.ws.ping();
        return;
      }
      const nonce = randomBytes(ACK_NONCE_BYTES);
      // The previous one too: a pong may arrive just after the next ping went out.
      s.beats = [s.beats.at(-1), nonce].filter((b): b is Buffer => b !== undefined);
      s.ws.ping(Buffer.concat([Buffer.of(BEAT_TAG), nonce]));
    } catch {
      s.ws.terminate();
    }
  }

  private hub(id: string): Hub {
    let hub = this.hubs.get(id);
    if (!hub) {
      hub = { id, daemon: undefined, viewers: new Set() };
      this.hubs.set(id, hub);
    }
    return hub;
  }

  private forgetIfEmpty(hub: Hub): void {
    if (!hub.daemon && hub.viewers.size === 0 && this.hubs.get(hub.id) === hub) this.hubs.delete(hub.id);
  }

  /**
   * True when the viewer socket is over its buffer limit or holds more than `MAX_VIEWER_ITEMS` messages; it is then
   * closed with `relay.slow_consumer`.
   */
  private overBuffered(viewer: ViewerSession): boolean {
    return (
      Math.max(viewer.ws.bufferedAmount, viewer.outBytes) > this.limits.maxBufferedBytes ||
      viewer.outItems > MAX_VIEWER_ITEMS
    );
  }

  /**
   * Send to a viewer (copied out of shared memory, see `own`), charging it (see `charge`) until its write completes.
   * Queued in order; `pumpViewer` hands the socket a few at a time.
   */
  private toViewer(viewer: ViewerSession, data: Buffer | string, written?: () => void): void {
    const text = typeof data === "string";
    const bytes = text ? ownText(data) : own(data);
    const cost = charge(bytes.byteLength);
    viewer.outBytes += cost;
    viewer.outItems++;
    viewer.outbox.push({ data: bytes, text, cost, written });
    this.pumpViewer(viewer);
  }

  /** Hand queued messages to the viewer socket while fewer than `VIEWER_SOCKET_ITEMS` (and `SEND_WINDOW`) are in it. */
  private pumpViewer(viewer: ViewerSession, all = false): void {
    while (
      viewer.outbox.length > 0 &&
      (all || (!viewer.done && viewer.socketItems < VIEWER_SOCKET_ITEMS && viewer.socketBytes < SEND_WINDOW))
    ) {
      const { data, text, cost, written } = viewer.outbox.shift()!;
      viewer.socketItems++;
      viewer.socketBytes += cost;
      viewer.ws.send(data, { binary: !text }, (error) => {
        viewer.socketItems--;
        viewer.socketBytes -= cost;
        viewer.outBytes -= cost;
        viewer.outItems--;
        if (!error) written?.();
        this.pumpViewer(viewer);
      });
    }
  }

  // ── daemons (wire 6.1) ─────────────────────────────────────────────────────

  private acceptDaemon(ws: WebSocket, ip: string): void {
    const challenge = createChallenge();
    const session: DaemonSession = {
      kind: "daemon",
      ws,
      ip,
      alive: true,
      drained: 0,
      drainedMark: 0,
      unflushedMark: 0,
      done: false,
      challenge,
      timer: undefined,
      hub: undefined,
      name: undefined,
      nextConn: 1,
      conns: new Map(),
      retired: 0,
      gatedSince: undefined,
      gateTimer: undefined,
      drainMark: 0,
      drainedAt: 0,
      probedAt: 0,
      outbox: [],
      outboxBytes: 0,
      socketBytes: 0,
      socketItems: 0,
      written: 0,
      acked: 0,
      acks: [],
      beats: [],
      stalledSince: undefined,
      stallTimer: undefined,
    };
    this.track(session);
    session.ws.on("pong", (data) => this.onAck(session, data));
    session.timer = setTimeout(() => this.failRegister(session, "timeout"), this.limits.registerTimeoutMs);
    session.timer.unref();
    ws.on("message", (data, isBinary) => this.onDaemonMessage(session, toBuffer(data), isBinary));
    ws.on("close", () => {
      clearTimeout(session.timer);
      this.dropDaemon(session);
    });
    ws.send(challenge.message);
  }

  /**
   * Registration failed. Only a register that cannot prove its key (wire 6.4: bad proof) gets 4010, which a daemon
   * treats as fatal. A timeout is 1011 and a malformed or unexpected message 1002 or 1003, so the daemon retries.
   */
  private failRegister(
    session: DaemonSession,
    reason: "timeout" | "unexpected_frame" | "malformed" | "non_canonical_key" | "bad_proof",
  ): void {
    if (session.done) return;
    this.count("relay_registrations_total", { result: reason });
    this.limitedLog("warn", "register_failed", limitKey(session.ip), { ip: session.ip, reason });
    session.challenge = undefined;
    this.release(session);
    const code =
      reason === "timeout"
        ? CLOSE.internalError
        : reason === "unexpected_frame"
          ? CLOSE.unsupportedData
          : reason === "malformed"
            ? CLOSE.protocolError
            : CLOSE.registerFailed;
    this.closeSocket(session, code);
  }

  private onDaemonMessage(session: DaemonSession, data: Buffer, isBinary: boolean) {
    if (session.done) return;
    if (!session.hub) {
      // Before registration only one text `register` is acceptable, and the challenge answers one attempt.
      const challenge = session.challenge;
      session.challenge = undefined;
      clearTimeout(session.timer);
      if (isBinary || !challenge) return this.failRegister(session, "unexpected_frame");
      let message: unknown;
      try {
        message = JSON.parse(data.toString("utf8"));
      } catch {
        return this.failRegister(session, "malformed");
      }
      const result = verifyRegister(challenge, message, this.publicOrigin!);
      if (!result.ok) return this.failRegister(session, result.reason);
      return this.register(session, result.hub, result.name);
    }
    // Registered. Text frames are relay control; the daemon sends none after `register`, so ignore them.
    if (!isBinary) return;
    const frame = decodeFrame(data);
    if (!frame) return this.count("relay_dropped_frames_total", { reason: "malformed" });
    const viewer = session.conns.get(frame.conn);
    if (frame.op === OP.data) {
      if (!viewer) return this.count("relay_dropped_frames_total", { reason: "unknown_conn" });
      // Every L2 message starts with a tag byte (wire 4.1): an empty body is never valid.
      if (frame.body.byteLength === 0) return this.count("relay_dropped_frames_total", { reason: "empty" });
      this.count("relay_frames_total", { direction: "to_viewer" });
      this.count("relay_bytes_total", { direction: "to_viewer" }, frame.body.byteLength);
      const bytes = frame.body.byteLength;
      this.toViewer(viewer, frame.body, () => {
        viewer.drained += bytes;
      });
      if (this.overBuffered(viewer)) this.dropViewer(viewer, CLOSE.slowConsumer, true);
      return;
    }
    if (frame.op === OP.close) {
      if (!viewer) return;
      const close = decodeCloseBody(frame.body);
      // Its frames still in this socket's buffer belong to nobody now, exactly as when the viewer goes itself.
      this.retire(session, viewer);
      viewer.held = [];
      viewer.heldBytes = 0;
      viewer.conn = undefined;
      // The daemon ended this channel: the viewer sees 4100 with the daemon's reason text (wire 6.4).
      this.detachViewer(viewer);
      this.closeSocket(viewer, CLOSE.channelClosed, close?.reason ?? "");
      return;
    }
    this.count("relay_dropped_frames_total", { reason: "bad_op" });
  }

  private register(session: DaemonSession, hubId: string, name: string | undefined): void {
    const hub = this.hub(hubId);
    const previous = hub.daemon;
    session.hub = hub;
    session.name = name;
    if (previous) {
      // Same key proved again (a daemon restart): the old socket goes, its viewers' channels are dead.
      this.count("relay_registrations_total", { result: "replaced" });
      this.ungate(previous, false);
      // Their frames still on the old socket belong to nobody; each viewer starts the new socket at zero.
      for (const viewer of [...previous.conns.values()]) this.retire(previous, viewer);
      this.discardOutbox(previous);
      previous.hub = undefined;
      previous.conns.clear();
      this.release(previous);
      this.closeSocket(previous, CLOSE.hubReplaced);
      for (const viewer of hub.viewers) {
        viewer.conn = undefined;
        this.toViewer(viewer, status("relay.hub_offline"));
      }
    } else {
      this.count("relay_registrations_total", { result: "ok" });
    }
    hub.daemon = session;
    session.ws.send(
      JSON.stringify({ type: "registered", hub: hubId, relay: { name: this.name, version: RELAY_VERSION } }),
    );
    this.sessionLog("info", "hub_online", hubId, { hub: hubId, ip: session.ip, replaced: previous !== undefined });
    for (const viewer of hub.viewers) this.openConn(session, viewer);
  }

  /** Daemon socket gone (closed, errored, slow, replaced). Viewers stay attached and hear `hub_offline`. */
  private dropDaemon(session: DaemonSession, code?: number): void {
    const hub = session.hub;
    this.ungate(session, false);
    for (const viewer of [...session.conns.values()]) this.retire(session, viewer);
    this.discardOutbox(session);
    session.hub = undefined;
    session.conns.clear();
    this.release(session);
    if (code !== undefined && !session.done) this.closeSocket(session, code);
    session.done = true;
    if (!hub || hub.daemon !== session) return;
    hub.daemon = undefined;
    this.sessionLog("info", "hub_offline", hub.id, { hub: hub.id });
    for (const viewer of hub.viewers) {
      viewer.conn = undefined;
      this.toViewer(viewer, status("relay.hub_offline"));
    }
    this.forgetIfEmpty(hub);
  }

  private openConn(daemon: DaemonSession, viewer: ViewerSession): void {
    if (daemon.nextConn > MAX_CONN) {
      // Conn ids are never reused on a socket; a socket that ran out reconnects with a fresh space.
      this.dropDaemon(daemon, CLOSE.goingAway);
      return;
    }
    const conn = daemon.nextConn++;
    daemon.conns.set(conn, viewer);
    viewer.conn = conn;
    this.sendToDaemon(daemon, encodeFrame(OP.open, conn, Buffer.from(JSON.stringify({ ip_hash: viewer.ipHash }))));
    this.toViewer(viewer, status("relay.hub_online"));
    if (daemon.gatedSince !== undefined) viewer.ws.pause();
    this.shed(daemon);
    this.checkPressure(daemon);
  }

  // ── viewers (wire 6.2) ─────────────────────────────────────────────────────

  private acceptViewer(ws: WebSocket, ip: string, hubId: string): void {
    const hub = this.hub(hubId);
    const session: ViewerSession = {
      kind: "viewer",
      ws,
      ip,
      alive: true,
      drained: 0,
      drainedMark: 0,
      unflushedMark: 0,
      done: false,
      hub,
      // Salted per relay process and per hub: a daemon can rate limit by it, but cannot reverse it or
      // correlate a viewer across hubs (wire 6.1 `open`).
      // Keyed like the per-IP limits (an IPv6 client by its /64), so a daemon rate limiting by ip_hash sees one
      // holder of a /64 as one client too.
      ipHash: createHmac("sha256", this.ipSalt).update(hubId).update("\0").update(limitKey(ip)).digest("hex"),
      conn: undefined,
      queued: 0,
      queuedOn: undefined,
      held: [],
      heldBytes: 0,
      outBytes: 0,
      outItems: 0,
      outbox: [],
      socketItems: 0,
      socketBytes: 0,
    };
    this.track(session);
    hub.viewers.add(session);
    ws.on("message", (data, isBinary) => this.onViewerMessage(session, toBuffer(data), isBinary));
    ws.on("close", (code) => this.dropViewer(session, code));
    if (hub.daemon) this.openConn(hub.daemon, session);
    else this.toViewer(session, status("relay.hub_offline"));
  }

  private onViewerMessage(session: ViewerSession, data: Buffer, isBinary: boolean) {
    if (session.done) return;
    // Each binary message is one L2 channel message (wire 6.2). Text from a viewer has no meaning.
    if (!isBinary) return this.dropViewer(session, CLOSE.unsupportedData, true);
    // Every L2 message starts with a tag byte (wire 4.1): an empty one is never valid, so it is not forwarded.
    if (data.byteLength === 0) return this.count("relay_dropped_frames_total", { reason: "empty" });
    const daemon = session.hub.daemon;
    if (session.conn === undefined || !daemon) return this.count("relay_dropped_frames_total", { reason: "offline" });
    if (daemon.gatedSince !== undefined || session.held.length > 0) return this.hold(daemon, session, data);
    this.forward(daemon, session, data);
  }

  private forward(daemon: DaemonSession, session: ViewerSession, data: Buffer): void {
    if (session.conn === undefined) return;
    this.count("relay_frames_total", { direction: "to_daemon" });
    this.count("relay_bytes_total", { direction: "to_daemon" }, data.byteLength);
    // The daemon socket is shared by every viewer of the hub: one viewer must not get it dropped, and one viewer's
    // flood must not get the others dropped. Over budget, the viewer holding the largest share is cut off.
    if (this.shed(daemon) === session) return;
    const frame = encodeFrame(OP.data, session.conn, data);
    const cost = charge(frame.byteLength);
    session.queued += cost;
    session.queuedOn = daemon;
    this.sendToDaemon(daemon, frame, () => {
      if (session.queuedOn === daemon) session.queued -= cost;
      else daemon.retired -= cost;
      if (daemon.gatedSince !== undefined) this.checkPressure(daemon);
    });
    this.shed(daemon);
    this.checkPressure(daemon);
  }

  /**
   * A message read while the daemon socket is gated (its read side is paused, but ws may still deliver what it had
   * already parsed). Kept in order for the drain; a viewer holding more than two of the largest messages is cut.
   */
  private hold(daemon: DaemonSession, session: ViewerSession, data: Buffer): void {
    session.held.push(own(data));
    session.heldBytes += charge(data.byteLength);
    if (session.heldBytes > 2 * this.limits.maxMessageBytes) {
      this.count("relay_dropped_frames_total", { reason: "held_overflow" });
      this.dropViewer(session, CLOSE.slowConsumer, true);
      return;
    }
    if (daemon.gatedSince === undefined) this.flushHeld(daemon);
  }

  /**
   * Hard cap on a daemon socket's buffer, cut viewers' bytes (`retired`) included, every frame charged at least
   * `ITEM_COST`: past twice the budget, past half of `MAX_DAEMON_ITEMS` frames, or while `retired` alone exceeds the
   * budget, no viewer frame is forwarded and every viewer socket of the hub stops being
   * read (gated). Below the budget (and a quarter of `MAX_DAEMON_ITEMS`) again, forwarding resumes. Past four times the budget (reached only when one
   * message is larger than twice the budget), past `MAX_DAEMON_ITEMS` frames, gated without draining
   * `min(64 KiB, budget / 4)` within `slowDaemonMs`, or with its unacked window full and no ack for `slowDaemonMs`
   * (gated or not), the daemon socket is closed with relay.slow_consumer: the relay sheds the hub rather than grow. A daemon that keeps draining, however slowly, is never shed for staying gated.
   */
  private checkPressure(daemon: DaemonSession): void {
    if (daemon.done || !daemon.hub) return;
    if (this.checkStall(daemon)) return;
    const budget = this.limits.maxBufferedBytes;
    const total = pending(daemon);
    const items = queuedItems(daemon);
    const now = this.clock.now();
    if (daemon.gatedSince !== undefined) {
      const level = total;
      if (daemon.drainMark - level >= Math.min(64 * 1024, budget / 4)) {
        daemon.drainMark = level;
        daemon.drainedAt = now;
      } else if (level > daemon.drainMark) daemon.drainMark = level; // control frames queued while gated
    }
    if (
      total > 4 * budget ||
      items > MAX_DAEMON_ITEMS ||
      (daemon.gatedSince !== undefined && now - daemon.drainedAt >= this.slowDaemonMs)
    ) {
      this.slowDaemon(daemon);
      return;
    }
    if (daemon.gatedSince === undefined) {
      if (total <= 2 * budget && daemon.retired <= budget && items <= MAX_DAEMON_ITEMS / 2) return;
      daemon.gatedSince = now;
      daemon.drainMark = total;
      daemon.drainedAt = now;
      daemon.probedAt = now;
      this.count("relay_gated_total");
      for (const viewer of daemon.conns.values()) viewer.ws.pause();
      daemon.gateTimer = setInterval(() => this.checkPressure(daemon), GATE_POLL_MS);
      daemon.gateTimer.unref();
      return;
    }
    if (total <= budget && daemon.retired <= budget && items <= MAX_DAEMON_ITEMS / 4) {
      this.ungate(daemon, true);
      return;
    }
    if (now - daemon.probedAt >= PROBE_MS) {
      daemon.probedAt = now;
      for (const viewer of [...daemon.hub.viewers]) {
        if (!viewer.ws.isPaused) continue;
        try {
          viewer.ws.ping();
        } catch {
          viewer.ws.terminate();
        }
      }
    }
  }

  /** Lift the gate: flush held messages in order (when `flush`), then read the viewers again. */
  private ungate(daemon: DaemonSession, flush: boolean): void {
    if (daemon.gatedSince === undefined) return;
    daemon.gatedSince = undefined;
    clearInterval(daemon.gateTimer);
    daemon.gateTimer = undefined;
    // A ping sent before or during the gate is answered only now (behind the pause or the backlog): start the
    // heartbeat count afresh rather than kill what the gate itself kept from answering.
    daemon.alive = true;
    const hub = daemon.hub;
    if (!hub) return;
    for (const viewer of hub.viewers) viewer.alive = true;
    if (!flush) {
      for (const viewer of hub.viewers) {
        viewer.held = [];
        viewer.heldBytes = 0;
        viewer.ws.resume();
      }
      return;
    }
    this.flushHeld(daemon);
  }

  private flushHeld(daemon: DaemonSession): void {
    const hub = daemon.hub;
    if (!hub) return;
    for (const viewer of [...hub.viewers]) {
      while (viewer.held.length > 0 && daemon.gatedSince === undefined && !viewer.done && hub.daemon === daemon) {
        const data = viewer.held.shift()!;
        viewer.heldBytes -= charge(data.byteLength);
        this.forward(daemon, viewer, data);
      }
    }
    if (daemon.gatedSince !== undefined || hub.daemon !== daemon) return;
    for (const viewer of hub.viewers) if (viewer.ws.isPaused) viewer.ws.resume();
  }

  /**
   * When the daemon socket is over its buffer budget, close the viewer whose unflushed frames take the largest
   * share of it, with relay.slow_consumer, and return it. Bytes of viewers already cut (`retired`) still sit in the
   * buffer until it drains but belong to nobody, so they never count against the viewers left. A viewer at or under
   * its fair share (the budget split evenly across the daemon's viewers, and never less than two of the largest
   * frames) is never cut: then nothing is, and the honest viewers keep sending, so the owned part of the buffer
   * stays within the budget plus one floor per viewer.
   */
  private shed(daemon: DaemonSession): ViewerSession | undefined {
    const owned = pending(daemon) - Math.max(0, daemon.retired);
    if (owned <= this.limits.maxBufferedBytes || daemon.conns.size === 0) return undefined;
    let heaviest: ViewerSession | undefined;
    for (const viewer of daemon.conns.values()) if (!heaviest || viewer.queued > heaviest.queued) heaviest = viewer;
    const floor = 2 * (this.limits.maxMessageBytes + FRAME_HEADER_BYTES);
    const fair = Math.max(this.limits.maxBufferedBytes / daemon.conns.size, floor);
    if (!heaviest || heaviest.queued <= fair) return undefined;
    this.dropViewer(heaviest, CLOSE.slowConsumer, true);
    return heaviest;
  }

  /** Queue a frame for the daemon socket (in order) and write what fits in the send window. */
  private sendToDaemon(daemon: DaemonSession, frame: Buffer, done?: () => void): void {
    if (daemon.done) {
      done?.();
      return;
    }
    daemon.outbox.push({ frame, done });
    daemon.outboxBytes += charge(frame.byteLength);
    this.pump(daemon);
  }

  private pump(daemon: DaemonSession): void {
    while (
      daemon.outbox.length > 0 &&
      !daemon.done &&
      inSocket(daemon) < SEND_WINDOW &&
      daemon.written - daemon.acked < MAX_UNACKED
    ) {
      const { frame, done } = daemon.outbox.shift()!;
      const cost = charge(frame.byteLength);
      daemon.outboxBytes -= cost;
      daemon.written += cost;
      daemon.socketBytes += cost;
      daemon.socketItems++;
      daemon.ws.send(frame, { binary: true }, () => {
        daemon.socketBytes -= cost;
        daemon.socketItems--;
        done?.();
        this.pump(daemon);
      });
      const last = daemon.acks.at(-1)?.at ?? daemon.acked;
      if (daemon.written - last >= SEND_WINDOW) this.askAck(daemon);
    }
    // Blocked on acks (not on the socket): make sure the tail written so far is covered by one.
    if (
      daemon.outbox.length > 0 &&
      !daemon.done &&
      daemon.written - daemon.acked >= MAX_UNACKED &&
      daemon.written > (daemon.acks.at(-1)?.at ?? daemon.acked)
    ) {
      this.askAck(daemon);
    }
    if (daemon.written - daemon.acked >= MAX_UNACKED && daemon.stalledSince === undefined && !daemon.done) {
      daemon.stalledSince = this.clock.now();
      this.armStall(daemon, this.slowDaemonMs);
    }
  }

  /**
   * The unacked window is full: a daemon that acks nothing more within `slowDaemonMs` is closed with
   * relay.slow_consumer, gated or not (wire 6.3). Its pongs of its own prove nothing, so it cannot hold the relay's
   * queue (or its viewers' held messages) open by answering heartbeats it never read.
   */
  private armStall(daemon: DaemonSession, ms: number): void {
    clearTimeout(daemon.stallTimer);
    daemon.stallTimer = setTimeout(() => this.checkStall(daemon), Math.max(1, ms));
    daemon.stallTimer.unref();
  }

  /** True when the daemon was closed for a stalled window. */
  private checkStall(daemon: DaemonSession): boolean {
    if (daemon.done || daemon.stalledSince === undefined) return false;
    const left = daemon.stalledSince + this.slowDaemonMs - this.clock.now();
    if (left > 0) {
      this.armStall(daemon, Math.min(left, GATE_POLL_MS * 4));
      return false;
    }
    this.slowDaemon(daemon);
    return true;
  }

  private slowDaemon(daemon: DaemonSession): void {
    this.count("relay_slow_daemons_total");
    if (daemon.hub) {
      this.sessionLog("warn", "daemon_slow_consumer", daemon.hub.id, {
        hub: daemon.hub.id,
        buffered: pending(daemon),
        retired: daemon.retired,
      });
    }
    this.dropDaemon(daemon, CLOSE.slowConsumer);
  }

  private askAck(daemon: DaemonSession): void {
    if (daemon.acks.length >= MAX_ACKS) return;
    const nonce = randomBytes(ACK_NONCE_BYTES);
    daemon.acks.push({ nonce, at: daemon.written });
    try {
      daemon.ws.ping(Buffer.concat([Buffer.of(ACK_TAG), nonce]));
    } catch {
      daemon.ws.terminate();
    }
  }

  /**
   * A pong to an ack ping: the daemon has read everything written before it, and before every earlier ping
   * (pongs come back in order, so answering only the latest is enough). The nonce is random, so a daemon cannot
   * ack bytes it has not been sent a ping for.
   */
  private onAck(daemon: DaemonSession, data: Buffer): void {
    if (data.byteLength !== 1 + ACK_NONCE_BYTES) return;
    const nonce = data.subarray(1);
    if (data[0] === BEAT_TAG) {
      if (daemon.beats.some((b) => b.equals(nonce))) daemon.alive = true;
      return;
    }
    if (data[0] !== ACK_TAG) return;
    const i = daemon.acks.findIndex((a) => a.nonce.equals(nonce));
    if (i < 0) return;
    daemon.alive = true;
    if (daemon.acks[i]!.at > daemon.acked) {
      // Ack progress: the stall clock starts again only if the window fills again.
      daemon.stalledSince = undefined;
      clearTimeout(daemon.stallTimer);
      daemon.stallTimer = undefined;
    }
    daemon.acked = Math.max(daemon.acked, daemon.acks[i]!.at);
    daemon.drained = daemon.acked;
    daemon.acks.splice(0, i + 1);
    this.pump(daemon);
    if (daemon.gatedSince !== undefined) this.checkPressure(daemon);
  }

  /** The socket is gone: queued frames will never be written, but their accounting is settled. */
  private discardOutbox(daemon: DaemonSession): void {
    const queued = daemon.outbox;
    daemon.outbox = [];
    daemon.outboxBytes = 0;
    daemon.stalledSince = undefined;
    clearTimeout(daemon.stallTimer);
    daemon.stallTimer = undefined;
    for (const { done } of queued) done?.();
  }

  private detachViewer(viewer: ViewerSession): void {
    viewer.hub.viewers.delete(viewer);
    this.release(viewer);
    this.forgetIfEmpty(viewer.hub);
  }

  /**
   * Take a viewer off a daemon socket. Its frames still in that socket's buffer are retired: they drain, but count
   * against nobody, so the viewers left are never cut for them.
   */
  private retire(daemon: DaemonSession, viewer: ViewerSession): void {
    if (viewer.conn !== undefined && daemon.conns.get(viewer.conn) === viewer) daemon.conns.delete(viewer.conn);
    if (viewer.queuedOn === daemon) {
      daemon.retired += viewer.queued;
      viewer.queued = 0;
      viewer.queuedOn = undefined;
    }
  }

  /**
   * Viewer socket gone or refused. The daemon hears a `close` frame with the code. `closeSocket` is set when the
   * relay itself ends the socket (slow consumer, text frame); otherwise the socket is already closing.
   */
  private dropViewer(viewer: ViewerSession, code: number, closeSocket = false, strike = true): void {
    if (viewer.done) return;
    viewer.done = true;
    viewer.held = [];
    viewer.heldBytes = 0;
    if (strike && closeSocket && code === CLOSE.slowConsumer) this.strike(viewer);
    this.detachViewer(viewer);
    const daemon = viewer.hub.daemon;
    if (viewer.conn !== undefined && daemon && daemon.conns.get(viewer.conn) === viewer) {
      this.retire(daemon, viewer);
      this.sendToDaemon(daemon, encodeFrame(OP.close, viewer.conn, encodeCloseBody(closeCodeForDaemon(code))));
    }
    viewer.conn = undefined;
    if (closeSocket) this.closeSocket(viewer, code);
  }

  /** A viewer cut for flooding or not reading: its IP waits before attaching to that hub again. */
  private strike(viewer: ViewerSession): void {
    const now = this.clock.now();
    this.count("relay_cuts_total", { reason: "slow_consumer" });
    const delay = this.offenders.strike(offenderKey(viewer.ip, viewer.hub.id), now);
    this.sessionLog("info", "viewer_cut", limitKey(viewer.ip), {
      hub: viewer.hub.id,
      ip: viewer.ip,
      retry_after_ms: delay,
    });
  }

  // ── metrics ────────────────────────────────────────────────────────────────

  /** A log line a peer can trigger repeatedly: at most one per (event, key) per minute, carrying `suppressed`. */
  private limitedLog(level: LimitedLevel, event: string, key: string, fields: Record<string, unknown>): void {
    const line = this.logLimit.take(level, event, key, this.clock.now(), fields);
    if (!line) return;
    this.logger[level](event, line.suppressed > 0 ? { ...fields, suppressed: line.suppressed } : fields);
  }

  /** A session line a token holder can trigger repeatedly: at most one per (event, key) per minute. */
  private sessionLog(level: LimitedLevel, event: string, key: string, fields: Record<string, unknown>): void {
    const line = this.sessionLogLimit.take(level, event, key, this.clock.now(), fields);
    if (!line) return;
    this.logger[level](event, line.suppressed > 0 ? { ...fields, suppressed: line.suppressed } : fields);
  }

  private count(metric: string, labels: Record<string, string> = {}, by = 1): void {
    const key = `${metric}${labelText(labels)}`;
    this.counters.set(key, (this.counters.get(key) ?? 0) + by);
  }

  /** Bytes one session holds in the relay: its socket's buffer, plus a daemon's queue or a viewer's held messages. */
  private holding(s: DaemonSession | ViewerSession): number {
    return s.kind === "daemon" ? pending(s) : Math.max(s.ws.bufferedAmount, s.outBytes) + s.heldBytes;
  }

  /** Bytes buffered across every live socket of the relay. */
  private bufferedTotal(): number {
    let total = 0;
    for (const s of this.sessions) total += this.holding(s);
    return total;
  }

  /**
   * The relay-wide budget (maxRelayBufferedBytes): past it, close the largest holders first with
   * relay.slow_consumer until the total is under it again. They are terminated at once, since what they hold is
   * the memory to free (a close frame would only queue behind it). A daemon socket can be the largest holder.
   */
  private checkMemory(): void {
    const budget = this.limits.maxRelayBufferedBytes;
    let total = this.bufferedTotal();
    if (total <= budget) return;
    const holders = [...this.sessions].map((s) => ({ s, bytes: this.holding(s) })).sort((a, b) => b.bytes - a.bytes);
    for (const { s, bytes } of holders) {
      if (total <= budget || bytes === 0) break;
      total -= bytes;
      this.count("relay_memory_sheds_total", { role: s.kind });
      this.sessionLog("warn", "relay_memory_shed", limitKey(s.ip), { role: s.kind, ip: s.ip, bytes, total, budget });
      // No backoff strike: the relay as a whole is over budget, which says nothing about this viewer's behavior.
      if (s.kind === "viewer") this.dropViewer(s, CLOSE.slowConsumer, true, false);
      else this.dropDaemon(s, CLOSE.slowConsumer);
      s.ws.terminate();
    }
  }

  /** Bytes buffered on every daemon socket together. */
  private daemonBufferedBytes(): number {
    let total = 0;
    for (const s of this.sessions) if (s.kind === "daemon") total += pending(s);
    return total;
  }

  private renderMetrics(): string {
    const s = this.stats();
    const lines = [
      "# TYPE relay_hubs gauge",
      `relay_hubs ${s.hubs}`,
      "# TYPE relay_pending_daemons gauge",
      `relay_pending_daemons ${s.pendingDaemons}`,
      "# TYPE relay_viewers gauge",
      `relay_viewers ${s.viewers}`,
      "# TYPE relay_connections gauge",
      `relay_connections ${s.connections}`,
      "# TYPE relay_buffered_bytes gauge",
      `relay_buffered_bytes ${this.bufferedTotal()}`,
      "# TYPE relay_buffered_bytes_budget gauge",
      `relay_buffered_bytes_budget ${this.limits.maxRelayBufferedBytes}`,
      "# TYPE relay_daemon_buffered_bytes gauge",
      `relay_daemon_buffered_bytes ${this.daemonBufferedBytes()}`,
      "# TYPE relay_offenders gauge",
      `relay_offenders{key="ip_hub"} ${this.offenders.size}`,
    ];
    const typed = new Set<string>();
    for (const [key, value] of [...this.counters].sort(([a], [b]) => a.localeCompare(b))) {
      const name = key.split("{")[0]!;
      if (!typed.has(name)) {
        typed.add(name);
        lines.push(`# TYPE ${name} counter`);
      }
      lines.push(`${key} ${value}`);
    }
    return `${lines.join("\n")}\n`;
  }
}

/** Per (IP, hub), the IP as `limitKey` counts it (an IPv6 /64). */
const offenderKey = (ip: string, hub: string): string => `${limitKey(ip)} ${hub}`;

/**
 * Bytes queued on a WebSocket and not yet accepted by the kernel: ws's own buffer, the socket's JS write buffer not
 * yet handed to libuv, and libuv's write queue, which shrinks as the kernel takes each part of a write. Falls back
 * to `bufferedAmount` when the socket does not expose those.
 */
function unflushed(ws: WebSocket): number {
  const socket = (
    ws as unknown as {
      _socket?: {
        writableLength: number;
        _writableState?: { writelen?: number };
        _handle?: { writeQueueSize?: number };
      };
    }
  )._socket;
  const queue = socket?._handle?.writeQueueSize;
  if (!socket || typeof queue !== "number") return ws.bufferedAmount;
  return (
    Math.max(0, ws.bufferedAmount - socket.writableLength) +
    Math.max(0, socket.writableLength - (socket._writableState?.writelen ?? 0)) +
    queue
  );
}

/** Charged bytes in the daemon socket: writes not yet completed, or ws's own count if that is larger. */
const inSocket = (daemon: DaemonSession): number => Math.max(daemon.ws.bufferedAmount, daemon.socketBytes);

/** Charged bytes waiting for a daemon socket: the relay's own queue plus what the socket holds. */
const pending = (daemon: DaemonSession): number => daemon.outboxBytes + inSocket(daemon);

/** Frames waiting for a daemon socket: the relay's own queue plus writes not yet completed. */
const queuedItems = (daemon: DaemonSession): number => daemon.outbox.length + daemon.socketItems;

/** A viewer close code the daemon can use: a sendable code, or 1001 for an abnormal end. */
function closeCodeForDaemon(code: number): number {
  if (code === 1005) return CLOSE.normal;
  if (code === 1006 || code === 1015 || code < 1000 || code > 4999) return CLOSE.goingAway;
  return code;
}

function decrement(counts: Map<string, number>, key: string): void {
  const n = (counts.get(key) ?? 1) - 1;
  if (n <= 0) counts.delete(key);
  else counts.set(key, n);
}

function definedOnly<T extends object>(value: T | undefined): Partial<T> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function labelText(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return "";
  return `{${entries.map(([k, v]) => `${k}="${v.replace(/["\\\n]/g, "_")}"`).join(",")}}`;
}
