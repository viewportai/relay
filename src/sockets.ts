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
}

/**
 * Bounds sockets that have connected but not yet become a session: half-sent HTTP requests, TLS handshakes in
 * progress, keep-alive sockets between requests and upgrades waiting on admission. Session caps (maxConnections,
 * maxConnectionsPerIp) only see sockets that reach the upgrade, so without this an unauthenticated peer could hold
 * file handles until the process runs out.
 *
 * A full cap never refuses the newcomer: it destroys the oldest pending socket of that IP key (or, for the total
 * cap, the oldest anywhere). A peer that holds the cap with idle sockets therefore cannot lock out a client that
 * connects and sends its upgrade at once; that client's socket is the newest and settles within milliseconds. Each
 * pending socket also has a hard lifetime, so nothing (keep-alive, slow requests) keeps one pending forever.
 *
 * A socket counts from its TCP `connection` until it closes or `settle` hands it to a session. Entries are keyed by
 * the remote address and port, which a TLS socket shares with the TCP socket it wraps.
 */
export class SocketGuard {
  /** Every pending socket, oldest first (Map keeps insertion order). */
  private readonly entries = new Map<string, Entry>();
  /** The same entries per IP key, oldest first. */
  private readonly perKey = new Map<string, Map<string, Entry>>();

  constructor(private readonly options: SocketGuardOptions) {}

  /** Count a new TCP socket, evicting the oldest pending socket of a full cap. False only for an unusable socket. */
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
      if (same && same.size >= this.options.maxPendingPerIp) this.evict(same.values().next().value!, "cap_ip");
    }
    if (this.entries.size >= this.options.maxPending) this.evict(this.entries.values().next().value!, "cap_total");
    const timer = setTimeout(() => {
      if (this.entries.get(id) === entry) this.evict(entry, "lifetime");
    }, this.options.lifetimeMs);
    timer.unref();
    const entry: Entry = { id, key, ip, socket, timer };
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

  /** The socket became a session: session caps count it from now on, and its pending lifetime no longer applies. */
  settle(socket: { remoteAddress?: string; remotePort?: number }): void {
    const id = socketId(socket);
    const entry = id === undefined ? undefined : this.entries.get(id);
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
    if (entry.key === undefined) return;
    const same = this.perKey.get(entry.key);
    same?.delete(entry.id);
    if (same?.size === 0) this.perKey.delete(entry.key);
  }
}

const socketId = (socket: { remoteAddress?: string; remotePort?: number }): string | undefined =>
  socket.remoteAddress === undefined || socket.remotePort === undefined
    ? undefined
    : `${socket.remoteAddress}|${socket.remotePort}`;
