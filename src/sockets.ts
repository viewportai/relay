import type { Socket } from "node:net";
import { limitKey, normalizeIp } from "./security.js";

export type EvictReason = "cap_ip" | "cap_total" | "lifetime";

export interface SocketGuardOptions {
  /** Sockets one IP key (an IPv4 address or an IPv6 /64) may hold before they become a session. */
  maxPendingPerIp: number;
  /** Sockets the whole server may hold before they become a session. */
  maxPending: number;
  /** Longest a socket may stay pending, whatever it does (keep-alive requests included). */
  lifetimeMs: number;
  /** Peers exempt from the per-IP cap (trusted proxies, which carry many clients). They still count in the total. */
  exempt(ip: string): boolean;
  /** Called for each pending socket destroyed: to make room for a newer one, or at the end of its lifetime. */
  evicted(reason: EvictReason, ip: string): void;
}

interface Entry {
  id: string;
  key: string | undefined;
  ip: string;
  socket: Socket;
  timer: NodeJS.Timeout;
  /**
   * `open`: no complete request yet. `requested`: a complete upgrade request is in the pipeline (never evicted by a
   * cap, not counted toward its IP key's cap). `finished`: refused or answered, waiting to close (evicted first).
   */
  state: "open" | "requested" | "finished";
}

/**
 * Bounds sockets that have connected but not yet become a session: half-sent HTTP requests, TLS handshakes in
 * progress, keep-alive sockets between requests and upgrades waiting on admission. Session caps (maxConnections,
 * maxConnectionsPerIp) only see sockets that reach the upgrade, so without this an unauthenticated peer could hold
 * file handles until the process runs out.
 *
 * A full cap never refuses the newcomer: it destroys the pending socket that has made the least progress. Sockets
 * already refused or answered go first, then sockets that have sent nothing (oldest first), then sockets that have
 * sent part of a request or a TLS handshake (oldest first). Bytes are counted on the raw TCP socket, so a TLS ClientHello counts. A socket that has delivered
 * a complete upgrade request (`requested`) is never evicted by a cap and stops counting toward its IP key's cap: the
 * upgrade pipeline (admission deadline, upgrades in admission per IP, refusal budgets) and the hard lifetime govern
 * it from then on, until it is refused (`finished`) or becomes a session (`settle`). An idle
 * flood from one IP therefore evicts only its own idle sockets, never a client that has started talking, and
 * cannot evict anything once its request is in. Each pending socket also has a hard lifetime, so nothing
 * (keep-alive, slow requests) keeps one pending forever.
 *
 * A socket counts from its TCP `connection` until it closes or `settle` hands it to a session. Entries are keyed by
 * the remote address and port, which a TLS socket shares with the TCP socket it wraps.
 */
export class SocketGuard {
  /** Every pending socket, oldest first (Map keeps insertion order). */
  private readonly entries = new Map<string, Entry>();
  /** The entries per IP key that are not `requested`. */
  private readonly perKey = new Map<string, Map<string, Entry>>();

  constructor(private readonly options: SocketGuardOptions) {}

  /**
   * Count a new TCP socket, evicting the least advanced pending socket of a full cap. False when the socket was
   * destroyed instead: unusable, or the total cap is full of sockets that have all delivered a request.
   */
  admit(socket: Socket): boolean {
    const id = socketId(socket);
    if (id === undefined) {
      socket.destroy();
      return false;
    }
    const ip = normalizeIp(socket.remoteAddress ?? "");
    const key = this.options.exempt(ip) ? undefined : limitKey(ip);
    if (key !== undefined) {
      const same = this.perKey.get(key);
      // No entry in `same` is `requested`, so a victim always exists.
      while (same && same.size >= this.options.maxPendingPerIp) this.evict(leastProgress(same.values())!, "cap_ip");
    }
    if (this.entries.size >= this.options.maxPending) {
      const victim = leastProgress(this.entries.values());
      if (!victim) {
        // Every pending socket has its request in and is bounded by the upgrade pipeline: refuse the newcomer.
        this.options.evicted("cap_total", ip);
        socket.destroy();
        return false;
      }
      this.evict(victim, "cap_total");
    }
    const timer = setTimeout(() => {
      if (this.entries.get(id) === entry) this.evict(entry, "lifetime");
    }, this.options.lifetimeMs);
    timer.unref();
    const entry: Entry = { id, key, ip, socket, timer, state: "open" };
    this.entries.set(id, entry);
    if (key !== undefined) {
      let same = this.perKey.get(key);
      if (!same) {
        same = new Map();
        this.perKey.set(key, same);
      }
      same.set(id, entry);
    }
    socket.once("close", () => {
      if (this.entries.get(id) === entry) this.drop(entry);
    });
    return true;
  }

  /**
   * A complete upgrade request arrived on this socket: caps no longer evict it, and it leaves its IP key's count, so
   * the room it took goes back to sockets still arriving. The lifetime still applies.
   */
  requested(socket: { remoteAddress?: string; remotePort?: number }): void {
    const entry = this.find(socket);
    if (entry?.state !== "open") return;
    entry.state = "requested";
    this.leaveKey(entry);
  }

  /**
   * The socket was refused or answered and only waits to close: it counts toward its IP key again and is the first
   * a full cap evicts.
   */
  finished(socket: { remoteAddress?: string; remotePort?: number }): void {
    const entry = this.find(socket);
    if (!entry || entry.state === "finished") return;
    const wasRequested = entry.state === "requested";
    entry.state = "finished";
    if (!wasRequested || entry.key === undefined) return;
    let same = this.perKey.get(entry.key);
    if (!same) {
      same = new Map();
      this.perKey.set(entry.key, same);
    }
    same.set(entry.id, entry);
  }

  private find(socket: { remoteAddress?: string; remotePort?: number }): Entry | undefined {
    const id = socketId(socket);
    return id === undefined ? undefined : this.entries.get(id);
  }

  /** The socket became a session: session caps count it from now on, and its pending lifetime no longer applies. */
  settle(socket: { remoteAddress?: string; remotePort?: number }): void {
    const entry = this.find(socket);
    if (entry) this.drop(entry);
  }

  get pending(): number {
    return this.entries.size;
  }

  private evict(entry: Entry, reason: EvictReason): void {
    this.drop(entry);
    this.options.evicted(reason, entry.ip);
    entry.socket.destroy();
  }

  private drop(entry: Entry): void {
    clearTimeout(entry.timer);
    this.entries.delete(entry.id);
    this.leaveKey(entry);
  }

  private leaveKey(entry: Entry): void {
    if (entry.key === undefined) return;
    const same = this.perKey.get(entry.key);
    same?.delete(entry.id);
    if (same?.size === 0) this.perKey.delete(entry.key);
  }
}

/**
 * The entry a full cap evicts: a finished one, else the oldest that has received no bytes, else the oldest that has
 * received some but no complete request. Requested entries are never chosen; undefined when every entry is.
 */
function leastProgress(entries: Iterable<Entry>): Entry | undefined {
  let idle: Entry | undefined;
  let partial: Entry | undefined;
  for (const entry of entries) {
    if (entry.state === "finished") return entry;
    if (entry.state === "requested") continue;
    if (entry.socket.bytesRead === 0) idle ??= entry;
    else partial ??= entry;
  }
  return idle ?? partial;
}

const socketId = (socket: { remoteAddress?: string; remotePort?: number }): string | undefined =>
  socket.remoteAddress === undefined || socket.remotePort === undefined
    ? undefined
    : `${socket.remoteAddress}|${socket.remotePort}`;
