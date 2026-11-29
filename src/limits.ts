import { RelayError } from "./errors.js";

/** Relay limits. Defaults are wire 6.3. */
export interface RelayLimits {
  /**
   * Largest WebSocket message a viewer may send, and largest `data` body a daemon may send. Default 65,600: one
   * channel message (a frame tag plus one Noise message of at most 65,535 bytes), with a little room.
   */
  maxMessageBytes: number;
  /**
   * Bytes queued for one socket before it is closed with `relay.slow_consumer`. For a daemon socket, the viewer
   * whose traffic finds it over this budget is closed instead: the daemon is never dropped for a viewer's traffic.
   */
  maxBufferedBytes: number;
  /**
   * Bytes buffered across every socket of the relay together (each viewer's and daemon's buffer, and messages held
   * back while gated). Past it the largest holders are closed with `relay.slow_consumer` (4013) until the total is
   * back under, and new upgrades are refused with `relay.rate_limited` (4008). Default 256 MiB.
   */
  maxRelayBufferedBytes: number;
  maxViewersPerHub: number;
  /** Live sockets, daemons and viewers together. */
  maxConnections: number;
  maxConnectionsPerIp: number;
  /**
   * Sockets connected but not yet a session (a request still arriving, a TLS handshake, an upgrade in admission),
   * across the server. Past it new sockets are destroyed at once. The server holds at most `maxConnections` plus
   * this many sockets. Only enforced when the relay owns the server (`listen`).
   */
  maxPendingSockets: number;
  /** The same, per IP (an IPv6 /64). Trusted proxies are exempt here and count only toward `maxPendingSockets`. */
  maxPendingSocketsPerIp: number;
  /**
   * How long a socket may take to send its request headers (and a TLS socket its handshake) before it is closed.
   * Requests get twice this in all. Only enforced when the relay owns the server (`listen`).
   */
  headersTimeoutMs: number;
  upgradesPerMinutePerIp: number;
  /**
   * At most 30,000: a daemon treats 75 s without hearing from the relay as a dead link, so pings must come at least
   * twice inside that window, with room for one to be late.
   */
  pingIntervalMs: number;
  /** How long a daemon socket may take to answer the challenge. */
  registerTimeoutMs: number;
}

export const DEFAULT_LIMITS: Readonly<RelayLimits> = Object.freeze({
  maxMessageBytes: 65_600,
  maxBufferedBytes: 4 * 1024 * 1024,
  maxRelayBufferedBytes: 256 * 1024 * 1024,
  maxViewersPerHub: 64,
  maxConnections: 2000,
  maxConnectionsPerIp: 50,
  maxPendingSockets: 512,
  maxPendingSocketsPerIp: 16,
  headersTimeoutMs: 10_000,
  upgradesPerMinutePerIp: 120,
  pingIntervalMs: 30_000,
  registerTimeoutMs: 10_000,
});

/** Limits that become a timer delay. Node clamps a delay above 2^31 - 1 ms to 1 ms, so larger values are refused. */
const TIMER_LIMITS: ReadonlySet<string> = new Set(["pingIntervalMs", "registerTimeoutMs", "headersTimeoutMs"]);
export const MAX_TIMER_MS = 2_147_483_647;
/** The daemon declares the link dead after 75 s of silence; two pings must fit inside it. */
export const MAX_PING_INTERVAL_MS = 30_000;

export function resolveLimits(overrides: Partial<RelayLimits> = {}): RelayLimits {
  const limits = { ...DEFAULT_LIMITS };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    if (!Object.hasOwn(DEFAULT_LIMITS, key)) {
      throw new RelayError("relay.invalid_config", `Unknown limit "${key}".`, { details: { key } });
    }
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      throw new RelayError("relay.invalid_config", `Limit "${key}" must be a positive integer.`, {
        details: { key, value },
      });
    }
    if (key === "pingIntervalMs" && value > MAX_PING_INTERVAL_MS) {
      throw new RelayError(
        "relay.invalid_config",
        `Limit "pingIntervalMs" must be at most ${MAX_PING_INTERVAL_MS} ms: daemons drop a link silent for 75 s.`,
        { details: { key, value } },
      );
    }
    if (TIMER_LIMITS.has(key) && value > MAX_TIMER_MS) {
      throw new RelayError("relay.invalid_config", `Limit "${key}" must be at most ${MAX_TIMER_MS} ms.`, {
        details: { key, value },
      });
    }
    limits[key as keyof RelayLimits] = value;
  }
  return limits;
}

type RateDecision = { allowed: true } | { allowed: false; retryAfterMs: number; overBy: number };

interface Bucket {
  count: number;
  windowStartMs: number;
}

/**
 * Fixed window counter per key; the relay keys it by client IP to limit upgrades. Least recently used buckets are evicted past `maxBuckets`, so a
 * flood of distinct keys cannot grow memory without bound.
 */
export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly maxPerWindow: number,
    private readonly windowMs: number,
    private readonly maxBuckets = 100_000,
  ) {}

  hit(key: string, now: number): RateDecision {
    let bucket = this.buckets.get(key);
    if (!bucket || now - bucket.windowStartMs >= this.windowMs) {
      bucket = { count: 0, windowStartMs: now };
    }
    bucket.count += 1;
    this.buckets.delete(key);
    this.buckets.set(key, bucket);
    while (this.buckets.size > this.maxBuckets) {
      const oldest = this.buckets.keys().next();
      if (oldest.done) break;
      this.buckets.delete(oldest.value);
    }
    if (bucket.count <= this.maxPerWindow) return { allowed: true };
    return {
      allowed: false,
      retryAfterMs: Math.max(1, bucket.windowStartMs + this.windowMs - now),
      overBy: bucket.count - this.maxPerWindow,
    };
  }

  /** The decision a `hit` now would get if it were not counted. */
  peek(key: string, now: number): RateDecision {
    const bucket = this.buckets.get(key);
    if (!bucket || now - bucket.windowStartMs >= this.windowMs || bucket.count < this.maxPerWindow) {
      return { allowed: true };
    }
    return {
      allowed: false,
      retryAfterMs: Math.max(1, bucket.windowStartMs + this.windowMs - now),
      overBy: bucket.count - this.maxPerWindow,
    };
  }

  sweep(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.windowStartMs >= this.windowMs) this.buckets.delete(key);
    }
  }

  get size(): number {
    return this.buckets.size;
  }
}

/**
 * Digests of tokens admitted recently, per IP key. When an IP has used up its budget of failed upgrades with a token
 * (a guessing run), only tokens already admitted from that IP still reach admission, so token holders who were
 * connected before the run can reconnect. Bounded: `maxKeys` IP keys (least recently admitted evicted first), and
 * `perKey` digests per key.
 */
export class RecentTokens {
  private readonly keys = new Map<string, string[]>();

  constructor(
    private readonly maxKeys = 10_000,
    private readonly perKey = 8,
  ) {}

  remember(key: string, digest: string): void {
    const list = (this.keys.get(key) ?? []).filter((d) => d !== digest);
    list.push(digest);
    if (list.length > this.perKey) list.shift();
    this.keys.delete(key);
    this.keys.set(key, list);
    while (this.keys.size > this.maxKeys) this.keys.delete(this.keys.keys().next().value!);
  }

  has(key: string, digest: string): boolean {
    return this.keys.get(key)?.includes(digest) ?? false;
  }

  get size(): number {
    return this.keys.size;
  }
}

export interface BackoffOptions {
  /** Retry delay after the first cut; it doubles with each further cut. Default 2 s. */
  baseMs: number;
  /** Largest retry delay. Default 5 min. */
  maxMs: number;
  /** An offender is forgotten this long after its block ends. Default 10 min. */
  ttlMs: number;
  /** Offenders remembered at once; the least recently cut are evicted first. Default 10,000. */
  maxEntries: number;
  /** Cuts forgiven before the delay starts. Default 0 here; the relay forgives one cut per (IP, hub). */
  graceStrikes: number;
}

const DEFAULT_BACKOFF: Readonly<BackoffOptions> = Object.freeze({
  baseMs: 2_000,
  maxMs: 5 * 60_000,
  ttlMs: 10 * 60_000,
  maxEntries: 10_000,
  graceStrikes: 0,
});

/** Fills in defaults and refuses unknown keys and values that are not integers in range (0 allowed for graceStrikes). */
export function resolveBackoff(overrides: Partial<BackoffOptions> = {}): BackoffOptions {
  const options = { ...DEFAULT_BACKOFF };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    if (!Object.hasOwn(DEFAULT_BACKOFF, key)) {
      throw new RelayError("relay.invalid_config", `Unknown backoff option "${key}".`, { details: { key } });
    }
    const min = key === "graceStrikes" ? 0 : 1;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
      throw new RelayError(
        "relay.invalid_config",
        `Backoff option "${key}" must be ${min === 0 ? "a non-negative" : "a positive"} integer.`,
        { details: { key, value } },
      );
    }
    options[key as keyof BackoffOptions] = value;
  }
  return options;
}

interface Offense {
  strikes: number;
  blockedUntil: number;
}

/**
 * Recent offenders (sockets cut for flooding or not reading), keyed by (IP, hub) in the relay. Each cut doubles the time
 * the key's next upgrades are refused. Bounded: least recently cut keys are evicted past `maxEntries`, and a key
 * expires `ttlMs` after its block ends, so a clean reconnect after that starts from zero.
 *
 * Accepted trade-off: someone able to get cut from more than `maxEntries` distinct (IP, hub) keys
 * can evict an older offender early, which then reattaches without waiting. Memory stays bounded, and the daemon
 * socket's hard cap, not this table, is what bounds the relay's buffers; backoff only slows the cycle.
 */
export class OffenderTable {
  private readonly entries = new Map<string, Offense>();
  readonly options: BackoffOptions;

  constructor(options: Partial<BackoffOptions> = {}) {
    this.options = resolveBackoff(options);
  }

  get size(): number {
    return this.entries.size;
  }

  /** Record a cut; returns the delay now imposed on the key. */
  strike(key: string, now: number): number {
    const previous = this.live(key, now);
    const strikes = (previous?.strikes ?? 0) + 1;
    const { baseMs, maxMs, maxEntries, graceStrikes } = this.options;
    const counted = strikes - graceStrikes;
    const delay = counted <= 0 ? 0 : Math.min(maxMs, baseMs * 2 ** Math.min(counted - 1, 30));
    this.entries.delete(key);
    this.entries.set(key, { strikes, blockedUntil: now + delay });
    while (this.entries.size > maxEntries) this.entries.delete(this.entries.keys().next().value!);
    return delay;
  }

  /** Milliseconds the key must still wait, or 0. */
  retryAfter(key: string, now: number): number {
    const entry = this.live(key, now);
    return entry ? Math.max(0, entry.blockedUntil - now) : 0;
  }

  /** Drop expired keys (called from the heartbeat). */
  sweep(now: number): void {
    for (const [key, entry] of this.entries)
      if (now >= entry.blockedUntil + this.options.ttlMs) this.entries.delete(key);
  }

  private live(key: string, now: number): Offense | undefined {
    const entry = this.entries.get(key);
    if (entry && now >= entry.blockedUntil + this.options.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }
}
