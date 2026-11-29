import type { Socket } from "node:net";
import { limitKey, normalizeIp } from "./security.js";

export interface SocketGuardOptions {
  /** Sockets one IP key (an IPv4 address or an IPv6 /64) may hold before they become a session. */
  maxPendingPerIp: number;
  /** Sockets the whole server may hold before they become a session. */
  maxPending: number;
  /** Peers exempt from the per-IP cap (trusted proxies, which carry many clients). They still count in the total. */
  exempt(ip: string): boolean;
  /** Called for each socket destroyed over a cap. */
  refused(reason: "cap_ip" | "cap_total", ip: string): void;
}

interface Entry {
  key: string | undefined;
}

/**
 * Caps sockets that have connected but not yet become a session: half-sent HTTP requests, TLS handshakes in progress
 * and upgrades waiting on admission. Session caps (maxConnections, maxConnectionsPerIp) only see sockets that reach
 * the upgrade, so without this an unauthenticated peer could hold file handles until the process runs out.
 *
 * A socket counts from its TCP `connection` until it closes or `settle` hands it to a session. Entries are keyed by
 * the remote address and port, which a TLS socket shares with the TCP socket it wraps.
 */
export class SocketGuard {
  private readonly perKey = new Map<string, number>();
  private readonly entries = new Map<string, Entry>();
  private total = 0;

  constructor(private readonly options: SocketGuardOptions) {}

  /** Count a new TCP socket. Over a cap it is destroyed and false is returned. */
  admit(socket: Socket): boolean {
    const id = socketId(socket);
    const ip = normalizeIp(socket.remoteAddress ?? "");
    if (id === undefined) {
      socket.destroy();
      return false;
    }
    if (this.total >= this.options.maxPending) {
      this.options.refused("cap_total", ip);
      socket.destroy();
      return false;
    }
    const key = this.options.exempt(ip) ? undefined : limitKey(ip);
    if (key !== undefined && (this.perKey.get(key) ?? 0) >= this.options.maxPendingPerIp) {
      this.options.refused("cap_ip", ip);
      socket.destroy();
      return false;
    }
    const entry: Entry = { key };
    this.entries.set(id, entry);
    this.total += 1;
    if (key !== undefined) this.perKey.set(key, (this.perKey.get(key) ?? 0) + 1);
    socket.once("close", () => {
      if (this.entries.get(id) === entry) this.drop(id, entry);
    });
    return true;
  }

  /** The socket became a session: session caps count it from now on. */
  settle(socket: { remoteAddress?: string; remotePort?: number }): void {
    const id = socketId(socket);
    const entry = id === undefined ? undefined : this.entries.get(id);
    if (id !== undefined && entry) this.drop(id, entry);
  }

  get pending(): number {
    return this.total;
  }

  private drop(id: string, entry: Entry): void {
    this.entries.delete(id);
    this.total -= 1;
    if (entry.key === undefined) return;
    const n = (this.perKey.get(entry.key) ?? 1) - 1;
    if (n <= 0) this.perKey.delete(entry.key);
    else this.perKey.set(entry.key, n);
  }
}

const socketId = (socket: { remoteAddress?: string; remotePort?: number }): string | undefined =>
  socket.remoteAddress === undefined || socket.remotePort === undefined
    ? undefined
    : `${socket.remoteAddress}|${socket.remotePort}`;
